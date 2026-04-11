const test = require('node:test');
const assert = require('node:assert/strict');

const {
    _internal: {
        normalizeSender,
        buildCategoryDedupeMap,
        mergeCategoryDedupeStats,
    },
} = require('../routes/analytics');

test('normalizeSender extracts email from display-name format', () => {
    assert.equal(normalizeSender('User Name <USER@example.com>'), 'user@example.com');
});

test('normalizeSender keeps raw email when no angle brackets exist', () => {
    assert.equal(normalizeSender('USER@example.com'), 'user@example.com');
});

test('buildCategoryDedupeMap groups same sender across mixed from formats', () => {
    const result = buildCategoryDedupeMap([
        { category: 'usage_general_help', from: 'user@example.com' },
        { category: 'usage_general_help', from: 'User Name <USER@example.com>' },
        { category: 'usage_general_help', from: 'other@example.com' },
    ]);

    assert.equal(result.usage_general_help.uniqueSenders, 2);
    assert.equal(result.usage_general_help.repeatSenderCount, 1);
    assert.equal(result.usage_general_help.emailsFromRepeatSenders, 2);
    assert.equal(result.usage_general_help.extraRepeatEmails, 1);
});

test('mergeCategoryDedupeStats returns stable zero defaults', () => {
    const merged = mergeCategoryDedupeStats(undefined, undefined);
    assert.equal(merged.currentUniqueSenders, 0);
    assert.equal(merged.currentRepeatSenderCount, 0);
    assert.equal(merged.currentExtraRepeatEmails, 0);
    assert.deepEqual(merged.currentTopRepeatSenders, []);
});
