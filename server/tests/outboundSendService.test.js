const test = require('node:test');
const assert = require('node:assert/strict');
const { Op } = require('sequelize');

// Every database dependency below is injected; do not load local dotenv settings.
const modelsPath = require.resolve('../models');
const previousModels = require.cache[modelsPath];
let outboundSendService;
try {
    require.cache[modelsPath] = { id: modelsPath, filename: modelsPath, loaded: true, exports: {} };
    outboundSendService = require('../services/outboundSendService');
} finally {
    if (previousModels) require.cache[modelsPath] = previousModels;
    else delete require.cache[modelsPath];
}

const {
    OUTBOUND_SEND_CODES,
    OutboundSendError,
    buildRequestFingerprint,
    executeOutboundSend,
    recoverStaleOutboundSendAttempts,
} = outboundSendService;

const KEY = '11111111-1111-4111-8111-111111111111';
const FINGERPRINT = 'a'.repeat(64);
const FIXED_NOW = new Date('2026-09-03T02:00:00.000Z');

function makeRecord(values, id) {
    const record = {
        ...values,
        id,
        get(field) {
            return this[field];
        },
        async update(updates) {
            Object.assign(this, updates);
            this.updatedAt = new Date(FIXED_NOW);
            return this;
        },
    };
    return record;
}

function makeDependencies({ seededAttempts = [], seededEmails = [], now = FIXED_NOW } = {}) {
    const attempts = seededAttempts.map((attempt, index) => makeRecord({
        createdAt: new Date(attempt.createdAt || now),
        updatedAt: new Date(attempt.updatedAt || now),
        ...attempt,
    }, attempt.id || `attempt-${index + 1}`));
    const emails = seededEmails.map((email, index) => makeRecord(email, email.id || index + 100));
    const heldLocks = new Set();
    const logs = [];
    let nextAttemptId = attempts.length + 1;
    let nextEmailId = emails.length + 100;

    const OutboundSendAttempt = {
        async findOne({ where }) {
            return attempts.find(attempt => attempt.idempotencyKey === where.idempotencyKey) || null;
        },
        async create(values) {
            const attempt = makeRecord({
                ...values,
                createdAt: new Date(now),
                updatedAt: new Date(now),
            }, `attempt-${nextAttemptId++}`);
            attempts.push(attempt);
            return attempt;
        },
        async findByPk(id) {
            return attempts.find(attempt => String(attempt.id) === String(id)) || null;
        },
        async findAll({ where }) {
            const cutoff = where.updatedAt?.[Op.lt];
            return attempts
                .filter(attempt => attempt.status === where.status)
                .filter(attempt => !cutoff || attempt.updatedAt < cutoff)
                .sort((left, right) => left.updatedAt - right.updatedAt)
                .slice(0, 1000);
        },
        _attempts: attempts,
    };

    const Email = {
        async findByPk(id) {
            return emails.find(email => String(email.id) === String(id)) || null;
        },
        async findOne({ where }) {
            return emails.find(email => email.messageId === where.messageId) || null;
        },
        _emails: emails,
        _create(values) {
            const email = makeRecord(values, nextEmailId++);
            emails.push(email);
            return email;
        },
    };

    const dependencies = {
        sequelize: {
            async transaction(callback) {
                return callback({ LOCK: { UPDATE: 'UPDATE' } });
            },
        },
        outboundSendLockSequelize: { getDialect: () => 'postgres' },
        OutboundSendAttempt,
        Email,
        tryAcquireAdvisoryLock: async (_pool, lockName) => {
            if (heldLocks.has(lockName)) {
                return { acquired: false, release: async () => {} };
            }
            heldLocks.add(lockName);
            return {
                acquired: true,
                release: async () => heldLocks.delete(lockName),
            };
        },
        now: () => new Date(now),
        logger: {
            log: entry => logs.push({ level: 'log', entry }),
            error: entry => logs.push({ level: 'error', entry }),
        },
    };

    return { dependencies, OutboundSendAttempt, Email, logs, heldLocks };
}

