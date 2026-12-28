const test = require('node:test');
const assert = require('node:assert/strict');

const {
    EmailTicket,
    EmailProcessingEvent,
} = require('../models');
const {
    _internal: { restoreLegitimateEmailToInbox },
} = require('../services/spamFilter');

function mockMethod(t, object, key, replacement) {
    const original = object[key];
    object[key] = replacement;
    t.after(() => {
        object[key] = original;
    });
}

function makeTransaction() {
    return {
        id: 'restore-transaction',
        LOCK: { UPDATE: 'UPDATE', SHARE: 'SHARE' },
    };
}

function makeSpamEmail(overrides = {}) {
    const email = {
        id: 801,
        accountId: 44,
        folder: 'Spam',
        receivedAt: new Date('2026-09-01T00:00:00Z'),
        category: 'spam',
        handlingStatus: 'on_hold',
        isReplied: true,
        status: 'resolved',
        async update(patch, options) {
            email.lastPatch = patch;
            email.lastUpdateOptions = options;
            Object.assign(email, patch);
        },
        ...overrides,
    };
    return email;
}

test('spam restore commits email, ticket, processing event, and notification intent in one parent transaction', async (t) => {
    const transaction = makeTransaction();
    const nestedTransaction = { id: 'notification-savepoint' };
    const email = makeSpamEmail();
    const ticketUpdates = [];
    const ticket = {
        id: 901,
        category: 'spam',
        status: 'closed',
        closedAt: new Date('2026-09-01T00:00:00Z'),
        resolvedAt: null,
        resolutionTime: null,
        notes: null,
        async update(patch, options) {
            ticketUpdates.push({ patch, options });
            Object.assign(ticket, patch);
        },
    };
    const processingWrites = [];
    const categoryWrites = [];
    const notificationCalls = [];

    mockMethod(t, EmailTicket, 'findAll', async options => {
        assert.equal(options.transaction, transaction);
        return [ticket];
    });
    mockMethod(t, EmailTicket, 'update', async (patch, options) => {
        categoryWrites.push({ patch, options });
        return [1];
    });
    mockMethod(t, EmailProcessingEvent, 'bulkCreate', async (rows, options) => {
        processingWrites.push({ rows, options });
        return rows;
    });

    const result = await restoreLegitimateEmailToInbox(email, 'INBOX', {
        note: 'restored',
        emailPatch: { spamAnalyzed: true },
        restoredCategory: 'unsubscribe',
        processingSource: 'unsubscribe_auto_correct',
        ticketCategory: 'unsubscribe',
    }, {
        models: {
            Email: {
                findByPk: async (id, options) => {
                    assert.equal(id, email.id);
                    assert.equal(options.transaction, transaction);
                    assert.equal(options.lock, 'UPDATE');
                    return email;
                },
            },
            MailAccount: {
                findByPk: async (id, options) => {
                    assert.equal(id, email.accountId);
                    assert.equal(options.transaction, transaction);
                    assert.equal(options.lock, 'SHARE');
                    return { id, isActive: true, removedAt: null };
                },
            },
            EmailTicket,
        },
        sequelize: {
            query: async () => [[{ protected: false }]],
            transaction: async callback => callback(transaction),
        },
        eventService: {
            recordInboxEntry: async input => {
                notificationCalls.push(input);
                return { status: 'created' };
            },
        },
        savepointService: {
            runNotificationSavepoint: async input => input.callback(nestedTransaction),
        },
    });

    assert.equal(result.restored, true);
    assert.equal(email.folder, 'INBOX');
    assert.equal(email.category, 'unsubscribe');
    assert.equal(email.spamAnalyzed, true);
    assert.equal(email.lastUpdateOptions.transaction, transaction);
    assert.equal(ticketUpdates.length, 1);
    assert.equal(ticketUpdates[0].options.transaction, transaction);
    assert.equal(processingWrites.length, 1);
    assert.equal(processingWrites[0].options.transaction, transaction);
    assert.equal(processingWrites[0].rows[0].metadata.source, 'unsubscribe_auto_correct');
    assert.equal(categoryWrites.length, 1);
    assert.equal(categoryWrites[0].options.transaction, transaction);
    assert.deepEqual(categoryWrites[0].options.where, { id: [ticket.id] });
    assert.deepEqual(notificationCalls, [{
        emailId: email.id,
        accountId: email.accountId,
        entryType: 'restored_from_spam',
        transaction: nestedTransaction,
    }]);
});

