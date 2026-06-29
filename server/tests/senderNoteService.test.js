const test = require('node:test');
const assert = require('node:assert/strict');

const {
    DISABLED_REASONS,
    normalizeCustomerEmail,
    resolveCustomerEmailForEmail,
    getSenderNoteResponse,
    upsertSenderNoteForEmail,
    buildSenderNoteBackfillPlan,
} = require('../services/senderNoteService');

function makeEmailModel({ byId = {}, all = [] } = {}) {
    const calls = { findByPk: [], findAll: [], update: [] };
    return {
        calls,
        async findByPk(id) {
            calls.findByPk.push(id);
            return byId[Number(id)] || null;
        },
        async findAll(options) {
            calls.findAll.push(options);
            return all;
        },
        async update(...args) {
            calls.update.push(args);
        },
    };
}

function makeSenderNoteModel(existing = null) {
    const calls = { findOne: [], create: [] };
    const model = {
        calls,
        async findOne(options) {
            calls.findOne.push(options);
            return existing;
        },
        async create(payload) {
            calls.create.push(payload);
            return { id: 99, ...payload, createdAt: '2026-06-16T00:00:00.000Z', updatedAt: '2026-06-16T00:00:00.000Z' };
        },
    };
    return model;
}

function makeUpsertSenderNoteModel() {
    const calls = { findOne: [], create: [], upsert: [] };
    let row = null;
    return {
        calls,
        async upsert(payload, options) {
            calls.upsert.push({ payload, options });
            row = { id: 88, ...payload, createdAt: '2026-06-16T00:00:00.000Z', updatedAt: '2026-06-16T00:00:00.000Z' };
            return [row, true];
        },
        async findOne(options) {
            calls.findOne.push(options);
            return row;
        },
        async create(payload) {
            calls.create.push(payload);
            return { id: 99, ...payload, createdAt: '2026-06-16T00:00:00.000Z', updatedAt: '2026-06-16T00:00:00.000Z' };
        },
    };
}

test('normalizeCustomerEmail accepts formatted addresses and rejects ambiguous values', () => {
    assert.equal(normalizeCustomerEmail(' User Name <USER+Tag@Example.COM> '), 'user+tag@example.com');
    assert.equal(normalizeCustomerEmail('user@example.com'), 'user@example.com');
    assert.equal(normalizeCustomerEmail('unknown'), null);
    assert.equal(normalizeCustomerEmail('a@example.com, b@example.com'), null);
    assert.equal(normalizeCustomerEmail('not-an-email'), null);
});

test('resolveCustomerEmailForEmail uses incoming from and outgoing replyTo source', async () => {
    const incoming = {
        id: 1,
        accountId: 7,
        direction: 'incoming',
        from: 'Customer <Customer@Example.COM>',
    };
    const outgoing = {
        id: 2,
        accountId: 7,
        direction: 'outgoing',
        from: 'support@example.com',
        replyTo: 1,
    };
    const unresolvedOutgoing = {
        id: 3,
        accountId: 7,
        direction: 'outgoing',
        from: 'support@example.com',
        replyTo: null,
    };
    const EmailModel = makeEmailModel({ byId: { 1: incoming } });

    assert.deepEqual(await resolveCustomerEmailForEmail(incoming, { EmailModel }), {
        customerEmail: 'customer@example.com',
        rawCustomerEmail: 'Customer <Customer@Example.COM>',
        disabledReason: null,
        sourceEmail: incoming,
    });

    const outgoingResolved = await resolveCustomerEmailForEmail(outgoing, { EmailModel });
    assert.equal(outgoingResolved.customerEmail, 'customer@example.com');
    assert.equal(outgoingResolved.rawCustomerEmail, 'Customer <Customer@Example.COM>');

    const disabled = await resolveCustomerEmailForEmail(unresolvedOutgoing, { EmailModel });
    assert.equal(disabled.customerEmail, null);
    assert.equal(disabled.disabledReason, DISABLED_REASONS.UNRESOLVED_CUSTOMER_EMAIL);
});

