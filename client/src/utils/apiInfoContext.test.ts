import { describe, expect, it } from 'vitest';

import { buildApiInfoContext, suggestExternalCodeFromEmail } from './apiInfoContext';

describe('suggestExternalCodeFromEmail', () => {
    it('builds a stable external code from email domain', () => {
        expect(suggestExternalCodeFromEmail('support@beta.example.com')).toBe('BETA');
    });

    it('falls back to ACCOUNT when email is invalid', () => {
        expect(suggestExternalCodeFromEmail('invalid')).toBe('ACCOUNT');
    });
});

describe('buildApiInfoContext', () => {
    it('returns null when account is missing', () => {
        expect(buildApiInfoContext(null)).toBeNull();
    });

    it('builds legacy account context', () => {
        expect(buildApiInfoContext({
            id: 1,
            email: 'contact@alpha.example.com',
            externalCode: 'ALPHA',
        })).toEqual({
            businessCode: 'ALPHA',
            businessName: 'ALPHA',
            description: '查询指定邮箱是否向 contact@alpha.example.com 对应账户发送过邮件。',
        });
    });

    it('builds dynamic account context', () => {
        expect(buildApiInfoContext({
            id: 7,
            email: 'ops@newline.com',
            externalCode: 'NEW_LINE',
        })).toEqual({
            businessCode: 'NEW_LINE',
            businessName: 'NEW_LINE',
            description: '查询指定邮箱是否向 ops@newline.com 对应账户发送过邮件。',
        });
    });
});
