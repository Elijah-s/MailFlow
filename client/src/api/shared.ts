import { AUTHORIZATION_KEYSET_VERSION, AUTHORIZATION_KEYSET_VERSION_HEADER } from '../auth/authorizationCore';

export const API_BASE_URL = '/api';

export function buildQuery(params: object): string {
    const searchParams = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (
            value !== undefined
            && value !== null
            && value !== ''
            && ['string', 'number', 'boolean'].includes(typeof value)
        ) {
            searchParams.set(key, String(value));
        }
    }
    const query = searchParams.toString();
    return query ? `?${query}` : '';
}

function sanitizeDownloadFilename(value: string, fallback: string): string {
    const sanitized = [...value].map(character => {
        const codePoint = character.charCodeAt(0);
        return codePoint <= 31 || codePoint === 127 || character === '/' || character === '\\'
            ? '_'
            : character;
    }).join('').trim();
    return sanitized || fallback;
}

export function parseDownloadFilename(contentDisposition: string | null, fallback: string): string {
    if (!contentDisposition) return fallback;
    const utf8Match = contentDisposition.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
    if (utf8Match) {
        try {
            return sanitizeDownloadFilename(decodeURIComponent(utf8Match[1].replace(/^"|"$/g, '').trim()), fallback);
        } catch {
            return fallback;
        }
    }
    const quotedMatch = contentDisposition.match(/filename\s*=\s*"([^"]+)"/i);
    if (quotedMatch) return sanitizeDownloadFilename(quotedMatch[1], fallback);
    const plainMatch = contentDisposition.match(/filename\s*=\s*([^;]+)/i);
    return plainMatch ? sanitizeDownloadFilename(plainMatch[1], fallback) : fallback;
}

export function getAuthHeaders() {
    const token = localStorage.getItem('token');
    return {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
        [AUTHORIZATION_KEYSET_VERSION_HEADER]: AUTHORIZATION_KEYSET_VERSION,
    };
}
