import type { Email } from '../api/client';

/**
 * Select the latest incoming email from thread results.
 * If currentEmailId is provided and is incoming, prefer it.
 * Otherwise pick the most recent incoming by receivedAt.
 */
export function getLatestIncomingEmail(
    emails: Email[],
    currentEmailId?: number
): Email | null {
    if (!emails || emails.length === 0) return null;

    const incoming = emails.filter(e => e.direction === 'incoming');
    if (incoming.length === 0) return null;

    if (currentEmailId) {
        const current = incoming.find(e => e.id === currentEmailId);
        if (current) return current;
    }

    return incoming.reduce((latest, e) => {
        if (!latest) return e;
        const latestDate = latest.receivedAt ? new Date(latest.receivedAt).getTime() : 0;
        const thisDate = e.receivedAt ? new Date(e.receivedAt).getTime() : 0;
        return thisDate > latestDate ? e : latest;
    }, null as Email | null);
}

/**
 * Strip quoted/replied content from an email body, returning only the
 * latest visible message text. Handles both HTML and plain-text conventions.
 *
 * Primary strategy: content-based — extract fingerprints from previousTexts
 * (plain-text bodies of earlier emails in the thread) and find where they
 * first appear in the current email. Cut there.
 *
 * Fallback strategy: format-based patterns (blockquote / gmail_quote / <hr> /
 * "On … wrote:" headers).
 *
 * @param email          The email to strip.
 * @param previousTexts  Plain-text bodies of earlier emails (newest-first).
 *                       Pass these so content-based detection works.
 */
export function extractLatestVisibleBody(email: Email, previousTexts?: string[]): string {
    const html = email.htmlBody;
    const plain = email.body || '';

    if (html) {
        const stripped = stripQuoteFromHtml(html, previousTexts);
        if (stripped.trim().length > 0) return stripped;
    }

    if (plain) {
        const stripped = stripQuoteFromPlain(plain, previousTexts);
        if (stripped.trim().length > 0) return stripped;
    }

    return plain;
}

// ---------------------------------------------------------------------------
// Content-based detection helpers
// ---------------------------------------------------------------------------

/**
 * Normalize text for fuzzy comparison: collapse whitespace, lower-case,
 * remove non-breaking spaces.
 */
function normalizeText(text: string): string {
    return text
        .replace(/\u00a0/g, ' ')
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .replace(/[ \t]+/g, ' ')
        .toLowerCase()
        .trim();
}

/**
 * Extract a content fingerprint from an email plain-text body.
 * Returns the first non-header, non-separator line that is ≥ 25 chars,
 * truncated to 90 chars. Returns null if nothing suitable is found.
 */
function extractContentFingerprint(body: string): string | null {
    if (!body) return null;

    const lines = body
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .split('\n')
        .map(l => l.trim());

    for (const line of lines) {
        if (line.length < 25) continue;
        // Skip email header lines
        if (/^(From|To|Cc|Bcc|Subject|Date|Sent|发件人|收件人|抄送|主题|日期|发送时间)\s*:/i.test(line)) continue;
        // Skip "On … wrote:" attribution
        if (/^On\s.{5,}wrote:$/i.test(line)) continue;
        // Skip separator lines
        if (/^[-_=]{5,}/.test(line)) continue;
        // Skip quoted-prefix lines
        if (/^>/.test(line)) continue;

        return line.substring(0, 90);
    }
    return null;
}

/**
 * Build an array of fingerprints from previousTexts (newest-first order
 * is preserved so that the most-recent email's fingerprint is tried first).
 */
function buildFingerprints(previousTexts: string[]): string[] {
    const fps: string[] = [];
    for (const t of previousTexts) {
        const fp = extractContentFingerprint(t);
        if (fp) fps.push(fp);
    }
    return fps;
}

// ---------------------------------------------------------------------------
// HTML-based stripping
// ---------------------------------------------------------------------------

const QUOTE_SELECTORS = [
    'blockquote',
    '.gmail_quote',
    '.yahoo_quoted',
    '.moz-cite-prefix',
    '.gmail_extra',
    '.ms-cite-frame',
    '.WordSection1',
    'div[type="cite"]',
    'div[id^="divRplyFwdMsg"]',
    'div[id^="appendonsend"]',
    'div[class*="quote"]',
];

// Keywords that signal an email forward/reply header block
const HEADER_KEYWORDS_RE = /^(From|Sent|To|Cc|Subject|Date|发件人|发送时间|收件人|抄送|主题|日期)\s*:/im;
// Must contain at least two different header fields to avoid false positives
const MULTI_HEADER_RE = /(From|发件人)[^\n]{0,200}(Sent|Date|发送时间|日期)[^\n]{0,200}(To|收件人)/is;

