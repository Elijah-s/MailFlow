import type { Email } from '../api/client';
import { escapeHtml, sanitizeMailHtml } from './sanitizeHtml';
import { proxyRemoteImages } from './remoteImages';
import { rewriteMailInlineImagesInHtml } from './inlineImageUrl';
import { getUploadFilename } from './uploadUrl';

/** Generate escaped and sanitized HTML content for previewing or forwarding an email. */
export function generateForwardedContent(
    email: Email,
    remoteImageToken: string | null = null,
    inlineImageToken: string | null = null,
): string {
    const safeFromName = escapeHtml(email.fromName || '');
    const safeFrom = escapeHtml(email.from || '');
    const safeReceivedAt = escapeHtml(new Date(email.receivedAt).toLocaleString('zh-CN'));
    const safeSubject = escapeHtml(email.subject || '');

    const forwardedHeader = `
        <p>---------- 转发邮件 ----------</p>
        <p><strong>发件人:</strong> ${safeFromName} &lt;${safeFrom}&gt;</p>
        <p><strong>时间:</strong> ${safeReceivedAt}</p>
        <p><strong>主题:</strong> ${safeSubject}</p>
        <p><br></p>
    `;

    let emailBody: string;
    if (email.htmlBody) {
        const sanitized = sanitizeMailHtml(email.htmlBody);
        const withInline = rewriteMailInlineImagesInHtml(sanitized, inlineImageToken);
        emailBody = proxyRemoteImages(withInline, email.id, remoteImageToken);
    } else {
        emailBody = `<pre style="white-space: pre-wrap; font-family: inherit;">${escapeHtml(email.body || '无内容')}</pre>`;
    }

    return forwardedHeader + emailBody;
}

function stripScopedUploadToken(rawUrl: string): string {
    if (!rawUrl || !rawUrl.includes('?')) return rawUrl;
    const isSameOriginUpload = Boolean(getUploadFilename(rawUrl));
    const isRelativeUpload = /^\/(?:api\/)?uploads\//i.test(rawUrl);
    if (!isSameOriginUpload && !isRelativeUpload) {
        return rawUrl;
    }
    try {
        const parsed = new URL(rawUrl, window.location.origin);
        parsed.searchParams.delete('access_token');
        parsed.searchParams.delete('token');
        parsed.searchParams.delete('disposition');
        const nextQuery = parsed.searchParams.toString();
        const isRelative = rawUrl.startsWith('/');
        const base = isRelative ? parsed.pathname : `${parsed.origin}${parsed.pathname}`;
        return `${base}${nextQuery ? `?${nextQuery}` : ''}${parsed.hash}`;
    } catch {
        return isRelativeUpload ? rawUrl.split('?')[0] : rawUrl;
    }
}

/**
 * Unwrap `/api/emails/:id/remote-image?u=<orig>&access_token=<jwt>` URLs and
 * strip scoped access tokens from `/api/uploads/` and `/uploads/` before
 * sending outbound forwarded HTML so internal tokens never leak externally.
 */
export function unwrapProxiedRemoteImages(html: string): string {
    if (!html || (!html.includes('/remote-image') && !html.includes('/uploads/') && !html.includes('data-inline-pending'))) return html;

    const doc = new DOMParser().parseFromString(html, 'text/html');
    for (const img of Array.from(doc.querySelectorAll('img'))) {
        img.removeAttribute('data-inline-pending');
        const src = img.getAttribute('src') || '';
        if (!src) continue;
        if (/^\/api\/emails\/\d+\/remote-image\?/i.test(src)) {
            try {
                const parsed = new URL(src, 'http://localhost');
                const original = parsed.searchParams.get('u');
                if (original && /^https?:\/\//i.test(original)) {
                    img.setAttribute('src', original);
                } else {
                    img.removeAttribute('src');
                }
            } catch {
                img.removeAttribute('src');
            }
            continue;
        }
        const cleaned = stripScopedUploadToken(src);
        if (cleaned !== src) {
            img.setAttribute('src', cleaned);
        }
    }
    for (const anchor of Array.from(doc.querySelectorAll('a[href]'))) {
        const href = anchor.getAttribute('href') || '';
        const cleaned = stripScopedUploadToken(href);
        if (cleaned !== href) {
            anchor.setAttribute('href', cleaned);
        }
    }
    return doc.body.innerHTML;
}
