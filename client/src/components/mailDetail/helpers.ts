import type { CurrentUser, PermissionKey } from '../../auth/authorization';

export function isAbortError(error: unknown): boolean {
    return error instanceof Error && error.name === 'AbortError';
}

export function hasUserPermission(user: CurrentUser | null, key: PermissionKey) {
    return Boolean(user?.authorization.effectivePermissionKeys.includes(key));
}

export function hasNavigableImageAnchor(image: HTMLImageElement): boolean {
    const anchor = image.closest('a[href]');
    if (!anchor) return false;

    const href = anchor.getAttribute('href')?.trim();
    if (!href || href.startsWith('#')) return false;
    if (/^(javascript|data|vbscript):/i.test(href)) return false;

    try {
        new URL(href, window.location.origin);
        return true;
    } catch {
        return false;
    }
}
