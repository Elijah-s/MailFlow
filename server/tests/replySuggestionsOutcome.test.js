'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createOutcomeService, compareReply } = require('../services/replySuggestions/outcome');

test('outcome similarity boundaries and HTML normalization', () => {
    assert.equal(compareReply('a'.repeat(100), 'a'.repeat(95)).outcome, 'unchanged');
    assert.equal(compareReply('a'.repeat(100), 'a'.repeat(94)).outcome, 'edited');
    assert.equal(compareReply('a'.repeat(100), 'a'.repeat(50)).outcome, 'edited');
    assert.equal(compareReply('a'.repeat(100), 'a'.repeat(49)).outcome, 'rewritten');
    assert.equal(compareReply('Hello world', '<p>Hello   world</p>').outcome, 'unchanged');
});
function setup(row) {
    const writes = [];
    const service = createOutcomeService({ models: { ReplySuggestion: { findByPk: async () => row, findOne: async () => row, update: async (...args) => { writes.push(args); return [1]; } },
        EmailTicket: { findOne: async () => ({ category: '使用' }) } } });
    return { service, writes };
}
const email = { id: 1, accountId: 2 };
const ready = { id: '9', emailId: 1, accountId: 2, status: 'ready', intent: 'needs_reply', customerDraft: 'Hello', insertedBy: 3, insertedAt: new Date() };
test('optional suggestion must belong to this email/account; stale and uninserted suggestions do not block manual send', async () => {
    for (const change of [{ emailId: 2 }, { accountId: 8 }]) {
        await assert.rejects(setup({ ...ready, ...change }).service.validateForReply({ email, id: 9, userId: 3 }));
    }
    assert.equal((await setup(ready).service.validateForReply({ email, id: 9, userId: 3 })).id, '9');
    for (const change of [{ insertedBy: 4 }, { insertedAt: null }, { status: 'merged' }]) {
        assert.equal((await setup({ ...ready, ...change }).service.validateForReply({ email, id: 9, userId: 3 })).id, '9');
    }
});
test('manual send records used/not_used once and copies final category', async () => {
    const f = setup(ready); await f.service.recordReply({ email, suggestion: ready, content: 'Hello', userId: 3 });
    assert.equal(f.writes[0][0].outcome, 'unchanged'); assert.equal(f.writes[0][0].finalCategory, '使用');
    const unused = setup(ready); await unused.service.recordReply({ email, content: 'Hello' }); assert.equal(unused.writes[0][0].outcome, 'not_used');
    const other = setup(ready); await other.service.recordReply({ email, suggestion: ready, content: 'Hello', userId: 4 }); assert.equal(other.writes[0][0].outcome, 'not_used');
    for (const change of [{ status: 'merged' }, { status: 'superseded' }, { status: 'skipped' }, { intent: 'no_reply_needed' }, { outcomeAt: new Date() }]) {
        const f = setup({ ...ready, ...change }); await f.service.recordReply({ email, content: 'Hello' }); assert.equal(f.writes.length, 0);
    }
});
test('v2 rows record used/not_used without comparing Chinese draft with the foreign reply', async () => {
    const v2 = { ...ready, customerDraft: null, caseDetail: { version: 2, caseType: 'knowledge', replyZh: '请打开创作页面。', conditionalReplies: [] } };
    const used = setup(v2); await used.service.recordReply({ email, suggestion: v2, content: 'Please open the create page.', userId: 3 });
    assert.equal(used.writes[0][0].outcome, 'used');
    assert.equal(used.writes[0][0].outcomeSimilarity, null);
    assert.equal(used.writes[0][0].finalCategory, '使用');

    const notInserted = setup(v2); await notInserted.service.recordReply({ email, suggestion: v2, content: 'Please open the create page.' });
    assert.equal(notInserted.writes[0][0].outcome, 'not_used');
    assert.equal(notInserted.writes[0][0].outcomeSimilarity, null);

    const noSuggestion = setup(v2); await noSuggestion.service.recordReply({ email, content: 'Please open the create page.' });
    assert.equal(noSuggestion.writes[0][0].outcome, 'not_used');
});
