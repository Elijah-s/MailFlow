const test = require('node:test');
const assert = require('node:assert/strict');

const {
    buildAccountExternalCode,
    deriveExternalCodeFromEmail,
    isReservedExternalCode,
    isValidExternalCodeFormat,
    normalizeExternalCode,
} = require('../utils/externalAccounts');

test('normalizeExternalCode uppercases and replaces separators', () => {
    assert.equal(normalizeExternalCode(' new-line name '), 'NEW_LINE_NAME');
});

test('deriveExternalCodeFromEmail uses email domain main part', () => {
    assert.equal(deriveExternalCodeFromEmail('support@example-product.test'), 'EXAMPLE_PRODUCT');
});

test('isValidExternalCodeFormat accepts only uppercase letters digits and underscore', () => {
    assert.equal(isValidExternalCodeFormat('NEW_LINE_2'), true);
    assert.equal(isValidExternalCodeFormat('new-line'), false);
});

test('isReservedExternalCode has no public defaults', () => {
    assert.equal(isReservedExternalCode('ACCOUNT_A'), false);
    assert.equal(isReservedExternalCode('NEW_LINE'), false);
});

test('account externalCode uses requested code when available', async () => {
    const externalCode = await buildAccountExternalCode({
        accountId: 2,
        email: 'contact@example.com',
        requestedCode: 'account-b',
        findAccountByCode: async () => null,
    });

    assert.equal(externalCode, 'ACCOUNT_B');
});

test('dynamic account externalCode becomes unique when desired code is occupied', async () => {
    const existingCodes = new Map([
        ['EXAMPLE_LINE', { id: 11 }],
        ['EXAMPLE_LINE_2', { id: 12 }],
    ]);

    const externalCode = await buildAccountExternalCode({
        accountId: 7,
        email: 'support@example-line.test',
        requestedCode: 'example-line',
        excludeAccountId: 7,
        findAccountByCode: async (candidate) => existingCodes.get(candidate) || null,
    });

    assert.equal(externalCode, 'EXAMPLE_LINE_3');
});

test('dynamic account externalCode accepts generic account codes', async () => {
    const externalCode = await buildAccountExternalCode({
        accountId: 8,
        email: 'support@example.com',
        requestedCode: 'ACCOUNT_A',
        findAccountByCode: async () => null,
    });

    assert.equal(externalCode, 'ACCOUNT_A');
});

test('derived externalCode uses normalized email domain', async () => {
    const externalCode = await buildAccountExternalCode({
        accountId: 9,
        email: 'support@example-c.test',
        requestedCode: null,
        findAccountByCode: async () => null,
    });

    assert.equal(externalCode, 'EXAMPLE_C');
});