function makeExecuteOptions(dependencies, overrides = {}) {
    return {
        idempotencyKey: KEY,
        operationType: 'reply',
        actorUserId: 7,
        accountId: 3,
        sourceEmailId: 12,
        requestFingerprint: FINGERPRINT,
        send: async () => ({
            messageId: '<provider-message-id@example.com>',
            senderEmail: 'support@example.com',
            response: '250 queued',
        }),
        findExistingOutgoing: async ({ attempt }) => {
            assert.equal(attempt.accountId, 3);
            return dependencies.Email._emails.find(email => email.messageId === attempt.wireMessageId) || null;
        },
        finalizeSend: async ({ attempt, sendResult, existingEmail }) => ({
            outgoingEmail: existingEmail || dependencies.Email._create({
                messageId: sendResult.messageId,
                accountId: attempt.accountId,
                direction: 'outgoing',
                folder: '已发送',
                from: 'support@example.com',
                to: 'customer@example.com',
                cc: null,
                bcc: null,
                subject: 'Re: Question',
                sentAt: new Date(FIXED_NOW),
                receivedAt: new Date(FIXED_NOW),
            }),
        }),
        dependencies,
        ...overrides,
    };
}

function deferred() {
    let resolve;
    const promise = new Promise(value => { resolve = value; });
    return { promise, resolve };
}

test('legacy send without an idempotency key preserves the public result shape', async () => {
    const fixture = makeDependencies();
    const sentEmail = { id: 91, messageId: '<legacy@example.com>' };

    const result = await executeOutboundSend(makeExecuteOptions(fixture.dependencies, {
        idempotencyKey: null,
        send: async ({ wireMessageId }) => {
            assert.equal(wireMessageId, null);
            return {
                messageId: '<legacy@example.com>',
                senderEmail: 'support@example.com',
                response: '250 queued',
            };
        },
        finalizeSend: async ({ attempt, sendResult, transaction }) => {
            assert.equal(attempt, null);
            assert.ok(transaction, 'legacy send finalization runs inside a transaction');
            assert.equal(sendResult.messageId, '<legacy@example.com>');
            return { outgoingEmail: sentEmail };
        },
    }));

    assert.equal(result.sendResult.messageId, '<legacy@example.com>');
    assert.equal(result.sentEmail, sentEmail);
    assert.equal(result.attempt, null);
    assert.equal(result.replay, false);
});

test('same keyed send has one SMTP owner, returns 202 while active, and replays the same email', async () => {
    const fixture = makeDependencies();
    const smtpGate = deferred();
    const smtpStarted = deferred();
    let smtpCalls = 0;
    let seenSendContext;
    const options = makeExecuteOptions(fixture.dependencies, {
        send: async ({ wireMessageId }) => {
            smtpCalls += 1;
            smtpStarted.resolve(wireMessageId);
            await smtpGate.promise;
            return {
                messageId: '<provider-message-id@example.com>',
                senderEmail: 'support@example.com',
            };
        },
        findExistingOutgoing: async ({ attempt, context }) => {
            seenSendContext = context.sendContext;
            return fixture.Email._emails.find(email => email.messageId === attempt.wireMessageId) || null;
        },
        sendContext: {
            operationType: 'reply',
            subject: 'Re: Question',
            to: 'customer@example.com',
            cc: null,
            bcc: null,
        },
    });

    const firstPromise = executeOutboundSend(options);
    const wireMessageId = await smtpStarted.promise;
    assert.match(wireMessageId, /^<[^>]+@mailflow\.local>$/);

    await assert.rejects(
        () => executeOutboundSend(options),
        error => error instanceof OutboundSendError
            && error.status === 202
            && error.code === OUTBOUND_SEND_CODES.ACTIVE,
    );
    assert.equal(smtpCalls, 1);

    smtpGate.resolve();
    const first = await firstPromise;
    const replay = await executeOutboundSend(options);

    assert.equal(smtpCalls, 1);
    assert.equal(first.sentEmail.id, replay.sentEmail.id);
    assert.equal(first.sendResult.messageId, replay.sendResult.messageId);
    assert.equal(first.sentEmail.messageId, wireMessageId);
    assert.deepEqual(seenSendContext, options.sendContext);
});

