export function getUploadFilename(rawUrl: string): string | null {
    if (!rawUrl) return null;

    try {
        const parsed = new URL(rawUrl, window.location.origin);
        if (parsed.origin !== window.location.origin) return null;
        const pathname = parsed.pathname.startsWith('/uploads/')
            ? `/api/uploads/${parsed.pathname.slice('/uploads/'.length)}`
            : parsed.pathname;
        if (!pathname.startsWith('/api/uploads/')) return null;
        if (pathname.startsWith('/api/uploads/mail-inline/')) return null;

        const filename = decodeURIComponent(pathname.slice('/api/uploads/'.length));
        return filename && !filename.includes('/') ? filename : null;
    } catch {
        return null;
    }
}

export function rewriteUploadUrl(rawUrl: string, accessTokens: Record<string, string>, inline = false): string {
    const filename = getUploadFilename(rawUrl);
    if (!filename) return rawUrl;

    try {
        const parsed = new URL(rawUrl, window.location.origin);
        if (parsed.pathname.startsWith('/uploads/')) {
            parsed.pathname = `/api/uploads/${parsed.pathname.slice('/uploads/'.length)}`;
        }

        parsed.searchParams.delete('token');
        parsed.searchParams.delete('access_token');
        const accessToken = accessTokens[filename];
        if (accessToken) parsed.searchParams.set('access_token', accessToken);
        if (inline && !parsed.searchParams.has('disposition')) {
            parsed.searchParams.set('disposition', 'inline');
        }
        return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {
        return rawUrl;
    }
}