test('getSenderNoteResponse is read-only and scopes historical notes by account plus normalized customer', async () => {
    const seed = {
        id: 10,
        accountId: 7,
        direction: 'incoming',
        from: 'Customer <USER@Example.COM>',
    };
    const sameOlder = {
        id: 9,
        accountId: 7,
        direction: 'incoming',
        from: 'user@example.com',
        subject: 'Old',
        receivedAt: '2026-06-15T00:00:00.000Z',
        notes: 'old note',
    };
    const sameLatest = {
        id: 11,
        accountId: 7,
        direction: 'incoming',
        from: 'USER@example.com',
        subject: 'Latest',
        receivedAt: '2026-06-16T00:00:00.000Z',
        notes: 'latest note',
    };
    const otherAccount = {
        id: 12,
        accountId: 8,
        direction: 'incoming',
        from: 'user@example.com',
        subject: 'Other account',
        receivedAt: '2026-06-16T01:00:00.000Z',
        notes: 'must not leak',
    };
    const otherSender = {
        id: 13,
        accountId: 7,
        direction: 'incoming',
        from: 'other@example.com',
        subject: 'Other sender',
        receivedAt: '2026-06-16T02:00:00.000Z',
        notes: 'other note',
    };
    const EmailModel = makeEmailModel({
        byId: { 10: seed },
        all: [sameLatest, otherAccount, otherSender, sameOlder],
    });
    const SenderNoteModel = makeSenderNoteModel({
        id: 5,
        accountId: 7,
        normalizedSenderEmail: 'user@example.com',
        note: 'common note',
        source: 'manual',
        sourceEmailId: 10,
        createdAt: '2026-06-16T00:00:00.000Z',
        updatedAt: '2026-06-16T00:30:00.000Z',
        updater: { id: 2, displayName: 'Agent' },
    });

    const response = await getSenderNoteResponse(10, {
        EmailModel,
        SenderNoteModel,
        limit: 1,
    });

    assert.equal(response.customerEmail, 'user@example.com');
    assert.equal(response.senderNote.note, 'common note');
    assert.deepEqual(response.historicalNotes.map(item => item.emailId), [11]);
    assert.equal(response.hasMoreHistoricalNotes, true);
    assert.equal(response.historicalNotes.some(item => item.emailId === 12), false);
    assert.equal(SenderNoteModel.calls.create.length, 0);
    assert.equal(EmailModel.calls.update.length, 0);
});

test('getSenderNoteResponse scans historical notes beyond the first account batch', async () => {
    const seed = {
        id: 10,
        accountId: 7,
        direction: 'incoming',
        from: 'deep@example.com',
    };
    const all = [
        {
            id: 20,
            accountId: 7,
            direction: 'incoming',
            from: 'other-1@example.com',
            subject: 'Other 1',
            receivedAt: '2026-06-16T03:00:00.000Z',
            notes: 'other first page',
        },
        {
            id: 19,
            accountId: 7,
            direction: 'incoming',
            from: 'other-2@example.com',
            subject: 'Other 2',
            receivedAt: '2026-06-16T02:00:00.000Z',
            notes: 'other first page again',
        },
        {
            id: 18,
            accountId: 7,
            direction: 'incoming',
            from: 'Deep <deep@example.com>',
            subject: 'Deep history',
            receivedAt: '2026-06-16T01:00:00.000Z',
            notes: 'deep customer note',
        },
    ];
    const calls = { findByPk: [], findAll: [], update: [] };
    const EmailModel = {
        calls,
        async findByPk(id) {
            calls.findByPk.push(id);
            return Number(id) === 10 ? seed : null;
        },
        async findAll(options) {
            calls.findAll.push(options);
            return all.slice(options.offset || 0, (options.offset || 0) + options.limit);
        },
        async update(...args) {
            calls.update.push(args);
        },
    };

    const response = await getSenderNoteResponse(10, {
        EmailModel,
        SenderNoteModel: makeSenderNoteModel(null),
        limit: 1,
        historicalScanBatchSize: 2,
    });

    assert.deepEqual(response.historicalNotes.map(item => item.emailId), [18]);
    assert.equal(response.historicalNotes[0].note, 'deep customer note');
    assert.equal(calls.findAll.length, 2);
    assert.equal(calls.findAll[0].offset, 0);
    assert.equal(calls.findAll[1].offset, 2);
});