test('same key reused across reply and forward is a 409 conflict without another SMTP call', async () => {
    const fixture = makeDependencies();
    let smtpCalls = 0;
    const firstOptions = makeExecuteOptions(fixture.dependencies, {
        send: async () => {
            smtpCalls += 1;
            return { senderEmail: 'support@example.com' };
        },
    });
    await executeOutboundSend(firstOptions);

    await assert.rejects(
        () => executeOutboundSend(makeExecuteOptions(fixture.dependencies, {
            operationType: 'forward',
            requestFingerprint: 'b'.repeat(64),
            send: async () => {
                smtpCalls += 1;
                return { senderEmail: 'support@example.com' };
            },
        })),
        error => error instanceof OutboundSendError
            && error.status === 409
            && error.code === OUTBOUND_SEND_CODES.KEY_REUSED,
    );
    assert.equal(smtpCalls, 1);
});

test('same key rejects changed actor, account, source email, or payload without SMTP', async (t) => {
    for (const [field, value] of [
        ['actorUserId', 8],
        ['accountId', 4],
        ['sourceEmailId', 13],
        ['requestFingerprint', 'b'.repeat(64)],
    ]) {
        await t.test(field, async () => {
            const fixture = makeDependencies();
            let smtpCalls = 0;
            const options = makeExecuteOptions(fixture.dependencies, {
                send: async () => {
                    smtpCalls += 1;
                    return { senderEmail: 'support@example.com' };
                },
            });
            await executeOutboundSend(options);

            await assert.rejects(
                () => executeOutboundSend({ ...options, [field]: value }),
                error => error.code === OUTBOUND_SEND_CODES.KEY_REUSED && error.status === 409,
            );
            assert.equal(smtpCalls, 1);
            assert.equal(fixture.OutboundSendAttempt._attempts.length, 1);
            assert.equal(fixture.Email._emails.length, 1);
            assert.equal(fixture.heldLocks.size, 0);
        });
    }
});

test('different keys can finish independently while another SMTP send is still active', async () => {
    const fixture = makeDependencies();
    const firstStarted = deferred();
    const firstGate = deferred();
    let smtpCalls = 0;
    const firstPromise = executeOutboundSend(makeExecuteOptions(fixture.dependencies, {
        send: async () => {
            smtpCalls += 1;
            firstStarted.resolve();
            await firstGate.promise;
            return { senderEmail: 'support@example.com' };
        },
    }));
    await firstStarted.promise;

    try {
        const second = await executeOutboundSend(makeExecuteOptions(fixture.dependencies, {
            idempotencyKey: '22222222-2222-4222-8222-222222222222',
            send: async () => {
                smtpCalls += 1;
                return { senderEmail: 'support@example.com' };
            },
        }));
        assert.equal(second.attempt.status, 'sent');
        assert.equal(fixture.heldLocks.size, 1);
    } finally {
        firstGate.resolve();
        await firstPromise;
    }

    assert.equal(smtpCalls, 2);
    assert.equal(fixture.Email._emails.length, 2);
    assert.equal(fixture.heldLocks.size, 0);
});

