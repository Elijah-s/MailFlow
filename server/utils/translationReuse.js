'use strict';

const crypto = require('crypto');
const {
    stripHtml,
    stripHtmlLegacy,
    getLegacyPreEntityFixTranslationInput,
    getLegacyPreEntityFixUncappedText,
    parseCachedTranslation,
    hasTranslationErrorSegments,
} = require('./translationText');
const {
    decodeOnlyLegacyUndecodedEntities,
    containsUnresolvedLegacyEntity,
} = require('./htmlText');

const ACTIVE_JOB_STATUSES = new Set(['queued', 'running', 'retrying']);

function hashTranslationText(text) {
    return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

/**
 * Build translation cache key separated by type (`body` vs `subject`) and NOT
 * bound to providerId/model so switching models reuses valid caches.
 */
function buildTranslationCacheKey({ targetLanguage, sourceHash, type = 'body' }) {
    const safeLang = String(targetLanguage || 'zh-CN');
    const normalizedType = type === 'subject' ? 'subject' : 'body';
    if (normalizedType === 'subject') {
        return `tr:${safeLang}:subject:${sourceHash}`;
    }
    return `tr:${safeLang}:${sourceHash}`;
}

/**
 * Symmetrical payload validation enforced on BOTH write and read paths.
 */
function isValidTranslationPayload(payload, { isStructured }) {
    if (hasTranslationErrorSegments(payload)) return false;

    if (isStructured) {
        if (!Array.isArray(payload) || payload.length === 0) return false;
        let hasTranslatedText = false;
        for (const item of payload) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
            if (typeof item.original !== 'string' || typeof item.translated !== 'string') return false;
            if (item.translated.trim().length > 0) hasTranslatedText = true;
        }
        return hasTranslatedText;
    }

    if (typeof payload === 'string') {
        return payload.trim().length > 0;
    }
    if (Array.isArray(payload) && payload.length === 1) {
        const first = payload[0];
        return Boolean(
            first
            && typeof first === 'object'
            && !Array.isArray(first)
            && typeof first.translated === 'string'
            && first.translated.trim().length > 0
        );
    }
    return false;
}

/**
 * Unified active-job matcher shared across jobs/by-email, enqueueEmailTranslation,
 * and translationPreloader. Unconditionally excludes mismatched simple/structured
 * modes across BOTH exact-hash and rolling-deploy null-hash branches.
 */
function isMatchingActiveJob(job, { type, targetLanguage, sourceHash }) {
    if (!job || job.type !== type) return false;
    if (!ACTIVE_JOB_STATUSES.has(job.status)) return false;

    const normalizedType = type === 'subject' ? 'subject' : 'body';
    if (normalizedType === 'body' && (job.simple === true || job.isStructured === false)) {
        return false;
    }
    if (normalizedType === 'subject' && (job.simple === false || job.isStructured === true)) {
        return false;
    }

    const safeLang = String(targetLanguage || 'zh-CN');
    if (job.sourceHash != null) {
        return job.sourceHash === sourceHash && job.targetLanguage === safeLang;
    }

    // Rolling-deploy compatibility for already-in-flight jobs created before
    // sourceHash/targetLanguage were persisted at creation time.
    return job.targetLanguage == null || job.targetLanguage === safeLang;
}

function normalizeLineForCompare(line) {
    return String(line || '')
        .replace(/\u00a0/g, ' ')
        .replace(/[ \t]+/g, ' ')
        .trim();
}

function getLegacyPreEntityFixHashes(email, options = {}) {
    if (!email || !email.htmlBody) return null;
    const legacyText = getLegacyPreEntityFixTranslationInput(email, options);
    if (!legacyText) return null;
    const legacyUncapped = getLegacyPreEntityFixUncappedText(email);
    return {
        legacyText,
        legacyHash: hashTranslationText(legacyText),
        legacyUncappedText: legacyUncapped,
        legacyUncappedHash: legacyUncapped === legacyText ? hashTranslationText(legacyUncapped) : null,
    };
}

/**
 * Strictly verify that `legacyText` and `currentText` differ ONLY by entities
 * that the legacy decoder left undecoded (zero line drops, zero truncation diff,
 * zero tag-parsing/table-spacing diffs, zero literal-entity collisions), and
 * align whole-line segments sequentially against `currentText`.
 */
