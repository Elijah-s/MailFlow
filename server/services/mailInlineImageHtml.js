'use strict';

const crypto = require('crypto');
const htmlparser2 = require('htmlparser2');
const {
    MAX_HTML_BYTES,
    MAX_EMAIL_TOTAL_DECODED_BYTES,
    MAX_EMAIL_INLINE_IMAGES,
    normalizeRasterMime,
    decodeStrictBase64,
    validateRasterImageBuffer,
} = require('./mailInlineImageValidator');
const { writeImmutableObject } = require('./mailInlineImageStore');

const MAIL_INLINE_URL_PREFIX = '/api/uploads/mail-inline/';
const UUID_V4_OR_ANY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Matches data:<mime><optional params>;base64,<payload> (case-insensitive on data/mime/base64)
const DATA_URI_RE = /^data:([^;,]+)((?:;[^;,=]+(?:=[^;,]*)?)*);base64,([\s\S]+)$/i;

// Matches /api/uploads/mail-inline/<uuid> or full http(s)://.../api/uploads/mail-inline/<uuid>(?...)
const MAIL_INLINE_SRC_RE = /^(?:https?:\/\/[^/?#]+)?\/api\/uploads\/mail-inline\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[?#].*)?$/i;

// Egress leak detectors:
// 1. Any relative internal upload URL: `/api/uploads/...` or `/uploads/...` (not preceded by `://host` or path segment)
const RELATIVE_INTERNAL_UPLOAD_RE = /(?:^|[\s"'(=,])\/(?:api\/)?uploads\/(?:mail-inline\/|[A-Za-z0-9._-]+)/i;
// 2. Any absolute URL pointing to our internal mail-inline route on any host
const ANY_MAIL_INLINE_URL_RE = /\/api\/uploads\/mail-inline\/[0-9a-f-]{8,}/i;
// 3. Absolute URL pointing to localhost/loopback or configured internal app origins' `/uploads/` or `/api/uploads/`
function buildInternalOrigins() {
    const origins = new Set(['localhost', '127.0.0.1', '[::1]']);
    for (const envKey of ['APP_URL', 'PUBLIC_URL', 'FRONTEND_URL', 'CLIENT_URL', 'VITE_API_URL', 'MAIL_PUBLIC_ORIGIN']) {
        const raw = process.env[envKey];
        if (!raw) continue;
        try {
            const parsed = new URL(raw);
            if (parsed.hostname) origins.add(parsed.hostname.toLowerCase());
        } catch {
            // Ignore malformed env URL
        }
    }
    if (process.env.ALLOWED_ORIGINS) {
        for (const item of String(process.env.ALLOWED_ORIGINS).split(',')) {
            const trimmed = item.trim();
            if (!trimmed) continue;
            try {
                const parsed = new URL(trimmed);
                if (parsed.hostname) origins.add(parsed.hostname.toLowerCase());
            } catch {
                // Ignore malformed origin entry
            }
        }
    }
    return origins;
}
const ABSOLUTE_UPLOAD_URL_RE = /https?:\/\/([^/\s"'()?#]+)\/(?:api\/)?uploads\/(?:mail-inline\/|[A-Za-z0-9._-]+)/gi;
// 4. Internal upload URL carrying `access_token=`
const UPLOAD_ACCESS_TOKEN_QUERY_LEAK_RE = /\/(?:api\/)?uploads\/[^\s"'()]*[?&]access_token=[^&#\s"'()]+/i;

function hasInternalUploadLeak(text) {
    const value = String(text || '');
    if (!value) return false;
    if (UPLOAD_ACCESS_TOKEN_QUERY_LEAK_RE.test(value)) return true;
    if (ANY_MAIL_INLINE_URL_RE.test(value)) return true;
    if (RELATIVE_INTERNAL_UPLOAD_RE.test(value)) return true;

    const internalHosts = buildInternalOrigins();
    ABSOLUTE_UPLOAD_URL_RE.lastIndex = 0;
    let match;
    while ((match = ABSOLUTE_UPLOAD_URL_RE.exec(value)) !== null) {
        const hostWithPort = String(match[1] || '').toLowerCase();
        const hostname = hostWithPort.startsWith('[')
            ? hostWithPort.replace(/:\d+$/, '')
            : hostWithPort.split(':')[0];
        if (internalHosts.has(hostname)) {
            return true;
        }
    }
    return false;
}

class InlineImageOutboundError extends Error {
    constructor(message, { statusCode = 400, code = 'OUTBOUND_INLINE_IMAGE_ERROR', details = null } = {}) {
        super(message);
        this.name = 'InlineImageOutboundError';
        this.status = statusCode;
        this.statusCode = statusCode;
        this.code = code;
        this.details = details;
        this.smtpOutcome = 'rejected_before_acceptance';
        this.outboundOutcome = 'rejected_before_acceptance';
    }
}

function parseRasterDataUri(srcValue) {
    if (typeof srcValue !== 'string') return null;
    const trimmed = srcValue.trim();
    const match = trimmed.match(DATA_URI_RE);
    if (!match) return null;

    const rawMime = match[1];
    const extraParams = match[2] || '';
    const rawBase64 = match[3] || '';
    const normalizedMime = normalizeRasterMime(rawMime);
    if (!normalizedMime) return null;

    const prefixEndIndex = trimmed.indexOf(',') + 1;
    return {
        rawMime,
        normalizedMime,
        extraParams,
        originalDataUriPrefix: trimmed.slice(0, prefixEndIndex),
        originalRawBase64: rawBase64,
        trimmed,
    };
}

function extractMailInlineRefIdFromSrc(srcValue) {
    if (typeof srcValue !== 'string') return null;
    const match = srcValue.trim().match(MAIL_INLINE_SRC_RE);
    if (!match) return null;
    return match[1].toLowerCase();
}

function buildMailInlineImageUrl(refId) {
    const normalized = String(refId || '').trim().toLowerCase();
    if (!UUID_V4_OR_ANY_RE.test(normalized)) {
        throw new Error(`Invalid inline image refId: ${refId}`);
    }
    return `${MAIL_INLINE_URL_PREFIX}${normalized}`;
}

function replaceAttributeValuePreservingNameAndQuote(rawAttrSlice, newValue) {
    const eqIndex = rawAttrSlice.indexOf('=');
    if (eqIndex < 0) {
        return `src="${newValue}"`;
    }
    const prefix = rawAttrSlice.slice(0, eqIndex + 1);
    const rhs = rawAttrSlice.slice(eqIndex + 1);
    const leadingWsMatch = rhs.match(/^\s*/);
    const leadingWs = leadingWsMatch ? leadingWsMatch[0] : '';
    const valuePart = rhs.slice(leadingWs.length);

    if (valuePart.startsWith('"') && valuePart.endsWith('"') && valuePart.length >= 2) {
        return `${prefix}${leadingWs}"${newValue}"`;
    }
    if (valuePart.startsWith("'") && valuePart.endsWith("'") && valuePart.length >= 2) {
        return `${prefix}${leadingWs}'${newValue}'`;
    }
    return `${prefix}${leadingWs}"${newValue}"`;
}

/**
 * Scan `<img src="...">` attributes in HTML using htmlparser2 with exact byte/char offsets.
 * Never touches `<script>`, `<style>`, comments, text nodes, or non-`<img>` tags.
 */
function scanImgSrcAttributes(html) {
    if (typeof html !== 'string' || !html) return [];

    const results = [];
    let currentTagName = null;

    const parser = new htmlparser2.Parser({
        onopentagname(name) {
            currentTagName = String(name || '').toLowerCase();
        },
        onattribute(name, value, quote) {
            if (currentTagName !== 'img') return;
            if (String(name || '').toLowerCase() !== 'src') return;
            const attrStart = parser.startIndex;
            const attrEnd = parser.endIndex;
            if (attrStart < 0 || attrEnd <= attrStart || attrEnd > html.length) return;
            const rawAttrSlice = html.slice(attrStart, attrEnd);
            results.push({
                occurrenceIndex: results.length,
                attrStart,
                attrEnd,
                rawAttrSlice,
                value: String(value || ''),
                quote: quote ?? null,
            });
        },
        onopentag() {
            currentTagName = null;
        },
    }, {
        decodeEntities: false,
        recognizeSelfClosing: true,
    });

    parser.write(html);
    parser.end();

    return results;
}

function applyAttributeReplacements(html, replacements) {
    if (!replacements || replacements.length === 0) return html;
    const sorted = [...replacements].sort((a, b) => a.attrStart - b.attrStart);
    const parts = [];
    let cursor = 0;

    for (const item of sorted) {
        if (item.attrStart < cursor || item.attrEnd > html.length) {
            throw new Error('Overlapping or out-of-range HTML attribute replacement');
        }
        parts.push(html.slice(cursor, item.attrStart));
        parts.push(item.replacementAttr);
        cursor = item.attrEnd;
    }
    parts.push(html.slice(cursor));
    return parts.join('');
}

function extractReferencedMailInlineRefIds(html) {
    const attrs = scanImgSrcAttributes(html);
    const ids = new Set();
    for (const attr of attrs) {
        const refId = extractMailInlineRefIdFromSrc(attr.value);
        if (refId) ids.add(refId);
    }
    return ids;
}

/**
 * Externalize inline raster Base64 `<img>` images in an HTML string.
 * Supports:
 * - pre-decode caps (HTML <= 50 MiB, <= 100 images, total decoded <= 40 MiB, single <= 10 MiB / 14 MiB base64)
 * - sharp two-stage metadata + bounded decode validation
 * - reusing existing `refId` per `(emailId, sha256)` when `existingRefsBySha256` is supplied
 * - optional `dryRun` (validates & computes output without writing object files)
 * - per-occurrence rollback metadata for byte-for-byte restoration
 */
async function externalizeInlineImagesInHtml(html, options = {}) {
    const {
        uploadsRoot,
        existingRefsBySha256 = new Map(),
        dryRun = false,
        timeoutMs,
        sharpImpl,
        generateRefId = () => crypto.randomUUID(),
    } = options;

    if (typeof html !== 'string' || !html) {
        return {
            status: 'noop',
            htmlBody: html,
            refs: [],
            occurrences: [],
            skipped: [],
            stats: { matchedCount: 0, externalizedCount: 0, totalDecodedBytes: 0, uniqueObjectCount: 0 },
        };
    }

    if (Buffer.byteLength(html, 'utf8') > MAX_HTML_BYTES) {
        return {
            status: 'aborted',
            reason: 'html_exceeds_limit',
            htmlBody: html,
            refs: [],
            occurrences: [],
            skipped: [],
            stats: { matchedCount: 0, externalizedCount: 0, totalDecodedBytes: 0, uniqueObjectCount: 0 },
        };
    }

    const imgSrcAttrs = scanImgSrcAttributes(html);
    const dataCandidates = [];
    for (const attr of imgSrcAttrs) {
        const parsed = parseRasterDataUri(attr.value);
        if (parsed) {
            dataCandidates.push({ attr, parsed });
        }
    }

    if (dataCandidates.length === 0) {
        return {
            status: 'noop',
            htmlBody: html,
            refs: [],
            occurrences: [],
            skipped: [],
            stats: { matchedCount: 0, externalizedCount: 0, totalDecodedBytes: 0, uniqueObjectCount: 0 },
        };
    }

    if (dataCandidates.length > MAX_EMAIL_INLINE_IMAGES) {
        return {
            status: 'aborted',
            reason: 'image_count_exceeds_limit',
            htmlBody: html,
            refs: [],
            occurrences: [],
            skipped: [],
            stats: { matchedCount: dataCandidates.length, externalizedCount: 0, totalDecodedBytes: 0, uniqueObjectCount: 0 },
        };
    }

    let totalDecodedBytes = 0;
    const refsBySha = new Map();
    const replacements = [];
    const occurrences = [];
    const skipped = [];

    for (const candidate of dataCandidates) {
        const { attr, parsed } = candidate;
        const decoded = decodeStrictBase64(parsed.originalRawBase64);
        if (!decoded.ok) {
            skipped.push({
                occurrenceIndex: attr.occurrenceIndex,
                reason: decoded.reason,
            });
            continue;
        }

        if (totalDecodedBytes + decoded.buffer.length > MAX_EMAIL_TOTAL_DECODED_BYTES) {
            return {
                status: 'aborted',
                reason: 'total_decoded_bytes_exceeds_limit',
                htmlBody: html,
                refs: [],
                occurrences: [],
                skipped,
                stats: {
                    matchedCount: dataCandidates.length,
                    externalizedCount: 0,
                    totalDecodedBytes,
                    uniqueObjectCount: refsBySha.size,
                },
            };
        }

        const validated = await validateRasterImageBuffer(decoded.buffer, {
            declaredMime: parsed.normalizedMime,
            timeoutMs,
            sharpImpl,
        });
        if (!validated.ok) {
            skipped.push({
                occurrenceIndex: attr.occurrenceIndex,
                reason: validated.reason,
                error: validated.error,
            });
            continue;
        }

        totalDecodedBytes += validated.sizeBytes;

        let refRecord = refsBySha.get(validated.sha256);
        if (!refRecord) {
            const existingRef = existingRefsBySha256 instanceof Map
                ? existingRefsBySha256.get(validated.sha256)
                : existingRefsBySha256?.[validated.sha256];

            if (!dryRun) {
                await writeImmutableObject(decoded.buffer, {
                    sha256: validated.sha256,
                    ext: validated.ext,
                    uploadsRoot,
                });
            }

            refRecord = {
                refId: existingRef?.refId ? String(existingRef.refId).toLowerCase() : String(generateRefId()).toLowerCase(),
                storageVersion: 1,
                sha256: validated.sha256,
                mimeType: validated.mimeType,
                ext: validated.ext,
                sizeBytes: validated.sizeBytes,
                width: validated.width,
                height: validated.height,
            };
            refsBySha.set(validated.sha256, refRecord);
        }

        const newUrl = buildMailInlineImageUrl(refRecord.refId);
        const replacementAttr = replaceAttributeValuePreservingNameAndQuote(attr.rawAttrSlice, newUrl);

        replacements.push({
            attrStart: attr.attrStart,
            attrEnd: attr.attrEnd,
            replacementAttr,
        });

        occurrences.push({
            occurrenceIndex: attr.occurrenceIndex,
            refId: refRecord.refId,
            sha256: refRecord.sha256,
            ext: refRecord.ext,
            mimeType: refRecord.mimeType,
            sizeBytes: refRecord.sizeBytes,
            originalAttrRaw: attr.rawAttrSlice,
            replacementAttrRaw: replacementAttr,
            originalDataUriPrefix: parsed.originalDataUriPrefix,
            originalRawBase64: parsed.originalRawBase64,
        });
    }

    if (replacements.length === 0) {
        return {
            status: 'noop',
            htmlBody: html,
            refs: [],
            occurrences: [],
            skipped,
            stats: {
                matchedCount: dataCandidates.length,
                externalizedCount: 0,
                totalDecodedBytes: 0,
                uniqueObjectCount: 0,
            },
        };
    }

    const rewrittenHtml = applyAttributeReplacements(html, replacements);

    return {
        status: 'rewritten',
        htmlBody: rewrittenHtml,
        refs: Array.from(refsBySha.values()),
        occurrences,
        skipped,
        stats: {
            matchedCount: dataCandidates.length,
            externalizedCount: replacements.length,
            totalDecodedBytes,
            uniqueObjectCount: refsBySha.size,
        },
    };
}

/**
 * Structured HTML tokenization for IMAP dedup comparison:
 * Replaces `<img src="data:image/...">` and `<img src="/api/uploads/mail-inline/<refId>">`
 * with structured token objects so plain text / placeholder strings can NEVER collide
 * with image identity tokens, and two emails with identical text but different images
 * NEVER false-match.
 */
function tokenizeHtmlForDedup(html, refShaByRefId = new Map()) {
    const normalizedHtml = String(html || '').trim();
    if (!normalizedHtml) return [];

    const imgSrcAttrs = scanImgSrcAttributes(normalizedHtml);
    if (imgSrcAttrs.length === 0) {
        return [{ kind: 'html', text: normalizedHtml }];
    }

    const tokens = [];
    let cursor = 0;

    for (const attr of imgSrcAttrs) {
        let imageToken = null;
        const parsedData = parseRasterDataUri(attr.value);
        if (parsedData) {
            const decoded = decodeStrictBase64(parsedData.originalRawBase64);
            if (decoded.ok) {
                const sha256 = crypto.createHash('sha256').update(decoded.buffer).digest('hex');
                imageToken = { kind: 'img_src', sha256 };
            }
        } else {
            const refId = extractMailInlineRefIdFromSrc(attr.value);
            if (refId) {
                const knownSha = refShaByRefId instanceof Map
                    ? refShaByRefId.get(refId)
                    : refShaByRefId?.[refId];
                if (knownSha) {
                    imageToken = { kind: 'img_src', sha256: String(knownSha).trim().toLowerCase() };
                } else {
                    imageToken = { kind: 'unresolved_ref', refId };
                }
            }
        }

        if (!imageToken) continue;

        const eqIndex = attr.rawAttrSlice.indexOf('=');
        const attrPrefix = eqIndex >= 0 ? attr.rawAttrSlice.slice(0, eqIndex + 1) : 'src=';
        const beforeText = normalizedHtml.slice(cursor, attr.attrStart) + attrPrefix;
        if (beforeText) {
            tokens.push({ kind: 'html', text: beforeText });
        }
        tokens.push(imageToken);
        cursor = attr.attrEnd;
    }

    const tail = normalizedHtml.slice(cursor);
    if (tail) {
        tokens.push({ kind: 'html', text: tail });
    }

    return tokens;
}

function areDedupHtmlTokenListsEqual(tokensA, tokensB) {
    if (!Array.isArray(tokensA) || !Array.isArray(tokensB)) return false;
    if (tokensA.length !== tokensB.length) return false;

    for (let i = 0; i < tokensA.length; i += 1) {
        const a = tokensA[i];
        const b = tokensB[i];
        if (!a || !b || a.kind !== b.kind) return false;
        if (a.kind === 'html') {
            if (a.text !== b.text) return false;
        } else if (a.kind === 'img_src') {
            if (a.sha256 !== b.sha256) return false;
        } else if (a.kind === 'unresolved_ref') {
            // Unresolved ref never matches a resolved image; only matches identical unresolved ref
            if (a.refId !== b.refId) return false;
        } else {
            return false;
        }
    }

    return true;
}

/**
 * Egress firewall for outbound SMTP payloads:
 * Rejects any payload leaking internal `/api/uploads/` or `/uploads/` URLs,
 * `access_token=` query params, or `data-inline-pending` markers in HTML tags,
 * attributes, CSS `url(...)`, or plain text body.
 */
function assertCleanOutboundPayload({ htmlBody = '', textBody = '' } = {}) {
    const htmlStr = String(htmlBody || '');
    const textStr = String(textBody || '');

    if (htmlStr) {
        let violation = null;
        const parser = new htmlparser2.Parser({
            onattribute(name, value) {
                if (violation) return;
                const attrName = String(name || '').toLowerCase();
                const attrVal = String(value || '');
                if (attrName === 'data-inline-pending') {
                    violation = `Outbound HTML contains unresolved data-inline-pending attribute`;
                    return;
                }
                if (hasInternalUploadLeak(attrVal)) {
                    violation = `Outbound HTML attribute "${attrName}" contains internal upload URL or access_token`;
                }
            },
            ontext(text) {
                if (violation) return;
                const chunk = String(text || '');
                if (hasInternalUploadLeak(chunk)) {
                    violation = 'Outbound HTML content or stylesheet contains internal upload URL or access_token';
                }
            },
            oncomment(comment) {
                if (violation) return;
                const chunk = String(comment || '');
                if (hasInternalUploadLeak(chunk)) {
                    violation = 'Outbound HTML comment contains internal upload URL or access_token';
                }
            },
        }, { decodeEntities: true });

        parser.write(htmlStr);
        parser.end();

        if (!violation && hasInternalUploadLeak(htmlStr)) {
            violation = 'Outbound HTML raw payload contains internal upload URL or access_token';
        }

        if (violation) {
            throw new InlineImageOutboundError(violation, {
                statusCode: 400,
                code: 'OUTBOUND_INTERNAL_URL_LEAK',
            });
        }
    }

    if (textStr) {
        if (hasInternalUploadLeak(textStr)) {
            throw new InlineImageOutboundError(
                'Outbound plain text body contains internal upload URL or access_token',
                {
                    statusCode: 400,
                    code: 'OUTBOUND_INTERNAL_URL_LEAK',
                }
            );
        }
    }
}

module.exports = {
    UUID_V4_OR_ANY_RE,
    InlineImageOutboundError,
    parseRasterDataUri,
    extractMailInlineRefIdFromSrc,
    buildMailInlineImageUrl,
    replaceAttributeValuePreservingNameAndQuote,
    scanImgSrcAttributes,
    applyAttributeReplacements,
    extractReferencedMailInlineRefIds,
    externalizeInlineImagesInHtml,
    tokenizeHtmlForDedup,
    areDedupHtmlTokenListsEqual,
    assertCleanOutboundPayload,
};