test('request fingerprints normalize ordering while retaining recipient roles, content, and attachment identity', () => {
    const request = {
        operationType: 'reply',
        actorUserId: 7,
        accountId: 3,
        sourceEmailId: 12,
        recipients: { to: 'BETA@example.com; alpha@example.com', bcc: ['audit@example.com'] },
        subject: ' Re: Question ',
        content: 'Reply',
        attachments: [
            { filename: 'one.pdf', storedPath: 'uploads/one.pdf', size: 20, contentType: 'application/pdf' },
            { filename: 'two.pdf', storedPath: 'uploads/two.pdf', size: 30, contentType: 'application/pdf' },
        ],
    };
    const fingerprint = buildRequestFingerprint(request);
    assert.equal(buildRequestFingerprint({
        ...request,
        recipients: { to: ['alpha@example.com', 'beta@example.com'], bcc: 'AUDIT@example.com' },
        attachments: [...request.attachments].reverse(),
    }), fingerprint);

    for (const changed of [
        { recipients: { to: request.recipients.to, cc: request.recipients.bcc } },
        { recipients: { ...request.recipients, bcc: ['other@example.com'] } },
        { content: 'Edited reply' },
        { isHtml: true },
        { attachments: [{ ...request.attachments[0], storedPath: 'uploads/replaced.pdf' }, request.attachments[1]] },
    ]) {
        assert.notEqual(buildRequestFingerprint({ ...request, ...changed }), fingerprint);
    }
});

test('an IMAP-first wire copy is adopted during attempt reconciliation instead of creating a second email', async () => {
    const fixture = makeDependencies();
    let smtpCalls = 0;
    let finalizeCalls = 0;
    const options = makeExecuteOptions(fixture.dependencies, {
        send: async ({ wireMessageId }) => {
            smtpCalls += 1;
            fixture.Email._create({
                messageId: wireMessageId,
                accountId: 3,
                direction: 'outgoing',
                folder: '已发送',
                from: 'support@example.com',
                to: 'customer@example.com',
                cc: null,
                bcc: null,
                subject: 'Re: Question',
                sentAt: new Date(FIXED_NOW),
                receivedAt: new Date(FIXED_NOW),
            });
            const error = new Error('SMTP outcome became uncertain');
            error.code = 'ETIMEDOUT';
            throw error;
        },
        finalizeSend: async ({ existingEmail }) => {
            finalizeCalls += 1;
            return { outgoingEmail: existingEmail };
        },
    });

    await assert.rejects(
        () => executeOutboundSend(options),
        error => error.code === OUTBOUND_SEND_CODES.UNKNOWN,
    );
    assert.equal(fixture.Email._emails.length, 1);

    const reconciled = await executeOutboundSend(options);
    assert.equal(reconciled.replay, true);
    assert.equal(reconciled.sentEmail.id, fixture.Email._emails[0].id);
    assert.equal(fixture.OutboundSendAttempt._attempts[0].status, 'reconciled');
    assert.equal(smtpCalls, 1);
    assert.equal(finalizeCalls, 1);
});

test('an uncertain SMTP result becomes unknown and retry never calls SMTP again', async () => {
    const fixture = makeDependencies();
    let smtpCalls = 0;
    const options = makeExecuteOptions(fixture.dependencies, {
        send: async () => {
            smtpCalls += 1;
            const error = new Error('provider detail must not be logged');
            error.code = 'ETIMEDOUT';
            throw error;
        },
    });

    await assert.rejects(
        () => executeOutboundSend(options),
        error => error instanceof OutboundSendError
            && error.code === OUTBOUND_SEND_CODES.UNKNOWN
            && error.status === 409,
    );
    const attempt = fixture.OutboundSendAttempt._attempts[0];
    assert.equal(attempt.status, 'unknown');
    assert.equal(attempt.lastErrorCode, 'ETIMEDOUT');
    assert.equal(fixture.logs.some(log => String(log.entry).includes('provider detail')), false);

    await assert.rejects(
        () => executeOutboundSend(options),
        error => error.code === OUTBOUND_SEND_CODES.UNKNOWN && error.status === 409,
    );
    assert.equal(smtpCalls, 1);
});

