'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    MAX_COMPOSE_RECIPIENTS,
    ComposeValidationError,
    validateComposePayload,
    isSafeExistingOutgoingEmail,
    reconcileOutboundAttempt,
} = require('../services/replyService');
const {
    buildRequestFingerprint,
    _internal: outboundInternal,
} = require('../services/outboundSendService');
const { createWireMessageId } = outboundInternal;
const parsingMethods = require('../services/imapSync/parsingMethods');
const {
    buildComposePolishSystemPrompt,
    normalizeComposeTargetLanguage,
    stripLeadingSubjectLine,
} = require('../services/smartPolishService');
const { resolveCustomerEmailForEmail } = require('../services/senderNoteService');
const { getPermissionCatalog } = require('../authorization/permissionCatalog');

test('validateComposePayload normalizes bare addresses, deduplicates, and enforces recipient & header bounds', () => {
    const valid = validateComposePayload({
        to: ['Alice <alice@example.com>', 'ALICE@example.com', 'bob@example.com'],
        cc: 'carol@example.com; dave@example.com',
        bcc: ['eve@example.com'],
        subject: 'Account follow-up',
        content: '<p>Hello team</p>',
        isHtml: true,
    });
    assert.deepEqual(valid.toList, ['alice@example.com', 'bob@example.com']);
    assert.deepEqual(valid.ccList, ['carol@example.com', 'dave@example.com']);
    assert.deepEqual(valid.bccList, ['eve@example.com']);
    assert.equal(valid.subject, 'Account follow-up');

    // Allows inline image only HTML body
    const imgOnly = validateComposePayload({
        to: ['alice@example.com'],
        subject: 'Screenshot',
        content: '<img src="/api/uploads/x.png">',
        isHtml: true,
    });
    assert.equal(imgOnly.isHtml, true);

    // Rejects missing recipients, bad address, CR/LF injection, and >20 recipients
    assert.throws(() => validateComposePayload({ to: [], subject: 'Hi', content: 'Body' }), ComposeValidationError);
    assert.throws(() => validateComposePayload({ to: ['not-an-email'], subject: 'Hi', content: 'Body' }), ComposeValidationError);
    assert.throws(() => validateComposePayload({ to: ['a@b.com\r\nBcc: x@y.com'], subject: 'Hi', content: 'Body' }), ComposeValidationError);
    assert.throws(() => validateComposePayload({ to: ['a@b.com'], subject: 'Bad\nSubject', content: 'Body' }), ComposeValidationError);
    assert.throws(() => validateComposePayload({ to: ['a@b.com'], subject: 'Hi', content: '   ' }), ComposeValidationError);

    const tooMany = Array.from({ length: MAX_COMPOSE_RECIPIENTS + 1 }, (_, i) => `u${i}@example.com`);
    assert.throws(() => validateComposePayload({ to: tooMany, subject: 'Blast', content: 'Body' }), /不能超过 20 个/);
});

test('outboundSendService handles compose sourceEmailId=null distinctly from 0 and uses sender domain in wire Message-ID', () => {
    const fpNull = buildRequestFingerprint({
        operationType: 'compose',
        actorUserId: 7,
        accountId: 1,
        sourceEmailId: null,
        recipients: { to: ['user@example.com'] },
        subject: 'Hello',
        content: 'Body',
    });
    const fpZero = buildRequestFingerprint({
        operationType: 'compose',
        actorUserId: 7,
        accountId: 1,
        sourceEmailId: 0,
        recipients: { to: ['user@example.com'] },
        subject: 'Hello',
        content: 'Body',
    });
    assert.notEqual(fpNull, fpZero);

    assert.equal(
        outboundInternal.isSameAttemptScope(
            { operationType: 'compose', actorUserId: 7, accountId: 1, sourceEmailId: null },
            { operationType: 'compose', actorUserId: 7, accountId: 1, sourceEmailId: null },
        ),
        true,
    );
    assert.equal(
        outboundInternal.isSameAttemptScope(
            { operationType: 'compose', actorUserId: 7, accountId: 1, sourceEmailId: null },
            { operationType: 'compose', actorUserId: 7, accountId: 1, sourceEmailId: 0 },
        ),
        false,
    );

    const domainMsgId = createWireMessageId('support@example.com');
    assert.match(domainMsgId, /^<[0-9a-f-]+@example\.com>$/i);

    const fallbackMsgId = createWireMessageId('invalid-domain');
    assert.match(fallbackMsgId, /^<[0-9a-f-]+@mailflow\.local>$/i);
});

