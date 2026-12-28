'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fixtures, NOW } = require('./helpers/replySuggestions');
const { customerKey, bodyHash, bodyText, sameThread, pendingValues, pendingNotBefore, loadCustomerContext,
    prepareRepeatedContact, applyEscalation } = require('../services/replySuggestions/repeatedContact');
const { createEnqueue } = require('../services/replySuggestions/enqueue');

async function add(models, values = {}) {
    const email = await models.Email.create(values);
    const row = await models.ReplySuggestion.create(pendingValues(email, new Date(NOW.getTime() - 100000)));
    return { email, row };
}

test('sender/body normalization strips HTML and quoted text; thread matching stays customer/account scoped', () => {
    assert.equal(customerKey('Customer <USER@Example.test>'), 'user@example.test');
    assert.equal(bodyHash({ body: 'Please  help\nOn Tuesday wrote:\nold question' }), bodyHash({ htmlBody: '<p>Please help</p><blockquote>old</blockquote>' }));
    assert.equal(bodyText({ body: 'Thanks\n> prior response' }), 'Thanks');
    const seed = { id: 1, accountId: 7, from: 'a@test', subject: 'Re: Fwd: Help', messageId: '<a>' };
    assert.ok(sameThread(seed, { ...seed, id: 2, subject: 'help' }));
    assert.ok(sameThread(seed, { ...seed, id: 2, subject: 'other', rfcReferences: '<a>' }));
    assert.equal(sameThread(seed, { ...seed, accountId: 8 }), false);
    assert.equal(sameThread(seed, { ...seed, from: 'b@test' }), false);
});

test('three distinct unreplied emails consolidate on newest, keeping all ordered context and acyclic links', async () => {
    const models = fixtures();
    const first = await add(models, { id: 11, body: 'Question A', receivedAt: new Date(NOW - 180000) });
    const second = await add(models, { id: 12, body: 'Question B', receivedAt: new Date(NOW - 160000) });
    const latest = await add(models, { id: 13, body: 'Question C', receivedAt: new Date(NOW - 140000) });
    assert.equal((await prepareRepeatedContact({ models, ...first, now: NOW, transaction: {} })).done, true);
    const context = await prepareRepeatedContact({ models, ...latest, now: NOW, transaction: {} });
    assert.deepEqual(context.relatedEmails.map(email => email.id), [11, 12, 13]);
    assert.equal(first.row.status, 'merged');
    assert.equal(second.row.status, 'merged');
    assert.equal(first.row.mergedIntoId, latest.row.id);
    assert.equal(latest.row.mergedIntoId, undefined);
});

test('two pending duplicates retain the older canonical; later passes do not resurrect duplicate or form a merge cycle', async () => {
    const models = fixtures();
    const first = await add(models, { id: 11 });
    const duplicate = await add(models, { id: 12, receivedAt: new Date(NOW - 150000) });
    const original = await prepareRepeatedContact({ models, ...first, now: NOW, transaction: {} });
    assert.equal(original.done, false);
    assert.equal(duplicate.row.status, 'skipped');
    assert.equal(duplicate.row.skipReason, 'duplicate');
    assert.equal(duplicate.row.mergedIntoId, first.row.id);
    assert.deepEqual(first.row.relatedEmailIds, [11]);
    await prepareRepeatedContact({ models, ...first, now: NOW, transaction: {} });
    assert.equal(models.ReplySuggestion.rows.length, 2);
    const later = await add(models, { id: 13, body: 'Another question', receivedAt: new Date(NOW - 120000) });
    await prepareRepeatedContact({ models, ...later, now: NOW, transaction: {} });
    assert.equal(first.row.mergedIntoId, later.row.id);
    assert.equal(duplicate.row.mergedIntoId, first.row.id);
    assert.equal(later.row.mergedIntoId, undefined);
});

