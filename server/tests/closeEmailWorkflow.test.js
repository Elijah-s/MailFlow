const test = require('node:test');
const assert = require('node:assert/strict');

const { resolveCloseEmailWorkflow } = require('../utils/closeEmailWorkflow');

test('duplicate close requires a real business category', () => {
    const result = resolveCloseEmailWorkflow({
        reason: 'duplicate',
        category: null,
        handlingStatus: 'replied_closed',
    });

    assert.equal(result.ok, false);
    assert.match(result.error, /真实问题类型/);
});

test('duplicate close rejects hidden duplicate system category', () => {
    const result = resolveCloseEmailWorkflow({
        reason: 'duplicate',
        category: 'duplicate',
        handlingStatus: 'replied_closed',
    });

    assert.equal(result.ok, false);
    assert.match(result.error, /真实问题类型/);
});

test('duplicate close requires replied closed handling status', () => {
    const result = resolveCloseEmailWorkflow({
        reason: 'duplicate',
        category: 'account_refund',
        handlingStatus: 'replied_followup',
    });

    assert.equal(result.ok, false);
    assert.match(result.error, /回复-完结/);
});

test('duplicate close preserves real business category', () => {
    const result = resolveCloseEmailWorkflow({
        reason: 'duplicate',
        category: 'account_refund',
        handlingStatus: 'replied_closed',
    });

    assert.deepEqual(result, {
        ok: true,
        category: 'account_refund',
        handlingStatus: 'replied_closed',
        shouldMoveToSpam: false,
    });
});

test('spam quick close behavior stays automatic', () => {
    const result = resolveCloseEmailWorkflow({
        reason: 'no_reply',
        category: 'spam',
    });

    assert.deepEqual(result, {
        ok: true,
        category: 'spam',
        handlingStatus: 'on_hold',
        shouldMoveToSpam: true,
    });
});
