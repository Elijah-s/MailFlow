'use strict';

const { Parser } = require('htmlparser2');

const SKIP_SUBTREE_TAGS = new Set([
    'head',
    'title',
    'script',
    'style',
    'noscript',
    'template',
]);

const VOID_NEWLINE_TAGS = new Set(['br', 'hr']);

const BLOCK_NEWLINE_TAGS = new Set([
    'p',
    'div',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'li',
    'tr',
    'caption',
    'dt',
    'dd',
    'figcaption',
    'pre',
    'blockquote',
    'section',
    'article',
    'table',
]);

const CAPTION_IMPLICIT_CLOSE_TAGS = new Set(['tr', 'thead', 'tbody', 'tfoot', 'colgroup']);

const CELL_SPACE_TAGS = new Set(['td', 'th']);

const LEGACY_BASIC_NAMED_ENTITIES = new Set(['lt', 'gt', 'amp', 'quot']);
const LEGACY_UNDECODED_ENTITY_RE = /&(?:#x[0-9a-fA-F]+;|[A-Za-z][A-Za-z0-9]{1,31};)/g;

/**
 * Decode a single HTML entity reference via htmlparser2 (single pass).
 * Returns the original token if it is not a recognized HTML5 entity.
 */
function decodeSingleHtmlEntity(token) {
    let decoded = '';
    const parser = new Parser({
        ontext(text) {
            decoded += text;
        },
    }, { decodeEntities: true });
    parser.write(token);
    parser.end();
    return decoded;
}

/**
 * Decode ONLY HTML5 named entities and hex numeric entities that the legacy
 * 6-entity + decimal-only stripHtml implementation left undecoded.
 */
function decodeOnlyLegacyUndecodedEntities(text) {
    if (!text || typeof text !== 'string' || !text.includes('&')) {
        return String(text || '');
    }
    return text.replace(LEGACY_UNDECODED_ENTITY_RE, (match) => {
        const inner = match.slice(1, -1);
        if (!inner.startsWith('#')) {
            if (inner.toLowerCase() === 'nbsp' || LEGACY_BASIC_NAMED_ENTITIES.has(inner)) {
                return match;
            }
        }
        return decodeSingleHtmlEntity(match);
    });
}

/**
 * Check whether text still contains any recognized HTML5 named or hex entity
 * that the legacy decoder failed to decode (e.g., &Ecy;, &#x41F;, &mdash;).
 */
function containsUnresolvedLegacyEntity(text) {
    if (!text || typeof text !== 'string' || !text.includes('&')) return false;
    LEGACY_UNDECODED_ENTITY_RE.lastIndex = 0;
    let match;
    while ((match = LEGACY_UNDECODED_ENTITY_RE.exec(text)) !== null) {
        const token = match[0];
        const inner = token.slice(1, -1);
        if (!inner.startsWith('#')) {
            if (inner.toLowerCase() === 'nbsp' || LEGACY_BASIC_NAMED_ENTITIES.has(inner)) {
                continue;
            }
        }
        if (decodeSingleHtmlEntity(token) !== token) {
            return true;
        }
    }
    return false;
}

/**
 * Extract readable multi-line text from HTML using htmlparser2 (single-pass HTML5
 * entity decoding, skipping non-body/non-rendered subtrees).
 */
function stripHtmlForTranslation(html) {
    if (!html || typeof html !== 'string') return '';

    const chunks = [];
    let skipDepth = 0;
    let inCaption = false;

    const parser = new Parser({
        onopentagname(name) {
            const lower = name.toLowerCase();
            if (SKIP_SUBTREE_TAGS.has(lower)) {
                skipDepth += 1;
                return;
            }
            if (skipDepth > 0) return;
            if (lower === 'caption') {
                inCaption = true;
                return;
            }
            if (inCaption && CAPTION_IMPLICIT_CLOSE_TAGS.has(lower)) {
                chunks.push('\n');
                inCaption = false;
            }
            if (VOID_NEWLINE_TAGS.has(lower)) {
                chunks.push('\n');
            } else if (CELL_SPACE_TAGS.has(lower)) {
                chunks.push(' ');
            }
        },
        ontext(text) {
            if (skipDepth > 0) return;
            chunks.push(text);
        },
        onclosetag(name) {
            const lower = name.toLowerCase();
            if (SKIP_SUBTREE_TAGS.has(lower)) {
                skipDepth = Math.max(0, skipDepth - 1);
                return;
            }
            if (skipDepth > 0) return;
            if (lower === 'caption') {
                if (inCaption) {
                    chunks.push('\n');
                    inCaption = false;
                }
                return;
            }
            if (BLOCK_NEWLINE_TAGS.has(lower)) {
                chunks.push('\n');
            } else if (CELL_SPACE_TAGS.has(lower)) {
                chunks.push(' ');
            }
        },
    }, { decodeEntities: true });

    parser.write(html);
    parser.end();

    return chunks
        .join('')
        .replace(/\u00a0/g, ' ')
        .replace(/\r\n?/g, '\n')
        .replace(/[ \t]+/g, ' ')
        .replace(/[ \t]*\n[ \t]*/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/**
 * Extract compact single-line preview text from HTML (preserves historical
 * single-line preview semantics while decoding HTML5 entities cleanly).
 */
function stripHtmlForPreview(html) {
    if (!html || typeof html !== 'string') return '';

    const chunks = [];
    let skipDepth = 0;

    const parser = new Parser({
        onopentagname(name) {
            const lower = name.toLowerCase();
            if (SKIP_SUBTREE_TAGS.has(lower)) {
                skipDepth += 1;
                return;
            }
            if (skipDepth === 0) {
                chunks.push(' ');
            }
        },
        ontext(text) {
            if (skipDepth > 0) return;
            chunks.push(text);
        },
        onclosetag(name) {
            const lower = name.toLowerCase();
            if (SKIP_SUBTREE_TAGS.has(lower)) {
                skipDepth = Math.max(0, skipDepth - 1);
                return;
            }
            if (skipDepth === 0) {
                chunks.push(' ');
            }
        },
    }, { decodeEntities: true });

    parser.write(html);
    parser.end();

    return chunks
        .join('')
        .replace(/\u00a0/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Normalize plain-text preview without running HTML parsing or entity decoding.
 */
function normalizePlainPreview(text) {
    if (!text || typeof text !== 'string') return '';
    return text
        .replace(/\u00a0/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Exact pre-fix legacy stripHtml implementation, retained SOLELY to verify
 * strict entity-only diffs when evaluating historical TranslationCaches/Jobs.
 */
function stripHtmlLegacy(html) {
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

module.exports = {
    stripHtmlForTranslation,
    stripHtmlForPreview,
    normalizePlainPreview,
    stripHtmlLegacy,
    decodeOnlyLegacyUndecodedEntities,
    containsUnresolvedLegacyEntity,
};
