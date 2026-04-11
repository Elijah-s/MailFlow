/**
 * Utilities to extract a translation-friendly text from an email body.
 *
 * Goals:
 * - Prefer translating the latest reply (not the full thread) to keep requests bounded.
 * - Drop pathological content (very long/base64-like lines) that can explode token usage.
 * - Apply a hard size cap to avoid reverse-proxy timeouts and provider limits.
 */

function stripHtml(html) {
    if (!html || typeof html !== 'string') return '';

    let text = html.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '');
    text = text.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '');
    text = text.replace(/<br\s*\/?>/gi, '\n');
    text = text.replace(/<\/(p|div|h[1-6]|li|tr)>/gi, '\n');
    text = text.replace(/<[^>]+>/g, '');
    text = text.replace(/&nbsp;/gi, ' ');
    text = text.replace(/&lt;/g, '<');
    text = text.replace(/&gt;/g, '>');
    text = text.replace(/&amp;/g, '&');
    text = text.replace(/&quot;/g, '"');
    text = text.replace(/&#39;/g, "'");
    text = text.replace(/&#(\d+);/g, (match, dec) => String.fromCharCode(dec));
    text = text.replace(/\r\n/g, '\n');
    text = text.replace(/[ \t]+/g, ' ');
    text = text.replace(/\n{3,}/g, '\n\n');
    return text.trim();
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
    const rawBody = email.htmlBody || email.body || '';
    const stripped = email.htmlBody ? stripHtml(rawBody) : String(rawBody || '').trim();
    // 不再移除引用内容，保留完整的邮件历史记录
    // const noThreads = stripQuotedThread(stripped);
    const withoutLongLines = dropVeryLongLines(stripped, options.maxLineLength);
    return capText(withoutLongLines, options.maxChars);
}

// Legacy behavior (before 2026-01-06): translate full body after HTML stripping, without thread cutting/capping.
// Used only for cache compatibility so old pre-translation results can still be surfaced.
function getLegacyEmailTextForTranslation(email) {
    if (!email) return '';
    const rawBody = email.htmlBody || email.body || '';
    return stripHtml(rawBody);
}

module.exports = {
    getEmailTextForTranslation,
    getLegacyEmailTextForTranslation,
    stripHtml,
    stripQuotedThread,
    dropVeryLongLines,
    capText,
};
