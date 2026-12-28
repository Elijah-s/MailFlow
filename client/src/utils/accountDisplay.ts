const ACCOUNT_LABELS: Record<string, string> = {};

interface AccountDisplayLike {
    email?: string | null;
    externalCode?: string | null;
}

function normalizeAccountCode(value?: string | null) {
    return String(value || '').trim().replace(/[^a-z0-9]/gi, '').toUpperCase();
}

export function getExternalCodeDisplayLabel(externalCode?: string | null) {
    const normalized = normalizeAccountCode(externalCode);
    if (!normalized) return '未知';
    return ACCOUNT_LABELS[normalized] || normalized.slice(0, 6);
}

export function getAccountTabLabel(account: AccountDisplayLike) {
    const externalCode = normalizeAccountCode(account.externalCode);
    if (externalCode) return ACCOUNT_LABELS[externalCode] || externalCode.slice(0, 6);

    const domainPart = String(account.email || '').split('@')[1]?.split('.')[0] || '';
    const domainCode = normalizeAccountCode(domainPart);
    return ACCOUNT_LABELS[domainCode] || domainCode.slice(0, 6) || 'MAIL';
}