test('same body after 24h is a distinct followup; handled and old emails are excluded from seven-day batch', async () => {
    const models = fixtures();
    await add(models, { id: 10, receivedAt: new Date(NOW - 8 * 86400000) });
    await add(models, { id: 11, body: 'handled', handlingStatus: 'on_hold' });
    await add(models, { id: 12, receivedAt: new Date(NOW - 2 * 86400000) });
    const latest = await add(models, { id: 13 });
    const context = await prepareRepeatedContact({ models, ...latest, now: NOW, transaction: {} });
    assert.deepEqual(context.relatedEmails.map(email => email.id), [12, 13]);
    assert.equal(context.contactCount, 4);
});

test('prior replies use exact normalized recipients, mailbox and 30-day limit; latest explicit provenance alone marks auto reply', async () => {
    const models = fixtures();
    const current = await add(models);
    for (let index = 1; index <= 4; index++) await models.Email.create({ id: 20 + index, direction: 'outgoing',
        to: 'Customer <CUSTOMER@example.test>', receivedAt: new Date(NOW - index * 86400000), replySource: index === 1 ? 'ai_auto_send' : undefined });
    await models.Email.create({ direction: 'outgoing', to: 'notcustomer@example.test', receivedAt: new Date(NOW - 1000) });
    await models.Email.create({ direction: 'outgoing', accountId: 8, to: 'customer@example.test', receivedAt: new Date(NOW - 1000) });
    await models.Email.create({ direction: 'outgoing', to: 'customer@example.test', receivedAt: new Date(NOW - 31 * 86400000) });
    const context = await loadCustomerContext(models, current.row, NOW, {});
    assert.deepEqual(context.priorReplies.map(email => email.id), [21, 22, 23]);
    assert.equal(context.previousAutoReply, true);
    models.Email.rows.find(row => row.id === 21).replySource = null;
    assert.equal((await loadCustomerContext(models, current.row, NOW, {})).previousAutoReply, false);
});

test('same-category contact two is medium and contact three high; different category does not escalate', () => {
    const result = { riskLevel: 'low', predictedCategory: 'account' };
    const context = { contactCount: 2, previousAutoReply: false, contactWindowStart: new Date(NOW - 14 * 86400000),
        suggestions: [{ status: 'merged', predictedCategory: 'account', createdAt: NOW }] };
    assert.equal(applyEscalation(result, context).riskLevel, 'medium');
    assert.equal(applyEscalation(result, { ...context, contactCount: 3 }).riskLevel, 'high');
    assert.equal(applyEscalation({ ...result, predictedCategory: 'billing' }, context).riskLevel, 'low');
    assert.equal(applyEscalation(result, { ...context, suggestions: [], previousAutoReply: true }).riskLevel, 'medium');
});

test('a follow-up mail while pending pushes the surviving row to arrival plus ten minutes', async () => {
    const models = fixtures();
    const first = await add(models, { id: 11, body: 'Question A', receivedAt: new Date(NOW - 180000) });
    const followUp = await add(models, { id: 12, body: 'Question B', receivedAt: new Date(NOW - 60000) });
    followUp.row.notBefore = new Date(NOW + 60000);
    const context = await prepareRepeatedContact({ models, ...followUp, now: NOW, transaction: {} });
    assert.equal(first.row.status, 'merged');
    assert.equal(followUp.row.notBefore.getTime(), NOW.getTime() - 60000 + 10 * 60 * 1000);
    assert.equal(context.done, true, 'the worker must wait for the extended settle window');
});

test('a follow-up never moves a pending deadline earlier', async () => {
    const models = fixtures();
    await add(models, { id: 11, body: 'Question A', receivedAt: new Date(NOW - 180000) });
    const followUp = await add(models, { id: 12, body: 'Question B', receivedAt: new Date(NOW - 60000) });
    const later = new Date(NOW.getTime() + 20 * 60 * 1000);
    followUp.row.notBefore = later;
    await prepareRepeatedContact({ models, ...followUp, now: NOW, transaction: {} });
    assert.equal(followUp.row.notBefore.getTime(), later.getTime());
});

