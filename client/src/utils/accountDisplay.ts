export interface AccountDisplayLike {
    email?: string | null;
    externalCode?: string | null;
}

export function normalizeAccountCode(value?: string | null) {
    return String(value || '').trim().replace(/[^a-z0-9]/gi, '').toUpperCase();
}

export function getExternalCodeDisplayLabel(externalCode?: string | null) {
    const normalized = normalizeAccountCode(externalCode);
    if (!normalized) return '未知';
    return normalized.slice(0, 6);
}

export function getAccountTabLabel(account: AccountDisplayLike) {
    const externalCode = normalizeAccountCode(account.externalCode);
    if (externalCode) return externalCode.slice(0, 6);

    const domainPart = String(account.email || '').split('@')[1]?.split('.')[0] || '';
    const domainCode = normalizeAccountCode(domainPart);
    return domainCode.slice(0, 6) || 'MAIL';
}