test('notification savepoint failure does not roll back a successful spam restore', async (t) => {
    const transaction = makeTransaction();
    const email = makeSpamEmail({ id: 802 });
    const ticket = {
        id: 902,
        category: 'spam',
        status: 'closed',
        closedAt: new Date(),
        resolvedAt: null,
        resolutionTime: null,
        notes: null,
        update: async () => {},
    };
    let parentCompleted = false;

    mockMethod(t, EmailTicket, 'findAll', async () => [ticket]);
    mockMethod(t, EmailProcessingEvent, 'bulkCreate', async rows => rows);

    const result = await restoreLegitimateEmailToInbox(email, 'INBOX', {}, {
        models: {
            Email: { findByPk: async () => email },
            MailAccount: { findByPk: async () => ({ id: email.accountId, isActive: true, removedAt: null }) },
            EmailTicket,
        },
        sequelize: {
            query: async () => [[{ protected: false }]],
            transaction: async callback => {
                const value = await callback(transaction);
                parentCompleted = true;
                return value;
            },
        },
        savepointService: {
            runNotificationSavepoint: async () => ({
                status: 'persistence_failed',
                errorCode: 'BOT_NOTIFICATION_EVENT_WRITE_FAILED',
            }),
        },
    });

    assert.equal(parentCompleted, true);
    assert.equal(result.restored, true);
    assert.equal(result.notificationResult.status, 'persistence_failed');
    assert.equal(email.folder, 'INBOX');
});

test('core ticket failure aborts restore before notification evaluation', async (t) => {
    const transaction = makeTransaction();
    const email = makeSpamEmail({ id: 803 });
    const coreError = new Error('ticket write failed');
    let notificationCalled = false;

    mockMethod(t, EmailTicket, 'findAll', async () => {
        throw coreError;
    });

    await assert.rejects(
        restoreLegitimateEmailToInbox(email, 'INBOX', {}, {
            models: {
                Email: { findByPk: async () => email },
                MailAccount: { findByPk: async () => ({ id: email.accountId, isActive: true, removedAt: null }) },
                EmailTicket,
            },
            sequelize: { query: async () => [[{ protected: false }]], transaction: async callback => callback(transaction) },
            savepointService: {
                runNotificationSavepoint: async () => {
                    notificationCalled = true;
                },
            },
        }),
        error => error === coreError,
    );
    assert.equal(notificationCalled, false);
});

test('already-restored email is a no-op and cannot create a duplicate notification event', async () => {
    const transaction = makeTransaction();
    const email = makeSpamEmail({ id: 804, folder: 'INBOX' });
    let updated = false;
    let notificationCalled = false;
    email.update = async () => { updated = true; };

    const result = await restoreLegitimateEmailToInbox(email, 'INBOX', {}, {
        models: {
            Email: { findByPk: async () => email },
            MailAccount: { findByPk: async () => ({ id: email.accountId, isActive: true, removedAt: null }) },
            EmailTicket,
        },
        sequelize: { query: async () => [[{ protected: false }]], transaction: async callback => callback(transaction) },
        savepointService: {
            runNotificationSavepoint: async () => {
                notificationCalled = true;
            },
        },
    });

    assert.deepEqual(result, { restored: false, reason: 'not_in_spam', ticketIds: [] });
    assert.equal(updated, false);
    assert.equal(notificationCalled, false);
});
