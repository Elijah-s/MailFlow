import { getUploadFilename } from '../../utils/uploadUrl';

type SafeHrefResult =
    | {
        kind: 'http';
        href: string;
        host: string;
        displayTarget: string;
    }
    | {
        kind: 'mailto';
        href: string;
        host: string;
        displayTarget: string;
    }
    | {
        kind: 'upload';
        canonicalHref: string;
        filename: string;
        displayTarget: string;
    };

function hasAsciiControlChars(value: string): boolean {
    for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code <= 31 || code === 127) return true;
    }
    return false;
}

function compactUrlTarget(parsed: URL): string {
    const host = parsed.hostname.toLowerCase();
    const pathAndQuery = `${parsed.pathname === '/' ? '' : parsed.pathname}${parsed.search}`;
    if (!pathAndQuery) return host;
    const compact = pathAndQuery.length > 36 ? `${pathAndQuery.slice(0, 33)}...` : pathAndQuery;
    return `${host}${compact}`;
}

/**
 * Validate and normalize an href from email HTML or text.
 * - Preserves same-origin managed upload links (`/uploads/...` & `/api/uploads/...`)
 *   validated by `getUploadFilename`, stripping query tokens so scoped access tokens
 *   never appear in tooltips, comparison bars, or forwards.
 * - Allows `http:`, `https:` (rejecting embedded userinfo credentials) and `mailto:`.
 * - Rejects control characters, `javascript:`, `data:`, and malformed URLs.
 */
export function parseSafeHref(raw: string | null | undefined): SafeHrefResult | null {
    const trimmed = String(raw || '').trim();
    if (!trimmed || hasAsciiControlChars(trimmed)) return null;

    // Preserve same-origin managed upload paths without leaking query tokens.
    // External origins that happen to contain `/uploads/` stay regular `http` links.
    const sameOriginFilename = typeof window !== 'undefined'
        ? getUploadFilename(trimmed)
        : (trimmed.startsWith('/uploads/') || trimmed.startsWith('/api/uploads/'))
            ? (() => {
                try {
                    const parsed = new URL(trimmed, 'http://localhost');
                    const pathname = parsed.pathname.startsWith('/uploads/')
                        ? `/api/uploads/${parsed.pathname.slice('/uploads/'.length)}`
                        : parsed.pathname;
                    if (!pathname.startsWith('/api/uploads/')) return null;
                    const name = decodeURIComponent(pathname.slice('/api/uploads/'.length));
                    return name && !name.includes('/') ? name : null;
                } catch {
                    return null;
                }
            })()
            : null;
    if (sameOriginFilename) {
        return {
            kind: 'upload',
            canonicalHref: `/api/uploads/${encodeURIComponent(sameOriginFilename)}`,
            filename: sameOriginFilename,
            displayTarget: sameOriginFilename,
        };
    }
    if (/^\/(?:api\/)?uploads\//i.test(trimmed)) {
        return null;
    }

    if (/^mailto:/i.test(trimmed)) {
        const address = trimmed.slice('mailto:'.length).split('?')[0].trim();
        if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(address)) return null;
        return {
            kind: 'mailto',
            href: `mailto:${address}`,
            host: address.toLowerCase(),
            displayTarget: address,
        };
    }

    if (!/^https?:\/\//i.test(trimmed)) return null;

    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
        if (parsed.username || parsed.password) return null;
        if (!parsed.hostname) return null;
        return {
            kind: 'http',
            href: parsed.href,
            host: parsed.hostname.toLowerCase(),
            displayTarget: compactUrlTarget(parsed),
        };
    } catch {
        return null;
    }
}

export function normalizeComparableTarget(raw: string | null | undefined): string | null {
    const safe = parseSafeHref(raw);
    if (!safe) return null;
    if (safe.kind === 'upload') return safe.canonicalHref;
    return safe.href;
}

/**
 * If visible link text looks like a URL or domain, return its apparent hostname
 * (lowercased) so the UI can flag domain mismatches against the true `href`.
 */
function extractApparentHostFromLabel(label: string): string | null {
    const trimmed = String(label || '').trim();
    if (!trimmed) return null;

    const urlMatch = trimmed.match(/^(?:https?:\/\/|www\.)[^\s<>]+$/i);
    if (urlMatch) {
        const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
        try {
            const parsed = new URL(candidate);
            return parsed.hostname.toLowerCase();
        } catch {
            return null;
        }
    }

    const domainMatch = trimmed.match(/^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)(?:\/[^\s<>]*)?$/i);
    if (domainMatch) {
        return domainMatch[1].toLowerCase();
    }

    return null;
}

export function isHostMismatchLabel(label: string, realHost: string): boolean {
    const apparent = extractApparentHostFromLabel(label);
    if (!apparent || !realHost) return false;
    const normApparent = apparent.replace(/^www\./, '');
    const normReal = realHost.toLowerCase().replace(/^www\./, '');
    return normApparent !== normReal;
}