test('compose reconciliation and existing-outgoing matching handle null sourceEmailId safely', async () => {
    const now = new Date('2026-12-09T04:00:00.000Z');
    const attempt = {
        operationType: 'compose',
        accountId: 2,
        sourceEmailId: null,
        actorUserId: 10,
        wireMessageId: '<compose-1@alpha.example.com>',
        createdAt: now,
    };
    const context = {
        actorUserId: 10,
        sendContext: {
            senderEmail: 'support@alpha.example.com',
            subject: 'Proactive check-in',
            to: 'customer@example.com',
            cc: null,
            bcc: null,
        },
    };
    const baseEmail = {
        messageId: '<compose-1@alpha.example.com>',
        accountId: 2,
        direction: 'outgoing',
        folder: '已发送',
        from: 'support@alpha.example.com',
        to: 'customer@example.com',
        cc: null,
        bcc: null,
        subject: 'Proactive check-in',
        sentAt: now,
        replyTo: null,
        sentBy: 10,
    };
    assert.equal(isSafeExistingOutgoingEmail(baseEmail, { attempt, context }), true);
    assert.equal(isSafeExistingOutgoingEmail({ ...baseEmail, replyTo: 99 }, { attempt, context }), false);

    // Stripped BCC on Sent-folder reconciliation is allowed for compose, while mismatched non-empty BCC is rejected
    const contextWithBcc = {
        ...context,
        sendContext: { ...context.sendContext, bcc: 'audit@alpha.example.com' },
    };
    assert.equal(isSafeExistingOutgoingEmail({ ...baseEmail, bcc: null }, { attempt, context: contextWithBcc }), true);
    assert.equal(isSafeExistingOutgoingEmail({ ...baseEmail, bcc: 'other@example.com' }, { attempt, context: contextWithBcc }), false);

    let updatedPatch = null;
    const fakeEmailRow = {
        ...baseEmail,
        async update(patch) {
            updatedPatch = patch;
            return this;
        },
    };
    const reconciled = await reconcileOutboundAttempt({ attempt, existingEmail: fakeEmailRow });
    assert.equal(reconciled.resolutionSource, 'wire_message_reconciliation');
    assert.equal(updatedPatch.replyTo, null);
    assert.equal(updatedPatch.sentBy, 10);
});

test('IMAP Sent-copy matching tolerates stripped BCC and inline cid images while rejecting mismatched BCC', async () => {
    const now = new Date('2026-12-09T04:00:00.000Z');
    const collision = {
        accountId: 1,
        direction: 'outgoing',
        folder: '已发送',
        sentBy: 5,
        sentAt: now,
        recipientInfoIncomplete: false,
        messageId: '<abc-123@alpha.example.com>',
        from: 'support@alpha.example.com',
        to: 'customer@example.com',
        cc: 'lead@alpha.example.com',
        bcc: 'audit@alpha.example.com',
        subject: 'Update',
        hasAttachment: false,
        attachments: [],
    };
    const sentPayloadStrippedBccAndInlineImg = {
        accountId: 1,
        direction: 'outgoing',
        folder: 'Sent',
        recipientInfoIncomplete: false,
        rfcMessageId: '<abc-123@alpha.example.com>',
        messageId: '<abc-123@alpha.example.com>',
        from: 'support@alpha.example.com',
        to: 'customer@example.com',
        cc: 'lead@alpha.example.com',
        bcc: null,
        subject: 'Update',
        receivedAt: new Date(now.getTime() + 20_000),
        hasAttachment: true,
        attachments: [{ filename: 'inline.png', isInline: true, _content: Buffer.from('png') }],
    };
    assert.equal(await parsingMethods.isOutgoingSentCopyMatch(collision, sentPayloadStrippedBccAndInlineImg), true);

    // Mismatched non-empty BCC must still be rejected
    assert.equal(
        await parsingMethods.isOutgoingSentCopyMatch(collision, {
            ...sentPayloadStrippedBccAndInlineImg,
            bcc: 'someone-else@example.com',
        }),
        false,
    );
});

