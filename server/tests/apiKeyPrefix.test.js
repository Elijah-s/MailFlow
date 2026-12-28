const test = require('node:test');
const assert = require('node:assert/strict');

const { buildApiKeyPrefix } = require('../utils/externalAccounts');

test('legacy accounts keep original API key prefixes', () => {
    assert.equal(buildApiKeyPrefix(1, 'ALPHA'), 'alpha');
    assert.equal(buildApiKeyPrefix(2, 'GAM'), 'gam');
    assert.equal(buildApiKeyPrefix(3, 'GAMMA'), 'gamma');
});

test('dynamic accounts derive API key prefix from externalCode', () => {
    assert.equal(buildApiKeyPrefix(7, 'NEW_LINE'), 'newline');
    assert.equal(buildApiKeyPrefix(8, 'CUSTOM_ACCOUNT_99'), 'customacco');
});
