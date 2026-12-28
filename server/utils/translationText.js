/**
 * Utilities to extract a translation-friendly text from an email body.
 *
 * Goals:
 * - Prefer translating the latest reply (not the full thread) to keep requests bounded.
 * - Drop pathological content (very long/base64-like lines) that can explode token usage.
 * - Apply a hard size cap to avoid reverse-proxy timeouts and provider limits.
 */

const {
    stripHtmlForTranslation,
    stripHtmlLegacy,
} = require('./htmlText');

function stripHtml(html) {
    return stripHtmlForTranslation(html);
}

function dropVeryLongLines(text, maxLineLength = 2000) {
    const maxLen = Math.max(200, Number.parseInt(String(maxLineLength || 0), 10) || 2000);
    return String(text || '')
        .split('\n')
        .filter(line => line.length <= maxLen)
        .join('\n');
}

function findQuotedThreadCutIndex(text) {
    const t = String(text || '');
    if (!t) return -1;

    const patterns = [
        // Common English mail clients
        /^\s*-{2,}\s*Original Message\s*-{2,}\s*$/i,
        /^\s*-{2,}\s*Forwarded message\s*-{2,}\s*$/i,
        /^\s*-{8,}\s*Forwarded message\s*-{8,}\s*$/i,
        /^\s*On .{0,200}wrote:\s*$/i,
        /^\s*From:\s+.+$/i,
        /^\s*Sent:\s+.+$/i,
        /^\s*Subject:\s+.+$/i,
        /^\s*To:\s+.+$/i,

        // Common Chinese mail clients
        /^\s*-{2,}\s*原始邮件\s*-{2,}\s*$/i,
        /^\s*-{2,}\s*转发邮件\s*-{2,}\s*$/i,
        /^\s*在.{0,200}写道：\s*$/i,
        /^\s*发件人：.+$/i,
        /^\s*发送时间：.+$/i,
        /^\s*主题：.+$/i,
        /^\s*收件人：.+$/i,
    ];

    const lines = t.split('\n');
    let offset = 0;
    for (const line of lines) {
        for (const re of patterns) {
            if (re.test(line)) return offset;
        }
        offset += line.length + 1;
    }

    return -1;
}

function stripQuotedThread(text) {
    const t = String(text || '').trim();
    if (!t) return '';

    const cut = findQuotedThreadCutIndex(t);
    if (cut > 0) {
        return t.slice(0, cut).trim();
    }

    // Heuristic: if trailing part is mostly quoted ("> "), keep only the prefix.
    const lines = t.split('\n');
    let quoteStart = -1;
    for (let i = 0; i < lines.length; i += 1) {
        const window = lines.slice(i, i + 12);
        if (window.length < 8) break;
        const quoted = window.filter(l => l.trim().startsWith('>')).length;
        if (quoted >= 8) {
            quoteStart = i;
            break;
        }
    }
    if (quoteStart > 0) {
        return lines.slice(0, quoteStart).join('\n').trim();
    }

    return t;
}

function capText(text, maxChars) {
    const max = Math.max(2000, Number.parseInt(String(maxChars || 0), 10) || 60000);
    const t = String(text || '').trim();
    if (t.length <= max) return t;
    return `${t.slice(0, max).trim()}\n\n[...内容过长，已截断用于翻译（最多 ${max} 字符）...]`;
}

function getEmailTextForTranslation(email, options = {}) {
    if (!email) return '';
    const stripped = email.htmlBody
        ? stripHtml(email.htmlBody)
        : String(email.body || '').trim();
    // 不再移除引用内容，保留完整的邮件历史记录
    // const noThreads = stripQuotedThread(stripped);
    const withoutLongLines = dropVeryLongLines(stripped, options.maxLineLength);
    return capText(withoutLongLines, options.maxChars);
}

// Legacy behavior (before 2026-01-06): translate full body after HTML stripping, without thread cutting/capping.
// Used only for cache compatibility so old pre-translation results can still be surfaced.
function getLegacyEmailTextForTranslation(email) {
    if (!email) return '';
    return email.htmlBody
        ? stripHtml(email.htmlBody)
        : String(email.body || '').trim();
}

function getLegacyPreEntityFixTranslationInput(email, options = {}) {
    if (!email || !email.htmlBody) return '';
    const stripped = stripHtmlLegacy(email.htmlBody);
    const withoutLongLines = dropVeryLongLines(stripped, options.maxLineLength);
    return capText(withoutLongLines, options.maxChars);
}

function getLegacyPreEntityFixUncappedText(email) {
    if (!email || !email.htmlBody) return '';
    return stripHtmlLegacy(email.htmlBody);
}

function getTranslationInput(email) {
    return getEmailTextForTranslation(email, {
        maxChars: process.env.TRANSLATION_MAX_CHARS,
        maxLineLength: process.env.TRANSLATION_MAX_LINE_LENGTH,
    });
}

/**
 * 解析缓存的翻译
 */
function parseCachedTranslation(value) {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    if (!trimmed) return '';
    // Only parse JSON arrays/objects so numeric/boolean/null plain-text translations
    // like "12345" stay strings symmetrically with saveTranslationCache.
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
        try {
            return JSON.parse(trimmed);
        } catch {
            return trimmed;
        }
    }
    return trimmed;
}

/**
 * 检测文本是否主要是中文
 */
function isMainlyChinese(text) {
    if (!text || typeof text !== 'string') return false;
    const chineseRegex = /[\u4e00-\u9fff\u3400-\u4dbf\uff00-\uffef\u3000-\u303f]/g;
    const chineseMatches = text.match(chineseRegex) || [];
    const allCharsRegex = /\S/g;
    const allMatches = text.match(allCharsRegex) || [];
    if (allMatches.length === 0) return false;
    const chineseRatio = chineseMatches.length / allMatches.length;
    return chineseRatio > 0.5;
}

function hasTranslationErrorSegments(value) {
    if (typeof value === 'string') {
        return value.includes('[Translation Error:') || value.includes('Invalid JSON response');
    }
    if (!Array.isArray(value)) return false;
    return value.some(seg => {
        const translated = String(seg?.translated || '');
        return translated.includes('[Translation Error:') || translated.includes('Invalid JSON response');
    });
}

module.exports = {
    getEmailTextForTranslation,
    getLegacyEmailTextForTranslation,
    getLegacyPreEntityFixTranslationInput,
    getLegacyPreEntityFixUncappedText,
    stripHtml,
    stripHtmlLegacy,
    stripQuotedThread,
    dropVeryLongLines,
    capText,
    getTranslationInput,
    parseCachedTranslation,
    isMainlyChinese,
    hasTranslationErrorSegments,
};