test('partial or pending SMTP recipients stay unknown and never finalize or resend', async (t) => {
    for (const operationType of ['reply', 'forward']) {
        for (const field of ['rejected', 'pending']) {
            await t.test(`${operationType}: ${field}`, async () => {
                const fixture = makeDependencies();
                let smtpCalls = 0;
                let finalizeCalls = 0;
                const options = makeExecuteOptions(fixture.dependencies, {
                    operationType,
                    send: async () => {
                        smtpCalls += 1;
                        return { accepted: ['accepted@example.com'], [field]: ['uncertain@example.com'] };
                    },
                    finalizeSend: async () => { finalizeCalls += 1; },
                });

                for (let request = 0; request < 2; request += 1) {
                    await assert.rejects(
                        () => executeOutboundSend(options),
                        error => error.code === OUTBOUND_SEND_CODES.UNKNOWN && error.status === 409,
                    );
                }
                assert.equal(smtpCalls, 1);
                assert.equal(finalizeCalls, 0);
                assert.equal(fixture.Email._emails.length, 0);
                assert.equal(fixture.OutboundSendAttempt._attempts[0].status, 'unknown');
                assert.equal(fixture.heldLocks.size, 0);
            });
        }
    }
});

test('legacy partial SMTP acceptance also rejects success without creating a sent record', async () => {
    const fixture = makeDependencies();
    let finalizeCalls = 0;
    await assert.rejects(
        () => executeOutboundSend(makeExecuteOptions(fixture.dependencies, {
            idempotencyKey: null,
            send: async () => ({ accepted: ['accepted@example.com'], rejected: ['rejected@example.com'] }),
            finalizeSend: async () => { finalizeCalls += 1; },
        })),
        error => error.code === OUTBOUND_SEND_CODES.UNKNOWN && error.status === 409,
    );
    assert.equal(finalizeCalls, 0);
    assert.equal(fixture.OutboundSendAttempt._attempts.length, 0);
});

test('local persistence failure after SMTP acceptance becomes unknown and retry never resends', async () => {
    const fixture = makeDependencies();
    let smtpCalls = 0;
    let finalizeCalls = 0;
    const options = makeExecuteOptions(fixture.dependencies, {
        send: async () => {
            smtpCalls += 1;
            return { senderEmail: 'support@example.com' };
        },
        finalizeSend: async () => {
            finalizeCalls += 1;
            throw Object.assign(new Error('database detail'), { code: 'DATABASE_WRITE_FAILED' });
        },
    });

    await assert.rejects(() => executeOutboundSend(options), error => error.code === OUTBOUND_SEND_CODES.UNKNOWN);
    const attempt = fixture.OutboundSendAttempt._attempts[0];
    assert.equal(attempt.status, 'unknown');
    assert.equal(attempt.resolutionSource, 'local_finalization_unknown');
    assert.equal(attempt.lastErrorCode, 'DATABASE_WRITE_FAILED');
    await assert.rejects(() => executeOutboundSend(options), error => error.code === OUTBOUND_SEND_CODES.UNKNOWN);
    assert.equal(smtpCalls, 1);
    assert.equal(finalizeCalls, 1);
    assert.equal(fixture.heldLocks.size, 0);
    assert.equal(fixture.logs.some(log => String(log.entry).includes('database detail')), false);
});

test('a proven pre-acceptance rejection is retryable, while the ledger stays out of unknown', async () => {
    const fixture = makeDependencies();
    let smtpCalls = 0;
    const options = makeExecuteOptions(fixture.dependencies, {
        send: async () => {
            smtpCalls += 1;
            if (smtpCalls === 1) {
                const error = new Error('validation detail');
                error.code = 'INVALID_ATTACHMENT';
                error.smtpOutcome = 'rejected_before_acceptance';
                throw error;
            }
            return { senderEmail: 'support@example.com' };
        },
    });

    await assert.rejects(() => executeOutboundSend(options), /validation detail/);
    assert.equal(fixture.OutboundSendAttempt._attempts[0].status, 'failed_retryable');
    await executeOutboundSend(options);
    assert.equal(smtpCalls, 2);
    assert.equal(fixture.OutboundSendAttempt._attempts[0].status, 'sent');
});

