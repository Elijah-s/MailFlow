// Remote images in email HTML are loaded through the server (see server/services/remoteImageProxy.js),
// so the sender's server never sees the agent's open time or office IP. The page CSP blocks any
// remote image this rewrite misses, so a miss shows a blank image instead of leaking.
const REMOTE_URL = /^https?:\/\//i;

export function hasRemoteImages(html: string | null | undefined): boolean {
    if (!html || typeof DOMParser === 'undefined') return false;
    try {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        return [...doc.querySelectorAll('img[src]')].some(img => REMOTE_URL.test(img.getAttribute('src') || ''));
    } catch {
        return false;
    }
}

function remoteImageProxyUrl(emailId: number, url: string, token: string): string {
    return `/api/emails/${emailId}/remote-image?u=${encodeURIComponent(url)}&access_token=${encodeURIComponent(token)}`;
}

/** Point remote <img> sources at the proxy; without a token yet, hold them back instead of loading directly. */
export function proxyRemoteImages(html: string, emailId: number, token: string | null): string {
    if (!html || typeof DOMParser === 'undefined') return html;
    try {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        doc.querySelectorAll('[srcset]').forEach(element => element.removeAttribute('srcset'));
        doc.querySelectorAll('source').forEach(element => element.remove());
        doc.querySelectorAll('img[src]').forEach(img => {
            const src = img.getAttribute('src') || '';
            if (!REMOTE_URL.test(src)) return;
            if (token) {
                img.setAttribute('src', remoteImageProxyUrl(emailId, src, token));
            } else {
                img.removeAttribute('src');
                img.setAttribute('data-remote-pending', '');
            }
        });
        return doc.body.innerHTML;
    } catch {
        return html;
    }
}