test('compose smart polish prompt validates target languages and avoids reply framing', () => {
    assert.equal(normalizeComposeTargetLanguage('japanese'), 'Japanese');
    assert.equal(normalizeComposeTargetLanguage('russian'), 'Russian');
    assert.equal(normalizeComposeTargetLanguage('Klingon'), null);
    const prompt = buildComposePolishSystemPrompt({
        teamName: 'The AlphaApp Team',
        targetLanguage: 'Japanese',
        recipientEmail: 'tanaka@example.jp',
        subject: 'Account notice',
    });
    assert.match(prompt, /NOT a reply/);
    assert.match(prompt, /Target language: Japanese/);
    assert.match(prompt, /The AlphaApp Team/);
    assert.match(prompt, /NEVER include a "Subject:"/);
    assert.match(prompt, /Output clean plain text ONLY/);
    assert.match(prompt, /NEVER use Markdown formatting/);

    assert.equal(stripLeadingSubjectLine('Subject: Test Message\n\nHello,\nBody'), 'Hello,\nBody');
    assert.equal(stripLeadingSubjectLine('主题：测试邮件\n\n您好，\n正文'), '您好，\n正文');
    assert.equal(stripLeadingSubjectLine('Тема: Проверка\n\nЗдравствуйте!'), 'Здравствуйте!');
    assert.equal(stripLeadingSubjectLine('Hello,\nNormal body'), 'Hello,\nNormal body');
});

test('senderNoteService resolves single-recipient standalone outgoing mail and rejects multi-recipient', async () => {
    const single = await resolveCustomerEmailForEmail({
        id: 1,
        accountId: 1,
        direction: 'outgoing',
        replyTo: null,
        to: 'buyer@example.com',
    });
    assert.equal(single.customerEmail, 'buyer@example.com');
    assert.equal(single.disabledReason, null);

    const multi = await resolveCustomerEmailForEmail({
        id: 2,
        accountId: 1,
        direction: 'outgoing',
        replyTo: null,
        to: 'a@example.com, b@example.com',
    });
    assert.equal(multi.customerEmail, null);
    assert.equal(multi.disabledReason, 'unresolved_customer_email');
});

test('email:compose permission catalog enforces support-only grantable contract', () => {
    const row = getPermissionCatalog().find(item => item.key === 'email:compose');
    assert.ok(row);
    assert.equal(row.key, 'email:compose');
    assert.equal(row.allowedKinds.includes('customer_service'), false);
    assert.equal(row.allowedKinds.includes('support'), true);
    assert.equal(row.allowedKinds.includes('operations'), false);
    assert.deepEqual(row.prerequisites, ['email:view', 'email:write']);
});

test('getReplyErrorResponse maps compose pre-acceptance 4xx errors to 400 instead of 500', () => {
    const { getReplyErrorResponse } = require('../routes/api/outbound');

    const inactiveErr = new ComposeValidationError('该发件邮箱已停用，无法发送邮件', 'MAIL_ACCOUNT_INACTIVE', 400);
    assert.deepEqual(getReplyErrorResponse(inactiveErr), {
        status: 400,
        message: '该发件邮箱已停用，无法发送邮件',
        code: 'MAIL_ACCOUNT_INACTIVE',
    });

    const preAcceptanceErr = Object.assign(new Error('SMTP not configured'), {
        status: 400,
        code: 'SMTP_NOT_CONFIGURED',
        outboundOutcome: 'rejected_before_acceptance',
    });
    assert.deepEqual(getReplyErrorResponse(preAcceptanceErr), {
        status: 400,
        message: 'SMTP not configured',
        code: 'SMTP_NOT_CONFIGURED',
    });
});