test('malformed idempotency keys fail before lock acquisition and SMTP', async () => {
    const fixture = makeDependencies();
    let smtpCalls = 0;
    await assert.rejects(
        () => executeOutboundSend(makeExecuteOptions(fixture.dependencies, {
            idempotencyKey: 'not-a-uuid',
            send: async () => {
                smtpCalls += 1;
                return { senderEmail: 'support@example.com' };
            },
        })),
        error => error.code === OUTBOUND_SEND_CODES.INVALID_IDEMPOTENCY_KEY && error.status === 400,
    );
    assert.equal(smtpCalls, 0);
    assert.equal(fixture.heldLocks.size, 0);
    assert.equal(fixture.OutboundSendAttempt._attempts.length, 0);
});

test('stale recovery is read-only by default and apply only marks unknown without SMTP', async () => {
    const staleAt = new Date('2026-09-02T23:00:00.000Z');
    const fixture = makeDependencies({
        seededAttempts: [{
            id: 'stale-1',
            idempotencyKey: KEY,
            operationType: 'reply',
            actorUserId: 7,
            accountId: 3,
            sourceEmailId: 12,
            requestFingerprint: FINGERPRINT,
            wireMessageId: '<stale@mailflow.local>',
            status: 'sending',
            attemptCount: 1,
            createdAt: staleAt,
            updatedAt: staleAt,
        }],
    });
    let finalizeCalls = 0;
    const recoveryOptions = {
        olderThanMs: 5 * 60 * 1000,
        limit: 10,
        findExistingOutgoing: async () => null,
        finalizeSend: async () => {
            finalizeCalls += 1;
        },
        dependencies: fixture.dependencies,
    };

    const dryRun = await recoverStaleOutboundSendAttempts(recoveryOptions);
    assert.equal(dryRun.dryRun, true);
    assert.equal(dryRun.markedUnknown, 1);
    assert.equal(fixture.OutboundSendAttempt._attempts[0].status, 'sending');
    assert.equal(finalizeCalls, 0);

    const applied = await recoverStaleOutboundSendAttempts({ ...recoveryOptions, apply: true });
    assert.equal(applied.dryRun, false);
    assert.equal(applied.markedUnknown, 1);
    assert.equal(fixture.OutboundSendAttempt._attempts[0].status, 'unknown');
    assert.equal(finalizeCalls, 0);
});

test('stale recovery adopts an exact sent copy using persisted identity metadata without SMTP', async () => {
    const staleAt = new Date('2026-09-02T23:00:00.000Z');
    const fixture = makeDependencies({
        seededAttempts: [{
            id: 'stale-2',
            idempotencyKey: KEY,
            operationType: 'forward',
            actorUserId: 7,
            accountId: 3,
            sourceEmailId: 12,
            requestFingerprint: FINGERPRINT,
            sendMetadata: {
                senderEmail: 'support@example.com',
                subject: 'Fwd: Question',
                to: 'customer@example.com',
                cc: null,
                bcc: null,
            },
            wireMessageId: '<stale-2@mailflow.local>',
            status: 'sending',
            attemptCount: 1,
            createdAt: staleAt,
            updatedAt: staleAt,
        }],
    });
    const existingEmail = { id: 700, messageId: '<stale-2@mailflow.local>' };
    let seenContext = null;
    let finalizeCalls = 0;
    const result = await recoverStaleOutboundSendAttempts({
        apply: true,
        olderThanMs: 5 * 60 * 1000,
        findExistingOutgoing: async options => {
            seenContext = options.context;
            return existingEmail;
        },
        finalizeSend: async options => {
            finalizeCalls += 1;
            assert.equal(options.existingEmail, existingEmail);
            assert.equal(options.context.sendContext.subject, 'Fwd: Question');
            return { outgoingEmail: existingEmail, resolutionSource: 'wire_message_reconciliation' };
        },
        dependencies: fixture.dependencies,
    });

    assert.equal(result.reconciled, 1);
    assert.equal(result.markedUnknown, 0);
    assert.equal(finalizeCalls, 1);
    assert.deepEqual(seenContext, {
        actorUserId: 7,
        sendContext: {
            senderEmail: 'support@example.com',
            subject: 'Fwd: Question',
            to: 'customer@example.com',
            cc: null,
            bcc: null,
        },
    });
    assert.equal(fixture.OutboundSendAttempt._attempts[0].status, 'reconciled');
    assert.equal(fixture.OutboundSendAttempt._attempts[0].outgoingEmailId, existingEmail.id);
});