test('ready and running rows keep their notBefore when a follow-up is merged in', async () => {
    for (const status of ['ready', 'running']) {
        const models = fixtures();
        await add(models, { id: 11, body: 'Question A', receivedAt: new Date(NOW - 180000) });
        const latest = await add(models, { id: 12, body: 'Question B', receivedAt: new Date(NOW - 60000) });
        const notBefore = new Date(NOW.getTime() + 60 * 1000);
        Object.assign(latest.row, { status, notBefore });
        await prepareRepeatedContact({ models, ...latest, now: NOW, transaction: {} });
        assert.equal(latest.row.notBefore.getTime(), notBefore.getTime(), status);
        assert.equal(latest.row.status, status);
    }
});

test('a future mail timestamp still counts as arriving now for the settle deadline', () => {
    const email = { receivedAt: new Date(NOW.getTime() + 24 * 60 * 60 * 1000) };
    assert.equal(pendingNotBefore(email, NOW).getTime(), NOW.getTime() + 10 * 60 * 1000);
});

test('enqueue waits ten minutes from the mail arrival, is idempotent, leaves cross-email duplicate decisions to worker and regenerates atomically', async () => {
    const models = fixtures();
    const first = await models.Email.create({ id: 11 });
    const second = await models.Email.create({ id: 12, body: 'New question' });
    const enqueue = createEnqueue({ models, enabled: () => true, now: () => NOW });
    const row = await enqueue(first);
    assert.equal(row.notBefore.getTime() - new Date(first.receivedAt).getTime(), 10 * 60 * 1000);
    assert.equal(await enqueue(first), row);
    await enqueue(second);
    assert.equal(row.status, 'pending');
    const regenerated = await enqueue(first, { regenerate: true });
    assert.notEqual(regenerated.id, row.id);
    assert.equal(row.status, 'superseded');
    assert.equal(models.ReplySuggestion.rows.filter(item => item.emailId === 11 && item.status === 'pending').length, 1);
    models.ReplySuggestionSettings.rows[0].suggestionsEnabled = false;
    assert.equal(await enqueue(second, { regenerate: true }), null);
});

test('answered same-thread history still escalates after preparation supersedes its ready suggestion', async () => {
    const models = fixtures();
    const previous = await add(models, { id: 11, isReplied: true, receivedAt: new Date(NOW - 86400000) });
    Object.assign(previous.row, { status: 'ready', predictedCategory: 'account' });
    const latest = await add(models, { id: 12, body: 'The problem persists', receivedAt: new Date(NOW - 120000) });
    const context = await prepareRepeatedContact({ models, ...latest, now: NOW, transaction: {} });
    assert.equal(previous.row.status, 'superseded');
    assert.equal(applyEscalation({ riskLevel: 'low', predictedCategory: 'account' }, context).riskLevel, 'medium');
});

test('same-thread replacement has no 14-day limit while count and recurrence do', async () => {
    const models = fixtures();
    const oldDate = new Date(NOW - 20 * 86400000);
    const previous = await add(models, { id: 11, isReplied: true, receivedAt: oldDate });
    Object.assign(previous.row, { status: 'ready', predictedCategory: 'account', createdAt: oldDate });
    const latest = await add(models, { id: 12, body: 'A new question', receivedAt: new Date(NOW - 120000) });
    const context = await prepareRepeatedContact({ models, ...latest, now: NOW, transaction: {} });
    assert.equal(previous.row.status, 'superseded');
    assert.equal(context.contactCount, 1);
    assert.deepEqual(context.relatedEmails.map(email => email.id), [12]);
    assert.equal(applyEscalation({ riskLevel: 'low', predictedCategory: 'account' }, context).riskLevel, 'low');
});

