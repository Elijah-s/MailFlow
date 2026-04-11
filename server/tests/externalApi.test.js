const test = require('node:test');
const assert = require('node:assert/strict');

const {
    _internal: {
        parseAccountId,
    },
} = require('../routes/external');

test('parseAccountId returns null for empty input', () => {
    assert.equal(parseAccountId(undefined), null);
});

test('parseAccountId accepts positive integer values', () => {
    assert.equal(parseAccountId('1'), 1);
    assert.equal(parseAccountId(12), 12);
});

test('parseAccountId rejects invalid values', () => {
    assert.equal(parseAccountId('unknown'), null);
    assert.equal(parseAccountId('0'), null);
    assert.equal(parseAccountId('-1'), null);
});
