import { describe, expect, it } from 'vitest';

import { buildApiInfoContext, suggestExternalCodeFromEmail } from './apiInfoContext';

describe('suggestExternalCodeFromEmail', () => {
    it('builds a stable external code from email domain', () => {
        expect(suggestExternalCodeFromEmail('support@example-product.test')).toBe('EXAMPLE_PRODUCT');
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
            email: 'contact@example.com',
            externalCode: 'ACCOUNT_A',
        })).toEqual({
            businessCode: 'ACCOUNT_A',
            businessName: 'ACCOUNT_A',
            description: '查询指定邮箱是否向 contact@example.com 对应账户发送过邮件。',
        });
    });

    it('builds dynamic account context', () => {
        expect(buildApiInfoContext({
            id: 7,
            email: 'ops@example-line.test',
            externalCode: 'NEW_LINE',
        })).toEqual({
            businessCode: 'NEW_LINE',
            businessName: 'NEW_LINE',
            description: '查询指定邮箱是否向 ops@example-line.test 对应账户发送过邮件。',
        });
    });
});
