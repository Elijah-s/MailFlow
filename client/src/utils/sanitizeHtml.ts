import DOMPurify from 'dompurify';
import type { Config } from 'dompurify';
import { parseSafeHref } from '../components/mailDetail/urlSafety';

const COMMON_FORBID_TAGS = [
    'style',
    'iframe',
    'object',
    'embed',
    'form',
    'input',
    'button',
    'textarea',
    'select',
    'video',
    'audio',
    'source',
    'track',
    'meta',
    'base',
    'link',
    'script',
];

const COMMON_FORBID_ATTR = ['background', 'poster', 'srcdoc'];

const SAFE_RASTER_DATA_URI = /^data:image\/(?:png|jpe?g|gif|webp);base64,/i;
const DANGEROUS_STYLE_PATTERN = /(?:url\s*\(|image-set\s*\(|expression\s*\(|@import|behavior\s*:|-moz-binding)/i;

function stripAsciiControlAndWhitespace(value: string): string {
    let out = '';
    for (let i = 0; i < value.length; i += 1) {
        if (value.charCodeAt(i) > 32) {
            out += value[i];
        }
    }
    return out;
}

function sanitizeInlineStyle(rawStyle: string): string {
    const safeDeclarations = rawStyle
        .split(';')
        .map(part => part.trim())
        .filter(Boolean)
        .filter(declaration => {
            const normalized = declaration
                .replace(/\/\*[\s\S]*?\*\//g, '')
                .replace(/\\([0-9a-f]{1,6}\s?|.)/gi, '$1');
            return !DANGEROUS_STYLE_PATTERN.test(normalized);
        });
    return safeDeclarations.join('; ');
}

let enforceExternalAnchorAttrs = false;
let hooksRegistered = false;

function ensureHooksRegistered(): void {
    if (hooksRegistered || typeof DOMPurify.addHook !== 'function') return;
    hooksRegistered = true;

    DOMPurify.addHook('uponSanitizeAttribute', (node, data) => {
        const attrName = data.attrName.toLowerCase();

        if (attrName === 'style' && data.attrValue) {
            const cleaned = sanitizeInlineStyle(data.attrValue);
            if (!cleaned) {
                data.keepAttr = false;
                data.attrValue = '';
            } else {
                data.attrValue = cleaned;
            }
            return;
        }

        if (attrName === 'src' || attrName === 'href' || attrName === 'xlink:href' || attrName === 'action' || attrName === 'formaction') {
            const compact = stripAsciiControlAndWhitespace(data.attrValue);
            if (/^data:/i.test(compact)) {
                const isImgSrc = attrName === 'src' && node.tagName === 'IMG';
                if (!isImgSrc || !SAFE_RASTER_DATA_URI.test(data.attrValue.trim())) {
                    data.keepAttr = false;
                    data.attrValue = '';
                }
            }
        }
    });

    DOMPurify.addHook('afterSanitizeAttributes', (node) => {
        if (!enforceExternalAnchorAttrs) return;
        if (node.tagName === 'A') {
            // Strip any misleading title attributes on descendant nodes inside links
            if (typeof node.querySelectorAll === 'function') {
                node.querySelectorAll('[title]').forEach(el => el.removeAttribute('title'));
            }
            const rawHref = (node.getAttribute('href') || '').trim();
            if (!rawHref) return;

            const safe = parseSafeHref(rawHref);
            if (!safe) {
                node.removeAttribute('href');
                node.removeAttribute('target');
                node.removeAttribute('rel');
                node.removeAttribute('title');
                return;
            }

            if (safe.kind === 'upload') {
                // Keep managed upload href intact for uploadUrls/forwardContent;
                // never expose access_token in tooltip.
                node.setAttribute('title', safe.filename);
                return;
            }

            if (safe.kind === 'http') {
                node.setAttribute('href', safe.href);
                node.setAttribute('target', '_blank');
                node.setAttribute('rel', 'noopener noreferrer');
                node.setAttribute('title', safe.href);
                return;
            }

            if (safe.kind === 'mailto') {
                node.setAttribute('href', safe.href);
                node.setAttribute('title', safe.href);
            }
        }
    });
}

ensureHooksRegistered();

const MAIL_HTML_CONFIG: Config = {
    USE_PROFILES: { html: true },
    FORBID_TAGS: COMMON_FORBID_TAGS,
    FORBID_ATTR: COMMON_FORBID_ATTR,
    ADD_ATTR: ['target', 'rel'],
    ALLOW_DATA_ATTR: false,
};

const BASIC_MARKDOWN_CONFIG: Config = {
    ALLOWED_TAGS: ['p', 'br', 'strong', 'em', 'code', 'pre', 'ul', 'ol', 'li', 'h2', 'h3', 'h4'],
    ALLOWED_ATTR: [],
};

const ANALYSIS_MARKDOWN_CONFIG: Config = {
    USE_PROFILES: { html: true },
    FORBID_TAGS: COMMON_FORBID_TAGS,
    FORBID_ATTR: [...COMMON_FORBID_ATTR, 'style'],
    ADD_TAGS: ['span'],
    ADD_ATTR: ['class'],
    ALLOW_DATA_ATTR: false,
};

const KNOWLEDGE_DOC_CONFIG: Config = {
    USE_PROFILES: { html: true },
    FORBID_TAGS: COMMON_FORBID_TAGS,
    FORBID_ATTR: [...COMMON_FORBID_ATTR, 'style'],
    ALLOWED_URI_REGEXP: /^(?:data:image\/(?:png|jpe?g|gif|webp);base64,|https?:)/i,
    ALLOW_DATA_ATTR: false,
};

export function escapeHtml(text: string): string {
    return String(text || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/** Parse HTML inside an inert DOMParser document (never fetches remote images or runs inline handlers). */
export function extractInertTextFromHtml(html: string): string {
    if (!html || typeof DOMParser === 'undefined') return '';
    try {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        doc.querySelectorAll('style, script, noscript, template, title').forEach(el => el.remove());
        return doc.body.textContent || '';
    } catch {
        return '';
    }
}

function parseCssLengthPx(raw: string | null | undefined): number | null {
    if (!raw) return null;
    const match = String(raw).trim().match(/^(\d+(?:\.\d+)?)(?:px)?$/i);
    if (!match) return null;
    const val = Number.parseFloat(match[1]);
    return Number.isFinite(val) ? val : null;
}

function parseInlineStyleMap(styleAttr: string | null): Record<string, string> {
    const map: Record<string, string> = {};
    if (!styleAttr) return map;
    for (const part of styleAttr.split(';')) {
        const idx = part.indexOf(':');
        if (idx <= 0) continue;
        const prop = part.slice(0, idx).trim().toLowerCase();
        const val = part.slice(idx + 1).replace(/!important/gi, '').trim().toLowerCase();
        if (prop) map[prop] = val;
    }
    return map;
}

function isDirectlyHiddenElement(el: Element): boolean {
    if (el.hasAttribute('hidden')) return true;
    const style = parseInlineStyleMap(el.getAttribute('style'));
    if (style.display === 'none' || style.visibility === 'hidden') return true;
    if (style.opacity !== undefined) {
        const op = Number.parseFloat(style.opacity);
        if (Number.isFinite(op) && op <= 0) return true;
    }
    return false;
}

function isTrackingPixelImg(img: Element): boolean {
    const style = parseInlineStyleMap(img.getAttribute('style'));
    const widthPx = parseCssLengthPx(style.width) ?? parseCssLengthPx(img.getAttribute('width'));
    const heightPx = parseCssLengthPx(style.height) ?? parseCssLengthPx(img.getAttribute('height'));
    if (widthPx === 0 || heightPx === 0) return true;
    if (widthPx !== null && heightPx !== null && widthPx <= 2 && heightPx <= 2) return true;
    return false;
}

function hasRenderableImgSource(img: Element): boolean {
    if (img.hasAttribute('data-remote-pending') || img.hasAttribute('data-inline-pending')) return true;
    const src = (img.getAttribute('src') || '').trim();
    if (!src) return false;
    if (SAFE_RASTER_DATA_URI.test(src)) return true;
    if (/^\/(?:api\/)?uploads\//i.test(src)) return true;
    if (/^\/api\/emails\/\d+\/remote-image\?/i.test(src)) return true;
    if (/^https?:\/\//i.test(src)) return true;
    return false;
}

interface VisibleHtmlContentAnalysis {
    hasText: boolean;
    visibleImageCount: number;
}

/**
 * Single-pass inert DOM analysis returning both visible text presence and visible
 * non-tracking-pixel image count (excluding hidden elements/ancestors for BOTH
 * text and images, plus tracking pixels and unrenderable image sources).
 */
export function analyzeVisibleHtmlContent(html: string | null | undefined): VisibleHtmlContentAnalysis {
    if (!html || typeof DOMParser === 'undefined') {
        return { hasText: false, visibleImageCount: 0 };
    }
    try {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        if (!doc.body) return { hasText: false, visibleImageCount: 0 };
        doc.body.querySelectorAll('style, script, noscript, template, title').forEach(el => el.remove());

        // Remove all hidden subtrees before checking text or counting images
        for (const el of Array.from(doc.body.querySelectorAll('*'))) {
            if (!el.isConnected) continue;
            if (isDirectlyHiddenElement(el)) {
                el.remove();
            }
        }

        const hasText = (doc.body.textContent || '').trim().length > 0;
        let visibleImageCount = 0;

        for (const img of Array.from(doc.body.querySelectorAll('img'))) {
            if (!hasRenderableImgSource(img)) continue;
            if (isTrackingPixelImg(img)) continue;
            visibleImageCount += 1;
        }

        return { hasText, visibleImageCount };
    } catch {
        return { hasText: false, visibleImageCount: 0 };
    }
}

export function sanitizeMailHtml(html: string): string {
    ensureHooksRegistered();
    enforceExternalAnchorAttrs = true;
    try {
        return DOMPurify.sanitize(html, MAIL_HTML_CONFIG);
    } finally {
        enforceExternalAnchorAttrs = false;
    }
}

export function sanitizeBasicMarkdownHtml(html: string): string {
    ensureHooksRegistered();
    return DOMPurify.sanitize(html, BASIC_MARKDOWN_CONFIG);
}

export function sanitizeAnalysisMarkdownHtml(html: string): string {
    ensureHooksRegistered();
    return DOMPurify.sanitize(html, ANALYSIS_MARKDOWN_CONFIG);
}

export function sanitizeKnowledgeDocHtml(html: string): string {
    ensureHooksRegistered();
    return DOMPurify.sanitize(html, KNOWLEDGE_DOC_CONFIG);
}
