const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const REPLY_SERVICE_PATH = require.resolve('../services/replyService');
const MODELS_PATH = require.resolve('../models');
const EMAIL_SENDER_PATH = require.resolve('../services/emailSender');
const ATTACHMENT_SERVICE_PATH = require.resolve('../services/replyAttachmentService');
const PROCESSING_EVENTS_PATH = require.resolve('../utils/processingEvents');
const LIFECYCLE_SERVICE_PATH = require.resolve('../services/mailAccountLifecycleService');
const OUTBOUND_SERVICE_PATH = require.resolve('../services/outboundSendService');
const { AttachmentValidationError } = require('../services/replyAttachmentService');

function installModule(pathname, exports) {
    const previous = require.cache[pathname];
    require.cache[pathname] = { id: pathname, filename: pathname, loaded: true, exports };
    return () => {
        if (previous) require.cache[pathname] = previous;
        else delete require.cache[pathname];
    };
}

function loadReplyService({
    trustedAttachments,
    sendError,
    createError,
    attachmentService,
    contentValidationError,
    senderEmail = 'support@example.com',
} = {}) {
    const calls = {
        resolved: [],
        closed: [],
        validated: [],
        sent: [],
        created: [],
        updated: [],
    };
    const sentRecord = { id: 77, sentAt: new Date('2026-07-21T01:00:00Z') };
    const originalEmail = {
        id: 12,
        accountId: 3,
        from: 'customer@example.com',
        subject: 'Question',
        messageId: '<original@example.com>',
        update: async fields => calls.updated.push(fields),
    };
    const account = { id: 3, email: 'support@example.com' };
    const resolved = trustedAttachments || [];

    const restores = [
        installModule(MODELS_PATH, {
            Email: {
                create: async fields => {
                    calls.created.push(fields);
                    if (createError) throw createError;
                    return sentRecord;
                },
            },
            EmailTicket: { findAll: async () => [] },
            MailAccount: {
                findByPk: async () => ({ ...account, removedAt: null }),
            },
        }),
        installModule(EMAIL_SENDER_PATH, {
            validateReplyContent: async options => {
                calls.validated.push(options);
                if (contentValidationError) throw contentValidationError;
            },
            sendReply: async options => {
                calls.sent.push(options);
                if (sendError) throw sendError;
                return {
                    messageId: '<sent@example.com>',
                    response: 'queued',
                    persistedContent: '<p>Sanitized reply</p>',
                    senderEmail,
                };
            },
        }),
        installModule(ATTACHMENT_SERVICE_PATH, attachmentService || {
            resolveReplyAttachments: descriptors => {
                calls.resolved.push(descriptors);
                return resolved;
            },
            closeTrustedReplyAttachments: attachments => calls.closed.push(attachments),
        }),
        installModule(PROCESSING_EVENTS_PATH, {
            PROCESSING_EVENT_TYPES: { REPLY_SENT: 'reply_sent' },
            recordProcessingEvents: async () => [],
        }),
    ];

    // These services capture models at import time; reload them against this fixture.
    for (const pathname of [LIFECYCLE_SERVICE_PATH, OUTBOUND_SERVICE_PATH]) {
        const previous = require.cache[pathname];
        delete require.cache[pathname];
        restores.push(() => {
            if (previous) require.cache[pathname] = previous;
            else delete require.cache[pathname];
        });
    }
    delete require.cache[REPLY_SERVICE_PATH];
    const service = require(REPLY_SERVICE_PATH);
    return {
        account,
        calls,
        originalEmail,
        service,
        cleanup() {
            delete require.cache[REPLY_SERVICE_PATH];
            restores.reverse().forEach(restore => restore());
        },
    };
}