test('sendComposeAndPersist executes real executeOutboundSend end-to-end, closes attachments, and deduplicates replays', async () => {
    const REPLY_SERVICE_PATH = require.resolve('../services/replyService');
    const OUTBOUND_SERVICE_PATH = require.resolve('../services/outboundSendService');
    const MODELS_PATH = require.resolve('../models');
    const DB_LOCKS_PATH = require.resolve('../services/dbLocks');
    const EMAIL_SENDER_PATH = require.resolve('../services/emailSender');
    const ATTACHMENT_SERVICE_PATH = require.resolve('../services/replyAttachmentService');
    const LIFECYCLE_PATH = require.resolve('../services/mailAccountLifecycleService');
    const PRELOADER_PATH = require.resolve('../services/translationPreloader');

    const install = (pathname, exports) => {
        const previous = require.cache[pathname];
        require.cache[pathname] = { id: pathname, filename: pathname, loaded: true, exports };
        return () => {
            if (previous) require.cache[pathname] = previous;
            else delete require.cache[pathname];
        };
    };

    const attempts = [];
    const createdEmails = [];
    const sendCalls = [];
    const closedBatches = [];
    const preloadedIds = [];
    let failNextSend = false;

    const makeRow = (initial, id) => ({
        ...initial,
        id,
        get(field) {
            return this[field];
        },
        async update(patch) {
            Object.assign(this, patch);
            return this;
        },
    });

    const fakeModels = {
        sequelize: {
            async transaction(fn) {
                return fn({ LOCK: { UPDATE: 'UPDATE' } });
            },
        },
        outboundSendLockSequelize: { getDialect: () => 'postgres' },
        OutboundSendAttempt: {
            async findOne({ where }) {
                return attempts.find(a => a.idempotencyKey === where.idempotencyKey) || null;
            },
            async findByPk(id) {
                return attempts.find(a => a.id === id) || null;
            },
            async create(values) {
                const row = makeRow({ ...values, createdAt: new Date(), updatedAt: new Date() }, attempts.length + 1);
                attempts.push(row);
                return row;
            },
        },
        Email: {
            async findOne({ where }) {
                return createdEmails.find(e => e.messageId === where?.messageId) || null;
            },
            async findByPk(id) {
                return createdEmails.find(e => e.id === id) || null;
            },
            async create(values) {
                const row = makeRow(values, createdEmails.length + 100);
                createdEmails.push(row);
                return row;
            },
        },
        EmailTicket: { async findAll() { return []; } },
        MailAccount: {
            async findByPk(id) {
                return {
                    id,
                    email: 'support@alpha.example.com',
                    smtpHost: 'smtp.alpha.example.com',
                    isActive: true,
                    removedAt: null,
                };
            },
        },
    };

    const restores = [
        install(MODELS_PATH, fakeModels),
        install(DB_LOCKS_PATH, {
            tryAcquireAdvisoryLock: async () => ({ acquired: true, release: async () => {} }),
        }),
        install(EMAIL_SENDER_PATH, {
            validateReplyContent: () => {},
            sendCompose: async options => {
                sendCalls.push(options);
                if (failNextSend) {
                    const err = new Error('SMTP rejected');
                    err.outboundOutcome = 'rejected_before_acceptance';
                    err.status = 400;
                    throw err;
                }
                return {
                    messageId: options.messageId,
                    response: '250 OK',
                    persistedContent: options.content,
                    senderEmail: options.account.email,
                };
            },
        }),
        install(ATTACHMENT_SERVICE_PATH, {
            resolveReplyAttachments: list => (list || []).map((item, idx) => ({
                ...item,
                storedFilename: item.filename || `file-${idx}.txt`,
                fd: idx + 1,
            })),
            closeTrustedReplyAttachments: batch => {
                closedBatches.push(batch);
            },
        }),
        install(LIFECYCLE_PATH, {
            ACCOUNT_LIFECYCLE_CODES: {},
            MailAccountLifecycleError: class extends Error {},
            findOperationalAccountByPk: id => fakeModels.MailAccount.findByPk(id),
        }),
        install(PRELOADER_PATH, {
            processSingleEmail: async email => {
                preloadedIds.push(email.id);
            },
        }),
    ];

    const previousReply = require.cache[REPLY_SERVICE_PATH];
    const previousOutbound = require.cache[OUTBOUND_SERVICE_PATH];
    delete require.cache[OUTBOUND_SERVICE_PATH];
    delete require.cache[REPLY_SERVICE_PATH];

    try {
        const freshReplyService = require('../services/replyService');
        const idempotencyKey = '22222222-2222-4222-8222-222222222222';

        const first = await freshReplyService.sendComposeAndPersist({
            accountId: 1,
            to: ['customer@example.com'],
            cc: ['lead@alpha.example.com'],
            bcc: ['audit@alpha.example.com'],
            subject: 'Proactive Follow-up',
            content: '<p>Hello from support</p>',
            isHtml: true,
            attachments: [{ filename: 'guide.pdf' }],
            actorUserId: 42,
            idempotencyKey,
        });

        assert.equal(sendCalls.length, 1);
        assert.match(sendCalls[0].messageId, /^<[0-9a-f-]+@alpha\.example\.com>$/i);
        assert.equal(first.sendResult.messageId, sendCalls[0].messageId);
        assert.equal(first.replay, false);
        assert.equal(attempts.length, 1);
        assert.equal(attempts[0].operationType, 'compose');
        assert.equal(attempts[0].sourceEmailId, null);
        assert.equal(attempts[0].status, 'sent');
        assert.equal(createdEmails.length, 1);
        assert.equal(createdEmails[0].direction, 'outgoing');
        assert.equal(createdEmails[0].folder, '已发送');
        assert.equal(createdEmails[0].replyTo, null);
        assert.equal(createdEmails[0].sentBy, 42);
        assert.equal(createdEmails[0].messageId, sendCalls[0].messageId);
        // Attachments resolved + closed both during preflight validation and during actual send
        assert.equal(closedBatches.length, 2);

        // Wait one macrotask so setImmediate preloader fires
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(preloadedIds, [createdEmails[0].id]);

        // Idempotent replay: must NOT send again and must NOT re-trigger preloader
        const replay = await freshReplyService.sendComposeAndPersist({
            accountId: 1,
            to: ['customer@example.com'],
            cc: ['lead@alpha.example.com'],
            bcc: ['audit@alpha.example.com'],
            subject: 'Proactive Follow-up',
            content: '<p>Hello from support</p>',
            isHtml: true,
            attachments: [{ filename: 'guide.pdf' }],
            actorUserId: 42,
            idempotencyKey,
        });
        assert.equal(replay.replay, true);
        assert.equal(sendCalls.length, 1);
        assert.equal(closedBatches.length, 3);
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(preloadedIds, [createdEmails[0].id]);

        // Send failure must still close trusted attachments in finally
        failNextSend = true;
        await assert.rejects(
            () => freshReplyService.sendComposeAndPersist({
                accountId: 1,
                to: ['customer@example.com'],
                subject: 'Will fail',
                content: '<p>Oops</p>',
                isHtml: true,
                attachments: [{ filename: 'fail.pdf' }],
                actorUserId: 42,
                idempotencyKey: '33333333-3333-4333-8333-333333333333',
            }),
            /SMTP rejected/,
        );
        assert.equal(closedBatches.length, 5);
    } finally {
        if (previousReply) require.cache[REPLY_SERVICE_PATH] = previousReply;
        else delete require.cache[REPLY_SERVICE_PATH];
        if (previousOutbound) require.cache[OUTBOUND_SERVICE_PATH] = previousOutbound;
        else delete require.cache[OUTBOUND_SERVICE_PATH];
        for (const restore of restores.reverse()) restore();
    }
});
