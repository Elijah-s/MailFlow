const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const nodemailer = require('nodemailer');

const models = require('../models');
const emailSender = require('../services/emailSender');
const { AttachmentValidationError } = require('../services/replyAttachmentService');

const UPLOADS_DIR = (process.env.MAIL_TEST_ROOT && process.env.MAIL_TEST_UPLOADS) || path.join(__dirname, '../uploads');

function makeFtypBox() {
    const buffer = Buffer.alloc(20);
    buffer.writeUInt32BE(20, 0);
    buffer.write('ftyp', 4, 4, 'ascii');
    buffer.write('isom', 8, 4, 'ascii');
    buffer.writeUInt32BE(0x200, 12);
    buffer.write('mp42', 16, 4, 'ascii');
    return buffer;
}

test('builds a no-path MP4 attachment that Nodemailer emits through stream transport', async () => {
    const payload = makeFtypBox();
    const content = Readable.from(payload);
    const mailOptions = emailSender.buildReplyMailOptions({
        account: { email: 'support@example.com' },
        originalEmail: {
            from: 'customer@example.com',
            fromName: 'Customer',
            subject: 'Question',
            body: 'Original body',
            messageId: '<original@example.com>',
            receivedAt: new Date('2026-07-21T00:00:00Z'),
        },
        content: 'Reply body',
        attachments: [{
            filename: 'clip.mp4',
            content,
            contentType: 'video/mp4',
        }],
    });

    assert.equal(mailOptions.attachments[0].content, content);
    assert.equal('path' in mailOptions.attachments[0], false);

    const transport = nodemailer.createTransport({
        streamTransport: true,
        buffer: true,
        newline: 'unix',
    });
    const info = await transport.sendMail(mailOptions);
    const mime = info.message.toString('utf8');

    assert.match(mime, /Content-Type: video\/mp4; name=clip\.mp4/i);
    assert.match(mime, /Content-Disposition: attachment; filename=clip\.mp4/i);
    assert.match(mime, new RegExp(payload.toString('base64')));
});

function createUpload(t, extension, content) {
    const name = `${Date.now()}-${process.pid}-${Math.random().toString(16).slice(2)}${extension}`;
    const filePath = path.join(UPLOADS_DIR, name);
    fs.writeFileSync(filePath, content);
    t.after(() => {
        try { fs.unlinkSync(filePath); } catch { /* already removed */ }
    });
    return name;
}

function baseMailOptions(content) {
    return {
        account: { email: 'support@example.com' },
        originalEmail: {
            from: 'customer@example.com',
            fromName: 'Customer',
            subject: 'Question',
            body: 'Original body',
            messageId: '<original@example.com>',
            receivedAt: new Date('2026-07-21T00:00:00Z'),
        },
        content,
        isHtml: true,
    };
}

test('converts a managed inline PNG with query token to a pinned CID stream', async (t) => {
    const payload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const storedName = createUpload(t, '.png', payload);
    const source = `/api/uploads/${storedName}?disposition=inline&access_token=secret-token`;
    const prepared = emailSender.prepareReplyMessage(baseMailOptions(`<p>Reply</p><img src="${source}">`));
    const { mailOptions } = prepared;

    assert.equal(mailOptions.attachments.length, 1);
    assert.equal(mailOptions.attachments[0].contentType, 'image/png');
    assert.equal(mailOptions.attachments[0].contentDisposition, 'inline');
    assert.equal('path' in mailOptions.attachments[0], false);
    assert.match(mailOptions.html, /src="cid:[a-f0-9]+"/);
    assert.doesNotMatch(mailOptions.html, /access_token|secret-token/);
    assert.doesNotMatch(prepared.sanitizedReplyContent, /access_token|secret-token/);
    assert.match(prepared.sanitizedReplyContent, /src="cid:[a-f0-9]+"/);

    const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
    const info = await transport.sendMail(mailOptions);
    const mime = info.message.toString('utf8');
    assert.match(mime, /Content-Type: image\/png/i);
    assert.match(mime, /Content-ID: <[a-f0-9]+>/i);
    assert.doesNotMatch(mime, /access_token|secret-token/);
});

test('rejects MP4 inline content while preserving ordinary external image URLs', (t) => {
    const storedName = createUpload(t, '.mp4', makeFtypBox());
    assert.throws(
        () => emailSender.buildReplyMailOptions(baseMailOptions(`<img src="/api/uploads/${storedName}">`)),
        error => error instanceof AttachmentValidationError && error.code === 'UNSUPPORTED_INLINE_IMAGE'
    );

    const externalSource = `https://cdn.example/uploads/${storedName}`;
    const external = emailSender.prepareReplyMessage(baseMailOptions(`<img src="${externalSource}">`));
    assert.match(external.sanitizedReplyContent, new RegExp(externalSource));
    assert.equal(external.mailOptions.attachments, undefined);
});

test('prevalidates managed inline content without opening an SMTP send', (t) => {
    const storedName = createUpload(t, '.mp4', makeFtypBox());
    assert.throws(
        () => emailSender.validateReplyContent({
            isHtml: true,
            content: `<img src="/api/uploads/${storedName}">`,
        }),
        error => error instanceof AttachmentValidationError && error.code === 'UNSUPPORTED_INLINE_IMAGE',
    );
});

