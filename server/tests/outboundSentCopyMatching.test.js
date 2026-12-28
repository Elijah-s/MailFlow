const test = require('node:test');
const assert = require('node:assert/strict');

const {
    OUTBOUND_SENT_COPY_WINDOW_MS,
    isSafeExistingOutgoingEmail,
    reconcileOutboundAttempt,
} = require('../services/replyService');
const { Email, EmailTicket, sequelize } = require('../models');

const ATTEMPT_CREATED_AT = new Date('2026-09-03T02:00:00.000Z');

function makeAttempt(overrides = {}) {
    return {
        wireMessageId: '<stable@mailflow.local>',
        accountId: 3,
        sourceEmailId: 12,
        actorUserId: 7,
        createdAt: ATTEMPT_CREATED_AT,
        ...overrides,
    };
}

function makeContext(overrides = {}) {
    return {
        actorUserId: 7,
        sendContext: {
            subject: 'Re: Question',
            senderEmail: 'support@example.com',
            to: 'customer@example.com',
            cc: null,
            bcc: 'audit@example.com',
            ...overrides,
        },
    };
}

function makeExisting(overrides = {}) {
    return {
        messageId: '<stable@mailflow.local>',
        accountId: 3,
        direction: 'outgoing',
        folder: '已发送',
        from: 'support@example.com',
        subject: 'Re: Question',
        to: 'customer@example.com',
        cc: null,
        bcc: 'audit@example.com',
        sentAt: ATTEMPT_CREATED_AT,
        receivedAt: ATTEMPT_CREATED_AT,
        replyTo: null,
        sentBy: null,
        ...overrides,
    };
}

test('outgoing adoption requires exact to, cc, and bcc plus the five-minute window', () => {
    const attempt = makeAttempt();
    const context = makeContext();
    assert.equal(isSafeExistingOutgoingEmail(makeExisting(), { attempt, context }), true);

    for (const field of ['to', 'cc', 'bcc']) {
        const expected = context.sendContext[field];
        const changed = field === 'cc' ? 'different@example.com' : `${expected || 'different'}-changed`;
        assert.equal(
            isSafeExistingOutgoingEmail(makeExisting({ [field]: changed }), { attempt, context }),
            false,
            `${field} mismatch must be rejected`,
        );
    }

    assert.equal(
        isSafeExistingOutgoingEmail(makeExisting({ bcc: null }), { attempt, context }),
        false,
        'a non-empty expected bcc cannot match an empty existing bcc',
    );
    assert.equal(
        isSafeExistingOutgoingEmail(makeExisting({ sentAt: new Date(ATTEMPT_CREATED_AT.getTime() + OUTBOUND_SENT_COPY_WINDOW_MS) }), { attempt, context }),
        true,
    );
    assert.equal(
        isSafeExistingOutgoingEmail(makeExisting({ sentAt: new Date(ATTEMPT_CREATED_AT.getTime() + OUTBOUND_SENT_COPY_WINDOW_MS + 1) }), { attempt, context }),
        false,
    );
});

test('outgoing adoption rejects a missing attempt timestamp instead of broadening Message-ID matching', () => {
    assert.equal(
        isSafeExistingOutgoingEmail(makeExisting(), {
            attempt: makeAttempt({ createdAt: undefined }),
            context: makeContext(),
        }),
        false,
    );
});

test('recovery reconciliation locks authorization before the source email and restores manual outgoing facts', async t => {
    const originalFindByPk = Email.findByPk;
    const originalTicketFindAll = EmailTicket.findAll;
    const transaction = { LOCK: { UPDATE: 'UPDATE' } };
    const sharedLock = t.mock.method(sequelize, 'query', async (sql, options) => {
        assert.match(sql, /pg_advisory_xact_lock_shared\(7716, 1\)/);
        assert.equal(options.transaction, transaction);
    });
    const sourceUpdates = [];
    const outgoingUpdates = [];
    const sourceEmail = {
        id: 12,
        messageId: '<source@example.com>',
        rfcReferences: '<root@example.com>',
        async update(values, options) {
            sourceUpdates.push({ values, options });
            Object.assign(this, values);
        },
    };
    const existingEmail = {
        id: 91,
        status: 'pending',
        receivedAt: new Date('2026-09-03T02:00:10.000Z'),
        sentAt: null,
        sentBy: null,
        replyTo: null,
        async update(values, options) {
            outgoingUpdates.push({ values, options });
            Object.assign(this, values);
        },
    };

    Email.findByPk = async (id, options) => {
        assert.equal(sharedLock.mock.callCount(), 1);
        assert.equal(id, sourceEmail.id);
        assert.equal(options.transaction, transaction);
        assert.equal(options.lock, transaction.LOCK.UPDATE);
        return sourceEmail;
    };
    EmailTicket.findAll = async query => {
        assert.equal(query.transaction, transaction);
        return [];
    };

    try {
        const result = await reconcileOutboundAttempt({
            attempt: {
                operationType: 'reply',
                actorUserId: 7,
                sourceEmailId: sourceEmail.id,
                createdAt: ATTEMPT_CREATED_AT,
            },
            existingEmail,
            transaction,
        });

        assert.equal(result.outgoingEmail, existingEmail);
        assert.equal(existingEmail.status, 'resolved');
        assert.equal(existingEmail.isRead, true);
        assert.equal(existingEmail.direction, 'outgoing');
        assert.equal(existingEmail.replyTo, sourceEmail.id);
        assert.equal(existingEmail.sentBy, 7);
        assert.equal(existingEmail.sentAt.toISOString(), '2026-09-03T02:00:10.000Z');
        assert.equal(existingEmail.rfcInReplyTo, sourceEmail.messageId);
        assert.equal(existingEmail.rfcReferences, '<root@example.com> <source@example.com>');
        assert.equal(outgoingUpdates[0].options.transaction, transaction);
        assert.deepEqual(sourceUpdates[0].values, { status: 'resolved', isReplied: true });
    } finally {
        Email.findByPk = originalFindByPk;
        EmailTicket.findAll = originalTicketFindAll;
    }
});