test('persists canonical attachment summaries after successful SMTP', async (t) => {
    const content = { destroy() {} };
    const trustedAttachments = [{
        filename: 'clip.mp4',
        content,
        storedPath: 'uploads/managed-clip.mp4',
        size: 20,
        contentType: 'video/mp4',
    }];
    const fixture = loadReplyService({ trustedAttachments });
    t.after(fixture.cleanup);
    const submitted = [{ filename: 'spoof.mp4', path: '/tmp/spoof.mp4', size: 1 }];

    await fixture.service.sendReplyAndPersist({
        originalEmail: fixture.originalEmail,
        account: fixture.account,
        content: 'Reply',
        attachments: submitted,
    });

    assert.deepEqual(fixture.calls.resolved, [submitted]);
    assert.equal(fixture.calls.sent[0].attachments, trustedAttachments);
    assert.equal(fixture.calls.created[0].hasAttachment, true);
    assert.equal(fixture.calls.created[0].body, '<p>Sanitized reply</p>');
    assert.deepEqual(fixture.calls.created[0].attachments, [{
        filename: 'clip.mp4',
        path: 'uploads/managed-clip.mp4',
        size: 20,
        contentType: 'video/mp4',
    }]);
    assert.deepEqual(fixture.calls.closed, [trustedAttachments]);
});

test('persists false and an empty attachment list for attachment-free replies', async (t) => {
    const fixture = loadReplyService();
    t.after(fixture.cleanup);

    await fixture.service.sendReplyAndPersist({
        originalEmail: fixture.originalEmail,
        account: fixture.account,
        content: 'Reply',
    });

    assert.equal(fixture.calls.created[0].hasAttachment, false);
    assert.deepEqual(fixture.calls.created[0].attachments, []);
    assert.deepEqual(fixture.calls.closed, [[]]);
});

test('persists the sender identity returned by the locked SMTP send', async (t) => {
    const fixture = loadReplyService({ senderEmail: 'rotated@example.com' });
    t.after(fixture.cleanup);

    await fixture.service.sendReplyAndPersist({
        originalEmail: fixture.originalEmail,
        account: fixture.account,
        content: 'Reply',
    });

    assert.equal(fixture.account.email, 'support@example.com');
    assert.equal(fixture.calls.created[0].from, 'rotated@example.com');
    assert.equal(fixture.calls.created[0].fromName, 'rotated');
});

test('reply BCC strings trim empty entries and preserve all recipients in SMTP and persistence', async (t) => {
    const fixture = loadReplyService();
    t.after(fixture.cleanup);

    await fixture.service.sendReplyAndPersist({
        originalEmail: fixture.originalEmail,
        account: fixture.account,
        content: 'Reply',
        bcc: ' audit@example.com, , hidden@example.com ',
        subject: '  Re: Updated question  ',
    });

    assert.deepEqual(fixture.calls.sent[0].bcc, ['audit@example.com', 'hidden@example.com']);
    assert.equal(fixture.calls.created[0].bcc, 'audit@example.com,hidden@example.com');
    assert.equal(fixture.calls.created[0].to, fixture.originalEmail.from);
    assert.equal(fixture.calls.sent[0].subject, 'Re: Updated question');
    assert.equal(fixture.calls.created[0].subject, 'Re: Updated question');
});

test('reply BCC arrays discard blank entries without losing a valid hidden recipient', async (t) => {
    const fixture = loadReplyService();
    t.after(fixture.cleanup);

    await fixture.service.sendReplyAndPersist({
        originalEmail: fixture.originalEmail,
        account: fixture.account,
        content: 'Reply',
        bcc: [' ', null, ' audit@example.com ', ''],
    });

    assert.deepEqual(fixture.calls.sent[0].bcc, ['audit@example.com']);
    assert.equal(fixture.calls.created[0].bcc, 'audit@example.com');
    assert.equal(fixture.calls.created[0].recipientInfoIncomplete, false);
});

test('persists sanitized HTML returned by the sender without scoped query tokens', async (t) => {
    const fixture = loadReplyService();
    t.after(fixture.cleanup);

    await fixture.service.sendReplyAndPersist({
        originalEmail: fixture.originalEmail,
        account: fixture.account,
        content: '<img src="/api/uploads/pic.png?access_token=secret-token">',
        isHtml: true,
    });

    assert.equal(fixture.calls.created[0].body, '<p>Sanitized reply</p>');
    assert.equal(fixture.calls.created[0].htmlBody, '<p>Sanitized reply</p>');
    assert.doesNotMatch(fixture.calls.created[0].body, /access_token|secret-token/);
});

