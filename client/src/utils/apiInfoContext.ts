export interface ApiInfoAccount {
    id: number;
    email: string;
    externalCode: string;
}

export interface ApiInfoContext {
    businessCode: string;
    businessName: string;
    description: string;
}

export function suggestExternalCodeFromEmail(email: string): string {
    const domain = String(email || '').split('@')[1] || '';
    const mainPart = domain.split('.')[0] || '';
    const normalized = mainPart
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 32);

    return normalized || 'ACCOUNT';
}

export function buildApiInfoContext(account: ApiInfoAccount | null): ApiInfoContext | null {
    if (!account) return null;

    return {
        businessCode: account.externalCode,
        businessName: account.externalCode,
        description: `查询指定邮箱是否向 ${account.email} 对应账户发送过邮件。`,
    };
}
