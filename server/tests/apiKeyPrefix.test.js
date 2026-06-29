const test = require('node:test');
const assert = require('node:assert/strict');

const { buildApiKeyPrefix } = require('../utils/externalAccounts');

test('accounts derive API key prefix from externalCode', () => {
    assert.equal(buildApiKeyPrefix(1, 'ACCOUNT_A'), 'accounta');
    assert.equal(buildApiKeyPrefix(2, 'ACCOUNT_B'), 'accountb');
    assert.equal(buildApiKeyPrefix(3, 'ACCOUNT_C'), 'accountc');
});

test('dynamic accounts derive API key prefix from externalCode', () => {
    assert.equal(buildApiKeyPrefix(7, 'NEW_LINE'), 'newline');
    assert.equal(buildApiKeyPrefix(8, 'CUSTOM_ACCOUNT_99'), 'customacco');
});
