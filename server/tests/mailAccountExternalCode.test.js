const test = require('node:test');
const assert = require('node:assert/strict');

const {
    buildAccountExternalCode,
    deriveExternalCodeFromEmail,
    getLegacyExternalCodeByAccountId,
    isReservedExternalCode,
    isValidExternalCodeFormat,
    normalizeExternalCode,
} = require('../utils/externalAccounts');

test('normalizeExternalCode uppercases and replaces separators', () => {
    assert.equal(normalizeExternalCode(' new-line name '), 'NEW_LINE_NAME');
});

test('deriveExternalCodeFromEmail uses email domain main part', () => {
    assert.equal(deriveExternalCodeFromEmail('support@acme-cloud.example.com'), 'ACME_CLOUD');
});

test('isValidExternalCodeFormat accepts only uppercase letters digits and underscore', () => {
    assert.equal(isValidExternalCodeFormat('NEW_LINE_2'), true);
    assert.equal(isValidExternalCodeFormat('new-line'), false);
});

test('no hardcoded reserved legacy business lines exist by default', () => {
    assert.equal(isReservedExternalCode('SUPPORT'), false);
    assert.equal(isReservedExternalCode('NEW_LINE'), false);
    assert.equal(getLegacyExternalCodeByAccountId(1), null);
});

test('account externalCode uses requested code or derives from email domain', async () => {
    const requested = await buildAccountExternalCode({
        accountId: 2,
        email: 'contact@example.com',
        requestedCode: 'billing-ops',
        findAccountByCode: async () => null,
    });
    assert.equal(requested, 'BILLING_OPS');

    const derived = await buildAccountExternalCode({
        accountId: 9,
        email: 'support@acme.example.com',
        requestedCode: null,
        findAccountByCode: async () => null,
    });
    assert.equal(derived, 'ACME');
});

test('dynamic account externalCode becomes unique when desired code is occupied', async () => {
    const existingCodes = new Map([
        ['NEW_LINE', { id: 11 }],
        ['NEW_LINE_2', { id: 12 }],
    ]);

    const externalCode = await buildAccountExternalCode({
        accountId: 7,
        email: 'support@newline.example.com',
        requestedCode: 'new-line',
        excludeAccountId: 7,
        findAccountByCode: async (candidate) => existingCodes.get(candidate) || null,
    });

    assert.equal(externalCode, 'NEW_LINE_3');
});