test('upsertSenderNoteForEmail updates SenderNote and leaves Email.notes untouched', async () => {
    const seed = {
        id: 10,
        accountId: 7,
        direction: 'incoming',
        from: 'user@example.com',
        notes: 'legacy per-email note',
    };
    const updates = [];
    const existing = {
        id: 5,
        async update(payload) {
            updates.push(payload);
            Object.assign(this, payload);
        },
    };
    const EmailModel = makeEmailModel({ byId: { 10: seed } });
    const SenderNoteModel = makeSenderNoteModel(existing);

    const saved = await upsertSenderNoteForEmail(10, 'new common note', 2, { EmailModel, SenderNoteModel });

    assert.equal(saved.id, 5);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].note, 'new common note');
    assert.equal(updates[0].normalizedSenderEmail, 'user@example.com');
    assert.equal(updates[0].updatedBy, 2);
    assert.equal(EmailModel.calls.update.length, 0);
    assert.equal(seed.notes, 'legacy per-email note');
});

test('upsertSenderNoteForEmail uses database upsert to avoid first-save unique races', async () => {
    const seed = {
        id: 10,
        accountId: 7,
        direction: 'incoming',
        from: 'user@example.com',
        notes: 'legacy per-email note',
    };
    const EmailModel = makeEmailModel({ byId: { 10: seed } });
    const SenderNoteModel = makeUpsertSenderNoteModel();

    const saved = await upsertSenderNoteForEmail(10, 'new common note', 2, { EmailModel, SenderNoteModel });

    assert.equal(saved.id, 88);
    assert.equal(SenderNoteModel.calls.upsert.length, 1);
    assert.deepEqual(SenderNoteModel.calls.upsert[0].options.conflictFields, ['accountId', 'normalizedSenderEmail']);
    assert.equal(SenderNoteModel.calls.upsert[0].payload.note, 'new common note');
    assert.equal(SenderNoteModel.calls.upsert[0].payload.updatedBy, 2);
    assert.equal(SenderNoteModel.calls.create.length, 0);
    assert.equal(EmailModel.calls.update.length, 0);
    assert.equal(seed.notes, 'legacy per-email note');
});

test('buildSenderNoteBackfillPlan dry-run/apply uses latest grouped note and skips unresolved outgoing rows', async () => {
    const originalIncoming = {
        id: 1,
        accountId: 7,
        direction: 'incoming',
        from: 'Customer@example.com',
        notes: 'incoming note',
        receivedAt: '2026-06-14T00:00:00.000Z',
    };
    const outgoingResolved = {
        id: 2,
        accountId: 7,
        direction: 'outgoing',
        from: 'support@example.com',
        replyTo: 1,
        notes: 'latest operator note',
        receivedAt: '2026-06-16T00:00:00.000Z',
    };
    const outgoingUnresolved = {
        id: 3,
        accountId: 7,
        direction: 'outgoing',
        from: 'support@example.com',
        replyTo: null,
        notes: 'must not group by business mailbox',
        receivedAt: '2026-06-15T00:00:00.000Z',
    };
    const EmailModel = makeEmailModel({
        byId: { 1: originalIncoming },
        all: [outgoingResolved, outgoingUnresolved, originalIncoming],
    });
    const SenderNoteModel = makeSenderNoteModel(null);

    const dryRun = await buildSenderNoteBackfillPlan({ EmailModel, SenderNoteModel });
    assert.equal(dryRun.mode, 'dry-run');
    assert.equal(dryRun.totalGroups, 1);
    assert.equal(dryRun.createCount, 1);
    assert.equal(dryRun.groupsToCreate[0].note, 'latest operator note');
    assert.equal(dryRun.groupsToCreate[0].customerEmail, 'customer@example.com');
    assert.equal(dryRun.unresolvedCount, 1);
    assert.equal(SenderNoteModel.calls.create.length, 0);

    const applied = await buildSenderNoteBackfillPlan({ EmailModel, SenderNoteModel, apply: true });
    assert.equal(applied.mode, 'apply');
    assert.equal(SenderNoteModel.calls.create.length, 1);
    assert.equal(SenderNoteModel.calls.create[0].note, 'latest operator note');
    assert.equal(SenderNoteModel.calls.create[0].source, 'backfill_latest_email_note');
    assert.equal(EmailModel.calls.update.length, 0);
});