/**
 * Attempt to cut the container at the first child (or recursive child when
 * there's only a single wrapper) whose textContent contains one of the
 * provided fingerprints.  Starts checking from the SECOND child to avoid
 * removing the first content block.
 *
 * Returns true if a cut was made.
 */
function findAndCutByContent(container: HTMLElement, fingerprints: string[], depth = 0): boolean {
    const children = Array.from(container.children) as HTMLElement[];
    if (children.length === 0) return false;

    // If there is a single wrapper element, try to recurse one level (max 2 deep)
    if (children.length === 1 && depth < 2) {
        return findAndCutByContent(children[0], fingerprints, depth + 1);
    }

    for (const fp of fingerprints) {
        const normFp = normalizeText(fp);
        if (normFp.length < 15) continue;

        // Start from index 1 — never cut the very first child
        for (let i = 1; i < children.length; i++) {
            const childText = normalizeText(children[i].textContent || '');
            if (childText.includes(normFp)) {
                // Remove this child and all following siblings
                let cur: ChildNode | null = children[i];
                while (cur) {
                    const next: ChildNode | null = cur.nextSibling;
                    cur.parentNode?.removeChild(cur);
                    cur = next;
                }
                return true;
            }
        }
    }
    return false;
}

/**
 * Given a DOM container, remove everything from the first quote boundary onwards.
 *
 * Detection order:
 *   1. Content-based: fingerprints from previous emails (most reliable)
 *   2. CSS-selector known quote wrappers
 *   3. <hr> Outlook separator
 *   4. Heuristic "From: / Sent: / To:" text block
 */
function stripQuotesFromContainer(container: HTMLElement, fingerprints?: string[]): void {
    // 1. Content-based detection (primary)
    if (fingerprints?.length && findAndCutByContent(container, fingerprints)) {
        return;
    }

    // 2. CSS-selector based quote removal
    QUOTE_SELECTORS.forEach(sel => {
        try { container.querySelectorAll(sel).forEach(el => el.remove()); } catch { /* skip */ }
    });

    // 3. Cut at <hr> — email clients (Outlook, Apple Mail, Thunderbird) insert <hr>
    //    to separate the original message. Everything from <hr> onwards is quoted.
    const hr = container.querySelector('hr');
    if (hr) {
        const removeFrom = (node: ChildNode) => {
            let cur: ChildNode | null = node;
            while (cur) {
                const next: ChildNode | null = cur.nextSibling;
                cur.parentNode?.removeChild(cur);
                cur = next;
            }
        };
        removeFrom(hr);
        return;
    }

    // 4. Heuristic: find a block element whose text looks like a forwarded-email header
    //    (contains "From:" + "Sent:" + "To:" — typical of Outlook plain-text style forwarding)
    const blocks = Array.from(container.querySelectorAll('p, div, td, li, span'));
    for (const el of blocks) {
        const text = (el as HTMLElement).innerText || el.textContent || '';
        if (MULTI_HEADER_RE.test(text) && HEADER_KEYWORDS_RE.test(text)) {
            let ancestor: Element = el;
            while (ancestor.parentElement && ancestor.parentElement !== container) {
                ancestor = ancestor.parentElement;
            }
            let cur: ChildNode | null = ancestor;
            while (cur) {
                const next: ChildNode | null = cur.nextSibling;
                container.removeChild(cur);
                cur = next;
            }
            break;
        }
    }
}

/**
 * Strip quoted content from HTML, returning plain text (used for translation source).
 *
 * IMPORTANT: removes <style>/<script> tags BEFORE extracting textContent,
 * otherwise CSS code (e.g. "P {margin-top:0;}") leaks into the visible text.
 */
function parseInertHtml(html: string): Document | null {
    if (typeof DOMParser === 'undefined') return null;
    return new DOMParser().parseFromString(html, 'text/html');
}

