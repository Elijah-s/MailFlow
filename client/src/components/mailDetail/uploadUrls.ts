import { getUploadFilename, rewriteUploadUrl } from '../../utils/uploadUrl';

export function rewriteUploadUrlsInHtml(html: string, accessTokens: Record<string, string>): string {
    if (!html) return html;

    try {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        doc.querySelectorAll('[src], [href]').forEach(element => {
            const attribute = element.hasAttribute('src') ? 'src' : 'href';
            const rawUrl = element.getAttribute(attribute);
            if (!rawUrl) return;
            element.setAttribute(attribute, rewriteUploadUrl(rawUrl, accessTokens, attribute === 'src'));
        });
        return doc.body.innerHTML;
    } catch {
        return html;
    }
}

export function collectUploadFilenamesFromHtml(html: string): string[] {
    if (!html || typeof DOMParser === 'undefined') return [];

    try {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        return [...doc.querySelectorAll('[src], [href]')]
            .map(element => getUploadFilename(element.getAttribute(element.hasAttribute('src') ? 'src' : 'href') || ''))
            .filter((filename): filename is string => Boolean(filename));
    } catch {
        return [];
    }
}