test('safe SMTP errors do not retain provider text or a raw cause', () => {
    const rawError = Object.assign(new Error('provider response contains private detail'), {
        code: 'ETIMEDOUT',
    });
    const safeError = emailSender._internal.createSafeSmtpError(rawError, 'reply');

    assert.equal(safeError.cause, undefined);
    assert.equal(safeError.smtpErrorCode, 'ETIMEDOUT');
    assert.doesNotMatch(JSON.stringify(safeError), /provider response contains private detail/);
});

test('ambiguous connection failures are never classified as safe to retry', () => {
    assert.equal(emailSender._internal.inferSmtpOutcome({ code: 'ECONNECTION' }), 'unknown');
    assert.equal(
        emailSender._internal.inferSmtpOutcome({ code: 'ECONNECTION', command: 'DATA' }),
        'unknown',
    );
    assert.equal(
        emailSender._internal.inferSmtpOutcome({ code: 'ECONNECTION', command: 'CONN' }),
        'rejected_before_acceptance',
    );
    assert.equal(emailSender._internal.inferSmtpOutcome({ code: 'ECONNREFUSED' }), 'rejected_before_acceptance');
    assert.equal(emailSender._internal.inferSmtpOutcome({ code: 'ENOTFOUND' }), 'rejected_before_acceptance');
});

test('SMTP pool reuses matching credentials and closes stale transporters', (t) => {
    const originalCreateTransport = nodemailer.createTransport;
    const created = [];
    nodemailer.createTransport = () => {
        const transporter = {
            closeCalls: 0,
            close() {
                this.closeCalls += 1;
            },
            on() {},
        };
        created.push(transporter);
        return transporter;
    };
    t.after(() => {
        emailSender._internal.transporterPool.clear();
        nodemailer.createTransport = originalCreateTransport;
    });

    const account = {
        id: 7,
        smtpHost: 'smtp.example.com',
        smtpPort: 465,
        username: 'support@example.com',
        password: 'first-secret',
    };
    const first = emailSender._internal.getPooledTransporter(account);
    const reused = emailSender._internal.getPooledTransporter({ ...account });
    const replacement = emailSender._internal.getPooledTransporter({
        ...account,
        password: 'second-secret',
    });

    assert.equal(reused, first);
    assert.notEqual(replacement, first);
    assert.equal(first.closeCalls, 1);
    assert.equal(created.length, 2);
    assert.equal(emailSender.evictPooledTransporter(account.id), true);
    assert.equal(replacement.closeCalls, 1);
    assert.equal(emailSender.evictPooledTransporter(account.id), false);
});

test('reply and forward use the sender identity from the locked account snapshot', async (t) => {
    const originalCreateTransport = nodemailer.createTransport;
    const originalFindByPk = models.MailAccount.findByPk;
    const originalGetDialect = models.sourceMutationSequelize.getDialect;
    const sentOptions = [];
    const staleAccount = {
        id: 701,
        email: 'old@example.com',
        smtpHost: '1.1.1.1',
        smtpPort: 465,
        username: 'old@example.com',
        password: 'old-secret',
    };
    const operationalAccount = {
        ...staleAccount,
        email: 'rotated@example.com',
        smtpHost: '1.0.0.1',
        username: 'rotated@example.com',
        password: 'new-secret',
        removedAt: null,
    };
    const originalEmail = {
        from: 'customer@example.com',
        fromName: 'Customer',
        to: staleAccount.email,
        subject: 'Question',
        body: 'Original body',
        messageId: '<original@example.com>',
        receivedAt: new Date('2026-07-21T00:00:00Z'),
    };

    nodemailer.createTransport = options => {
        assert.equal(options.host, operationalAccount.smtpHost);
        assert.equal(options.auth.user, operationalAccount.username);
        assert.equal(options.auth.pass, operationalAccount.password);
        return {
            on() {},
            close() {},
            async sendMail(mailOptions) {
                sentOptions.push(mailOptions);
                return {
                    messageId: `<sent-${sentOptions.length}@example.com>`,
                    response: 'queued',
                };
            },
        };
    };
    models.sourceMutationSequelize.getDialect = () => 'sqlite';
    models.MailAccount.findByPk = async () => operationalAccount;
    t.after(() => {
        emailSender.evictPooledTransporter(staleAccount.id);
        nodemailer.createTransport = originalCreateTransport;
        models.MailAccount.findByPk = originalFindByPk;
        models.sourceMutationSequelize.getDialect = originalGetDialect;
    });

    const replyResult = await emailSender.sendReply({
        account: staleAccount,
        originalEmail,
        content: 'Reply',
        messageId: '<stable-reply@mailflow.local>',
    });
    const forwardResult = await emailSender.sendForward({
        account: staleAccount,
        originalEmail,
        to: 'other@example.com',
    });

    assert.equal(replyResult.senderEmail, operationalAccount.email);
    assert.equal(forwardResult.senderEmail, operationalAccount.email);
    assert.equal(sentOptions[0].messageId, '<stable-reply@mailflow.local>');
    assert.deepEqual(sentOptions.map(options => options.from), [
        { name: 'rotated', address: operationalAccount.email },
        { name: 'rotated', address: operationalAccount.email },
    ]);
});
