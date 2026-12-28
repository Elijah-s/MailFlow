const SKIP_SUBTREE_SELECTOR = 'script, style, noscript, template, title';

const VOID_NEWLINE_TAGS = new Set(['BR', 'HR']);

const BLOCK_NEWLINE_TAGS = new Set([
    'P',
    'DIV',
    'H1',
    'H2',
    'H3',
    'H4',
    'H5',
    'H6',
    'LI',
    'TR',
    'CAPTION',
    'DT',
    'DD',
    'FIGCAPTION',
    'PRE',
    'BLOCKQUOTE',
    'SECTION',
    'ARTICLE',
    'TABLE',
]);

const CELL_SPACE_TAGS = new Set(['TD', 'TH']);

function walkNodeForText(node: Node, chunks: string[]): void {
    if (node.nodeType === 3) {
        if (node.nodeValue) chunks.push(node.nodeValue);
        return;
    }
    if (node.nodeType !== 1) return;

    const el = node as Element;
    const tag = el.tagName.toUpperCase();
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE' || tag === 'TITLE' || tag === 'HEAD') {
        return;
    }

    if (VOID_NEWLINE_TAGS.has(tag)) {
        chunks.push('\n');
        return;
    }

    if (CELL_SPACE_TAGS.has(tag)) {
        chunks.push(' ');
    }

    for (let child = el.firstChild; child; child = child.nextSibling) {
        walkNodeForText(child, chunks);
    }

    if (BLOCK_NEWLINE_TAGS.has(tag)) {
        chunks.push('\n');
    } else if (CELL_SPACE_TAGS.has(tag)) {
        chunks.push(' ');
    }
}

function normalizeExtractedText(raw: string): string {
    return raw
        .replace(/\u00a0/g, ' ')
        .replace(/\r\n?/g, '\n')
        .replace(/[ \t]+/g, ' ')
        .replace(/[ \t]*\n[ \t]*/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/**
 * Inert HTML-to-text extraction matching backend `server/utils/htmlText.js`:
 * skips head/title/script/style/noscript/template, decodes all HTML5 entities
 * single-pass via inert DOMParser (never fetches remote images or runs scripts),
 * and preserves block/table boundaries consistently.
 */
export function stripHtmlToText(value: string | null | undefined): string {
    if (!value || typeof value !== 'string') return '';

    if (typeof DOMParser !== 'undefined') {
        try {
            const doc = new DOMParser().parseFromString(value, 'text/html');
            if (doc.body) {
                doc.body.querySelectorAll(SKIP_SUBTREE_SELECTOR).forEach(el => el.remove());
                const chunks: string[] = [];
                walkNodeForText(doc.body, chunks);
                return normalizeExtractedText(chunks.join(''));
            }
        } catch {
            // Fall through to non-DOM fallback
        }
    }

    const fallback = value
        .replace(/<(head|title|script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
        .replace(/<\s*(?:br|hr)\s*\/?\s*>/gi, '\n')
        .replace(/<\/\s*(?:p|div|h[1-6]|li|tr|caption|dt|dd|figcaption|pre|blockquote|section|article|table)\s*>/gi, '\n')
        .replace(/<\/?\s*(?:td|th)\b[^>]*>/gi, ' ')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'");
    return normalizeExtractedText(fallback);
}

/**
 * Extract the authoritative plain-text source for translation identity & preview
 * matching backend priority (`htmlBody` first, then plain `body`). Never parses
 * plain-text-only emails as HTML.
 */
export function extractEmailTranslationSourceText(
    email: { htmlBody?: string | null; body?: string | null } | null | undefined,
): string {
    if (!email) return '';
    if (email.htmlBody) {
        return stripHtmlToText(email.htmlBody);
    }
    return String(email.body || '').trim();
}