function tryHealLegacyEntitySegments({ email, payload, currentText, legacyText, options = {} }) {
    if (!email || !email.htmlBody || !legacyText || !currentText || legacyText === currentText) {
        return null;
    }
    if (!Array.isArray(payload) || payload.length === 0) return null;

    // 1. Verify neither legacy nor current lost lines via dropVeryLongLines / capText
    const legacyRaw = stripHtmlLegacy(email.htmlBody);
    const currentRaw = stripHtml(email.htmlBody);
    const countNonEmptyLines = (val) => String(val || '').split('\n').filter(line => normalizeLineForCompare(line).length > 0).length;

    if (
        countNonEmptyLines(legacyRaw) !== countNonEmptyLines(legacyText)
        || countNonEmptyLines(currentRaw) !== countNonEmptyLines(currentText)
        || legacyText !== legacyRaw
        || currentText !== currentRaw
    ) {
        return null;
    }

    const legacyLines = legacyText.split('\n');
    const currentLines = currentText.split('\n');
    if (legacyLines.length !== currentLines.length) {
        return null;
    }

    // 2. Prove entity-only diff line by line (automatically rejects table cell
    // spacing diffs, math `<`/`>` tag diffs, literal entity collisions like
    // `&Ecy; &amp;Ecy;`, old over-decoding like `&amp;#1088;`, and astral
    // surrogate corruption like `&#128512;`).
    for (let i = 0; i < legacyLines.length; i += 1) {
        const normLegacy = normalizeLineForCompare(legacyLines[i]);
        const normCurrent = normalizeLineForCompare(currentLines[i]);
        const decodedLegacy = normalizeLineForCompare(decodeOnlyLegacyUndecodedEntities(normLegacy));
        if (decodedLegacy !== normCurrent) {
            return null;
        }
    }

    // 3. Reject if any translated segment itself contains unresolved legacy entities
    for (const seg of payload) {
        if (containsUnresolvedLegacyEntity(seg.translated)) {
            return null;
        }
    }

    // 4. Whole-line sequential alignment covering 100% of non-empty lines
    const legacyNonEmpty = [];
    for (let i = 0; i < legacyLines.length; i += 1) {
        const norm = normalizeLineForCompare(legacyLines[i]);
        if (norm.length > 0) {
            legacyNonEmpty.push({ lineIndex: i, norm });
        }
    }
    if (legacyNonEmpty.length === 0) return null;

    let cursor = 0;
    const healed = [];
    for (const seg of payload) {
        const segNonEmpty = String(seg.original || '')
            .split('\n')
            .map(normalizeLineForCompare)
            .filter(Boolean);

        if (segNonEmpty.length === 0 || cursor + segNonEmpty.length > legacyNonEmpty.length) {
            return null;
        }

        const startLineIndex = legacyNonEmpty[cursor].lineIndex;
        const endLineIndex = legacyNonEmpty[cursor + segNonEmpty.length - 1].lineIndex;

        for (let k = 0; k < segNonEmpty.length; k += 1) {
            if (segNonEmpty[k] !== legacyNonEmpty[cursor + k].norm) {
                return null;
            }
        }

        const authoritativeOriginal = currentLines
            .slice(startLineIndex, endLineIndex + 1)
            .join('\n')
            .trim();

        healed.push({
            original: authoritativeOriginal,
            translated: seg.translated,
        });
        cursor += segNonEmpty.length;
    }

    if (cursor !== legacyNonEmpty.length) {
        return null;
    }

    // Extra safeguard: ensure options signature doesn't hide unused parameter lint
    void options;
    return healed;
}

/**
 * Single authoritative validator for TranslationCache and succeeded TranslationJob
 * candidates across GET /translate/cache, GET /translate/jobs/:id, enqueue, and
 * translationPreloader.
 */
function resolveUsableTranslation({
    email = null,
    type = 'body',
    targetLanguage = 'zh-CN',
    candidate,
    currentText,
    currentSourceHash,
    options = {},
} = {}) {
    if (!candidate) return { usable: false, reason: 'missing_candidate' };

    const normalizedType = type === 'subject' ? 'subject' : 'body';
    const expectedStructured = normalizedType === 'body';
    const safeLang = String(targetLanguage || 'zh-CN');

    if (candidate.expiresAt) {
        const expiresMs = new Date(candidate.expiresAt).getTime();
        if (Number.isFinite(expiresMs) && expiresMs <= Date.now()) {
            return { usable: false, reason: 'expired' };
        }
    }

    if (candidate.targetLanguage !== safeLang) {
        return { usable: false, reason: 'target_language_mismatch' };
    }

    if (Boolean(candidate.isStructured) !== expectedStructured) {
        return { usable: false, reason: 'structure_mismatch' };
    }

    const payload = parseCachedTranslation(candidate.translation);
    if (!isValidTranslationPayload(payload, { isStructured: expectedStructured })) {
        return { usable: false, reason: 'invalid_payload' };
    }

    const effectiveSourceHash = candidate.sourceHash
        || (typeof candidate.sourceText === 'string' && candidate.sourceText
            ? hashTranslationText(candidate.sourceText)
            : null);

    if (!effectiveSourceHash) {
        return { usable: false, reason: 'missing_source_hash' };
    }

    if (effectiveSourceHash === currentSourceHash) {
        return {
            usable: true,
            mode: 'exact',
            translation: payload,
            sourceText: currentText,
            sourceHash: currentSourceHash,
            targetLanguage: safeLang,
        };
    }

    if (expectedStructured && email && email.htmlBody && currentText) {
        const legacyInfo = getLegacyPreEntityFixHashes(email, options);
        if (
            legacyInfo
            && (effectiveSourceHash === legacyInfo.legacyHash
                || (legacyInfo.legacyUncappedHash && effectiveSourceHash === legacyInfo.legacyUncappedHash))
        ) {
            const healed = tryHealLegacyEntitySegments({
                email,
                payload,
                currentText,
                legacyText: legacyInfo.legacyText,
                options,
            });
            if (healed) {
                return {
                    usable: true,
                    mode: 'healed',
                    translation: healed,
                    sourceText: currentText,
                    sourceHash: currentSourceHash,
                    targetLanguage: safeLang,
                };
            }
        }
    }

    return { usable: false, reason: 'source_hash_mismatch' };
}

module.exports = {
    hashTranslationText,
    buildTranslationCacheKey,
    isValidTranslationPayload,
    isMatchingActiveJob,
    getLegacyPreEntityFixHashes,
    resolveUsableTranslation,
};