test('newer duplicate saved before its async enqueue cannot become a merge target and create a cycle', async () => {
    const models = fixtures();
    const original = await add(models, { id: 11 });
    const duplicate = await models.Email.create({ id: 12, receivedAt: new Date(NOW - 150000) });
    const context = await prepareRepeatedContact({ models, ...original, now: NOW, transaction: {} });
    assert.equal(context.done, false);
    assert.deepEqual(context.relatedEmails.map(email => email.id), [11]);
    const skipped = models.ReplySuggestion.rows.find(row => row.emailId === duplicate.id);
    assert.equal(skipped.status, 'skipped');
    assert.equal(skipped.mergedIntoId, original.row.id);
    assert.equal(original.row.mergedIntoId, undefined);
});

test('different-subject unreplied emails from the same customer stay separate and are never merged', async () => {
    const models = fixtures();
    const download = await add(models, { id: 31, subject: 'Download report', body: 'How to download PDF?', receivedAt: new Date(NOW - 180000) });
    const refund = await add(models, { id: 32, subject: 'Refund request', body: 'Please refund my order', receivedAt: new Date(NOW - 120000) });
    const ctx1 = await prepareRepeatedContact({ models, ...download, now: NOW, transaction: {} });
    const ctx2 = await prepareRepeatedContact({ models, ...refund, now: NOW, transaction: {} });
    assert.equal(ctx1.done, false);
    assert.equal(ctx2.done, false);
    assert.deepEqual(ctx1.relatedEmails.map(e => e.id), [31]);
    assert.deepEqual(ctx2.relatedEmails.map(e => e.id), [32]);
    assert.equal(download.row.status, 'pending');
    assert.equal(refund.row.status, 'pending');
});

test('subject-only emails have distinct hashes and manual trigger runs opened email without spawning delayed rows', async () => {
    const { hasReadableContent } = require('../services/replySuggestions/repeatedContact');
    assert.equal(hasReadableContent({ subject: 'Commercial license?', body: '' }), true);
    assert.equal(hasReadableContent({ subject: '  ', body: '' }), false);
    assert.notEqual(bodyHash({ subject: 'Commercial license?', body: '' }), bodyHash({ subject: 'Cancel plan', body: '' }));

    const models = fixtures();
    const older = await models.Email.create({ id: 41, subject: 'Help', body: 'Question 1', receivedAt: new Date(NOW - 180000) });
    await models.Email.create({ id: 42, subject: 'Help', body: 'Question 2', receivedAt: new Date(NOW - 60000) });
    const manualRow = await models.ReplySuggestion.create(pendingValues(older, NOW, { immediate: true }));
    const ctx = await prepareRepeatedContact({ models, email: older, row: manualRow, now: NOW, transaction: {} });
    assert.equal(ctx.done, false);
    assert.deepEqual(ctx.relatedEmails.map(e => e.id), [41]);
    assert.equal(models.ReplySuggestion.rows.length, 1);
});

