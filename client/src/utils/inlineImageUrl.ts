const MAIL_INLINE_IMAGE_PATH_RE = /^(?:https?:\/\/[^/?#]+)?\/api\/uploads\/mail-inline\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[?#].*)?$/i;

const INLINE_TOKEN_REFRESH_INTERVAL_MS = 8 * 60 * 1000;

export function extractMailInlineRefId(rawUrl: string | null | undefined): string | null {
    const value = String(rawUrl || '').trim();
    if (!value) return null;
    const match = value.match(MAIL_INLINE_IMAGE_PATH_RE);
    if (!match) return null;
    return match[1].toLowerCase();
}

export function hasMailInlineImages(html: string | null | undefined): boolean {
    if (!html || !html.includes('/api/uploads/mail-inline/')) return false;
    if (typeof DOMParser === 'undefined') {
        return /\/api\/uploads\/mail-inline\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(html);
    }
    try {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        for (const img of Array.from(doc.querySelectorAll('img[src]'))) {
            if (extractMailInlineRefId(img.getAttribute('src'))) {
                return true;
            }
        }
        return false;
    } catch {
        return false;
    }
}

export function rewriteMailInlineImagesInHtml(html: string, token: string | null): string {
    if (!html || !html.includes('/api/uploads/mail-inline/') || typeof DOMParser === 'undefined') {
        return html;
    }

    try {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        let mutated = false;

        for (const img of Array.from(doc.querySelectorAll('img[src]'))) {
            const rawSrc = img.getAttribute('src') || '';
            const refId = extractMailInlineRefId(rawSrc);
            if (!refId) continue;

            mutated = true;
            if (token) {
                img.setAttribute(
                    'src',
                    `/api/uploads/mail-inline/${refId}?access_token=${encodeURIComponent(token)}`,
                );
                img.removeAttribute('data-inline-pending');
            } else {
                // Defer network request until the per-email scoped token resolves
                img.removeAttribute('src');
                img.setAttribute('data-inline-pending', '1');
            }
        }

        return mutated ? doc.body.innerHTML : html;
    } catch {
        return html;
    }
}

interface StartInlineImageTokenRefreshOptions {
    emailId: number;
    requestToken: (emailId: number, signal: AbortSignal) => Promise<string>;
    onToken: (token: string) => void;
    onError: (error: unknown) => void;
    refreshIntervalMs?: number;
}

/**
 * Single coalesced per-email inline-image token fetcher & periodic refresher.
 * Guarantees at most one in-flight request per email and automatic cleanup on unmount.
 */
export function startInlineImageTokenRefresh({
    emailId,
    requestToken,
    onToken,
    onError,
    refreshIntervalMs = INLINE_TOKEN_REFRESH_INTERVAL_MS,
}: StartInlineImageTokenRefreshOptions): () => void {
    let active = true;
    let inFlight: AbortController | null = null;

    const refresh = () => {
        if (!active) return;
        if (inFlight) return;
        const controller = new AbortController();
        inFlight = controller;

        requestToken(emailId, controller.signal)
            .then((token) => {
                if (!active || controller.signal.aborted) return;
                onToken(token);
            })
            .catch((err) => {
                if (!active || controller.signal.aborted) return;
                onError(err);
            })
            .finally(() => {
                if (inFlight === controller) {
                    inFlight = null;
                }
            });
    };

    refresh();
    const timer = window.setInterval(refresh, refreshIntervalMs);

    return () => {
        active = false;
        window.clearInterval(timer);
        if (inFlight) {
            inFlight.abort();
            inFlight = null;
        }
    };
}