test('closes trusted streams and creates no sent record when SMTP fails', async (t) => {
    const trustedAttachments = [{
        filename: 'clip.mp4',
        content: { destroy() {} },
        storedPath: 'uploads/managed-clip.mp4',
        size: 20,
        contentType: 'video/mp4',
    }];
    const fixture = loadReplyService({
        trustedAttachments,
        sendError: new Error('smtp unavailable'),
    });
    t.after(fixture.cleanup);

    await assert.rejects(() => fixture.service.sendReplyAndPersist({
        originalEmail: fixture.originalEmail,
        account: fixture.account,
        content: 'Reply',
        attachments: [{ filename: 'clip.mp4', path: 'uploads/managed-clip.mp4' }],
    }), /smtp unavailable/);

    assert.equal(fixture.calls.created.length, 0);
    assert.equal(fixture.calls.updated.length, 0);
    assert.deepEqual(fixture.calls.closed, [trustedAttachments]);
});

test('validates inline content before entering the send boundary', async (t) => {
    const validationError = new AttachmentValidationError('内联资源无效', 'INVALID_INLINE_IMAGE');
    const fixture = loadReplyService({ contentValidationError: validationError });
    t.after(fixture.cleanup);

    await assert.rejects(() => fixture.service.sendReplyAndPersist({
        originalEmail: fixture.originalEmail,
        account: fixture.account,
        content: '<img src="/api/uploads/invalid.png">',
        isHtml: true,
    }), error => error === validationError);

    assert.equal(fixture.calls.validated.length, 1);
    assert.equal(fixture.calls.sent.length, 0);
    assert.equal(fixture.calls.created.length, 0);
});

function makeFtypBox() {
    const buffer = Buffer.alloc(20);
    buffer.writeUInt32BE(20, 0);
    buffer.write('ftyp', 4, 4, 'ascii');
    buffer.write('isom', 8, 4, 'ascii');
    buffer.writeUInt32BE(0x200, 12);
    buffer.write('mp42', 16, 4, 'ascii');
    return buffer;
}

test('closes a real pinned fd stream when sent-record persistence fails', async (t) => {
    const realAttachmentService = require('../services/replyAttachmentService');
    const storedName = `${Date.now()}-${process.pid}-persistence-failure.mp4`;
    const uploadPath = path.join((process.env.MAIL_TEST_ROOT && process.env.MAIL_TEST_UPLOADS) || path.join(__dirname, '../uploads'), storedName);
    fs.writeFileSync(uploadPath, makeFtypBox());
    t.after(() => {
        try { fs.unlinkSync(uploadPath); } catch { /* already removed */ }
    });

    let resolvedAttachments;
    const attachmentService = {
        resolveReplyAttachments(descriptors) {
            resolvedAttachments = realAttachmentService.resolveReplyAttachments(descriptors);
            return resolvedAttachments;
        },
        closeTrustedReplyAttachments: realAttachmentService.closeTrustedReplyAttachments,
    };
    const fixture = loadReplyService({
        attachmentService,
        createError: new Error('database unavailable'),
    });
    t.after(fixture.cleanup);

    await assert.rejects(() => fixture.service.sendReplyAndPersist({
        originalEmail: fixture.originalEmail,
        account: fixture.account,
        content: 'Reply',
        attachments: [{ filename: 'clip.mp4', path: `uploads/${storedName}` }],
    }), /database unavailable/);

    assert.equal(resolvedAttachments.length, 1);
    const stream = resolvedAttachments[0].content;
    if (!stream.closed) await new Promise(resolve => stream.once('close', resolve));
    assert.equal(stream.destroyed, true);
    assert.equal(stream.closed, true);
});