function stripQuoteFromHtml(html: string, previousTexts?: string[]): string {
    const fingerprints = previousTexts?.length ? buildFingerprints(previousTexts) : undefined;

    const inertDocument = parseInertHtml(html);
    if (inertDocument) {
        try {
            const container = inertDocument.body;
            // Style/script content is NOT visible to the user — remove before textContent
            container.querySelectorAll('style, script, noscript').forEach(el => el.remove());
            stripQuotesFromContainer(container, fingerprints);
            return container.textContent?.trim() || '';
        } catch { /* fall through */ }
    }

    // Regex-based fallback (non-DOM environments like tests)
    let result = html
        // Remove style/script blocks first — their content is not visible
        .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
        .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
        .replace(/<noscript[^>]*>[\s\S]*?<\/noscript>/gi, '')
        .replace(/<blockquote[^>]*>[\s\S]*?<\/blockquote>/gi, '')
        .replace(/<div[^>]*class="[^"]*gmail_quote[^"]*"[\s\S]*?<\/div>/gi, '')
        .replace(/<div[^>]*class="[^"]*yahoo_quoted[^"]*"[\s\S]*?<\/div>/gi, '')
        .replace(/<div[^>]*id="divRplyFwdMsg[^"]*"[\s\S]*?<\/div>/gi, '')
        .replace(/<div[^>]*type="cite"[^>]*>[\s\S]*?<\/div>/gi, '')
        .replace(/<hr[^>]*>[\s\S]*/i, '');
    result = result.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
    return result;
}

/**
 * Strip quoted content from HTML, preserving HTML markup (used for rendering).
 * Returns the stripped innerHTML so formatting is kept for display.
 *
 * @param html           Raw HTML body of the email.
 * @param previousTexts  Plain-text bodies of earlier emails (newest-first).
 */
export function stripQuoteFromHtmlKeepMarkup(html: string, previousTexts?: string[]): string {
    const fingerprints = previousTexts?.length ? buildFingerprints(previousTexts) : undefined;

    const inertDocument = parseInertHtml(html);
    if (inertDocument) {
        try {
            const container = inertDocument.body;
            // Drop style/script — they have no visual content but pollute textContent checks
            container.querySelectorAll('style, script, noscript').forEach(el => el.remove());
            stripQuotesFromContainer(container, fingerprints);
            return container.innerHTML;
        } catch { /* fall through */ }
    }

    // Regex fallback — strip quote blocks but keep other HTML
    return html
        .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
        .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
        .replace(/<noscript[^>]*>[\s\S]*?<\/noscript>/gi, '')
        .replace(/<blockquote[^>]*>[\s\S]*?<\/blockquote>/gi, '')
        .replace(/<div[^>]*class="[^"]*gmail_quote[^"]*"[\s\S]*?<\/div>/gi, '')
        .replace(/<div[^>]*class="[^"]*yahoo_quoted[^"]*"[\s\S]*?<\/div>/gi, '')
        .replace(/<div[^>]*id="divRplyFwdMsg[^"]*"[\s\S]*?<\/div>/gi, '')
        .replace(/<div[^>]*type="cite"[^>]*>[\s\S]*?<\/div>/gi, '')
        .replace(/<hr[^>]*>[\s\S]*/i, '');
}

// ---------------------------------------------------------------------------
// Plain-text stripping
// ---------------------------------------------------------------------------

const PLAIN_SPLICE_MARKERS = [
    /^>.*On\s.*wrote:/i,
    /^On\s.*wrote:/i,
    /^-{2,}\s*Original Message\s*-{2,}/i,
    /^-{2,}\s*原始邮件\s*-{2,}/i,
    /^_{5,}/,
    /^={5,}/,
    /^-{5,}/,
];

function stripQuoteFromPlain(text: string, previousTexts?: string[]): string {
    if (!text) return '';

    // 1. Content-based detection
    if (previousTexts?.length) {
        const fingerprints = buildFingerprints(previousTexts);
        const lines = text.split('\n');

        for (const fp of fingerprints) {
            const normFp = normalizeText(fp);
            if (normFp.length < 15) continue;

            // Start from line 1 — never cut before the first line of new content
            for (let i = 1; i < lines.length; i++) {
                const normLine = normalizeText(lines[i]);
                if (normLine.includes(normFp)) {
                    const visible = lines.slice(0, i).join('\n').trim();
                    if (visible.length > 0) return visible;
                }
            }
        }
    }

    // 2. Format-based fallback
    const lines = text.split('\n');
    let spliceAt = lines.length;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        for (const re of PLAIN_SPLICE_MARKERS) {
            if (re.test(line)) {
                spliceAt = Math.min(spliceAt, i);
                break;
            }
        }
        if (i > 0 && lines[i - 1].trim() === '' &&
            /^(From|Sent|To|Cc|Subject|Date):/i.test(line.trim())) {
            spliceAt = Math.min(spliceAt, i);
        }
    }

    if (spliceAt === 0) return text;

    const visible = lines.slice(0, spliceAt).join('\n').trim();

    const cleaned = visible.split('\n')
        .filter(l => !/^>\s/.test(l) || l.trim().startsWith('>'))
        .join('\n')
        .trim();

    return cleaned || text;
}