test('stale recovery skips a sending attempt whose SMTP owner still holds the key lock', async () => {
    const fixture = makeDependencies({
        seededAttempts: [{
            idempotencyKey: KEY,
            status: 'sending',
            updatedAt: new Date('2026-09-02T23:00:00.000Z'),
        }],
    });
    fixture.heldLocks.add(`outbound-send-idempotency:${KEY}`);
    const result = await recoverStaleOutboundSendAttempts({ apply: true, dependencies: fixture.dependencies });

    assert.deepEqual(result, { scanned: 1, reconciled: 0, markedUnknown: 0, skippedActive: 1, dryRun: false });
    assert.equal(fixture.OutboundSendAttempt._attempts[0].status, 'sending');
    assert.equal(fixture.heldLocks.size, 1);
});

for (const completedStatus of ['sent', 'reconciled']) {
    test(`missing ${completedStatus} email becomes unknown without SMTP and is never resent`, async () => {
        const fixture = makeDependencies({
            seededAttempts: [{
                idempotencyKey: KEY,
                operationType: 'reply',
                actorUserId: 7,
                accountId: 3,
                sourceEmailId: 12,
                requestFingerprint: FINGERPRINT,
                wireMessageId: '<missing@mailflow.local>',
                outgoingEmailId: 999,
                status: completedStatus,
            }],
        });
        let smtpCalls = 0;
        const options = makeExecuteOptions(fixture.dependencies, {
            send: async () => { smtpCalls += 1; },
        });
        await assert.rejects(
            () => executeOutboundSend(options),
            error => error.code === OUTBOUND_SEND_CODES.UNKNOWN && error.status === 409,
        );

        const attempt = fixture.OutboundSendAttempt._attempts[0];
        assert.equal(attempt.status, 'unknown');
        assert.equal(attempt.lastErrorCode, 'OUTGOING_EMAIL_MISSING');
        assert.equal(attempt.resolutionSource, 'completed_email_missing');
        assert.equal(smtpCalls, 0);
        assert.equal(fixture.heldLocks.size, 0);

        // A later retry still refuses to resend because `unknown` is never treated as retryable.
        await assert.rejects(
            () => executeOutboundSend(options),
            error => error.code === OUTBOUND_SEND_CODES.UNKNOWN && error.status === 409,
        );
        assert.equal(attempt.status, 'unknown');
        assert.equal(smtpCalls, 0);
        assert.equal(fixture.heldLocks.size, 0);
    });
}

test('late ambiguous SMTP errors cannot downgrade a completed attempt', async (t) => {
    for (const status of ['sent', 'reconciled']) {
        await t.test(status, async () => {
            const fixture = makeDependencies();
            let smtpCalls = 0;
            const options = makeExecuteOptions(fixture.dependencies, {
                send: async () => {
                    smtpCalls++;
                    // Model completion becoming visible before an older error is persisted.
                    Object.assign(fixture.OutboundSendAttempt._attempts[0], {
                        status,
                        outgoingEmailId: 100,
                        resolutionSource: 'wire_message_reconciliation',
                    });
                    fixture.Email._create({ messageId: '<wire@example.com>', from: 'support@example.com' });
                    throw new Error('late SMTP timeout');
                },
            });
            await assert.rejects(executeOutboundSend(options), error => error.code === OUTBOUND_SEND_CODES.UNKNOWN);
            const attempt = fixture.OutboundSendAttempt._attempts[0];
            assert.equal(attempt.status, status);
            assert.equal(attempt.resolutionSource, 'wire_message_reconciliation');
            assert.equal(attempt.lastErrorCode, undefined);
            assert.equal((await executeOutboundSend(options)).replay, true);
            assert.equal(smtpCalls, 1);
            assert.equal(fixture.heldLocks.size, 0);
        });
    }
});