test('prepareRepeatedContact prioritizes replyTo over subject-only outgoing replies and excludes replies sent after target email', async () => {
    const models = fixtures();
    const firstInbound = await models.Email.create({ id: 50, subject: 'Re: Retention offer', body: 'Initial', isReplied: true, receivedAt: new Date(NOW - 500000) });
    const target = await add(models, { id: 51, subject: 'Re: Retention offer', body: 'How many credits?', receivedAt: new Date(NOW - 60000) });
    await models.Email.create({ id: 60, direction: 'outgoing', to: 'customer@example.test', subject: 'Re: Retention offer', body: 'Future reply', receivedAt: new Date(NOW - 10000) });
    await models.Email.create({ id: 66, direction: 'outgoing', to: 'customer@example.test', subject: 'Re: Retention offer', body: 'Same-ms reply', receivedAt: new Date(NOW - 60000) });
    await models.Email.create({ id: 67, direction: 'outgoing', to: 'customer@example.test', subject: 'Re: Retention offer', body: 'Invalid-time reply', receivedAt: 'invalid-date' });
    await models.Email.create({ id: 61, direction: 'outgoing', to: 'customer@example.test', subject: 'Re: Retention offer', body: 'Subject match 1', receivedAt: new Date(NOW - 70000) });
    await models.Email.create({ id: 62, direction: 'outgoing', to: 'customer@example.test', subject: 'Re: Retention offer', body: 'Subject match 2', receivedAt: new Date(NOW - 80000) });
    await models.Email.create({ id: 63, direction: 'outgoing', to: 'customer@example.test', subject: 'Re: Retention offer', body: 'Subject match 3', receivedAt: new Date(NOW - 90000) });
    await models.Email.create({ id: 64, direction: 'outgoing', to: 'customer@example.test', replyTo: firstInbound.id, subject: 'Re: Offer', body: 'Direct replyTo match', receivedAt: new Date(NOW - 120000) });
    const ctx = await prepareRepeatedContact({ models, ...target, now: NOW, transaction: {} });
    assert.ok(!ctx.priorReplies.some(r => [60, 66, 67].includes(r.id)));
    assert.equal(ctx.priorReplies[0].id, 61);

    // Direct replyTo to target batch itself beats newer subject-only outgoing replies.
    const linked = await models.Email.create({ id: 65, direction: 'outgoing', to: 'customer@example.test', replyTo: target.email.id, subject: 'Different subject', body: 'Exact replyTo', receivedAt: new Date(NOW - 200000) });
    const ctx2 = await prepareRepeatedContact({ models, ...target, now: NOW, transaction: {} });
    assert.equal(ctx2.priorReplies[0].id, linked.id);
});

test('disjoint RFC threads with identical subjects and blank-subject different bodies do not merge; Re:-only subjects are empty; concurrent manual duplicates survive', async () => {
    const { hasReadableContent } = require('../services/replySuggestions/repeatedContact');
    assert.equal(hasReadableContent({ subject: 'Re: Fwd:   ', body: '' }), false);

    // Disjoint RFC chains with identical subject "Help".
    assert.equal(sameThread(
        { id: 1, accountId: 7, from: 'a@test', subject: 'Help', rfcInReplyTo: '<thread-a>' },
        { id: 2, accountId: 7, from: 'a@test', subject: 'Help', rfcInReplyTo: '<thread-b>' },
    ), false);

    // Blank-subject emails with different bodies do not merge.
    const models = fixtures();
    const b1 = await add(models, { id: 71, subject: '', body: 'Question one', receivedAt: new Date(NOW - 180000) });
    const b2 = await add(models, { id: 72, subject: '', body: 'Question two', receivedAt: new Date(NOW - 120000) });
    const c1 = await prepareRepeatedContact({ models, ...b1, now: NOW, transaction: {} });
    const c2 = await prepareRepeatedContact({ models, ...b2, now: NOW, transaction: {} });
    assert.deepEqual(c1.relatedEmails.map(e => e.id), [71]);
    assert.deepEqual(c2.relatedEmails.map(e => e.id), [72]);

    // Two concurrent manual rows with identical body do not mark each other duplicate.
    const mModels = fixtures();
    const m1 = await mModels.Email.create({ id: 81, subject: 'Help', body: 'Same text', receivedAt: new Date(NOW - 180000) });
    const m2 = await mModels.Email.create({ id: 82, subject: 'Help', body: 'Same text', receivedAt: new Date(NOW - 120000) });
    const mr1 = await mModels.ReplySuggestion.create(pendingValues(m1, NOW, { immediate: true }));
    const mr2 = await mModels.ReplySuggestion.create(pendingValues(m2, NOW, { immediate: true }));
    await prepareRepeatedContact({ models: mModels, email: m1, row: mr1, now: NOW, transaction: {} });
    assert.equal(mr2.status, 'pending');
});
