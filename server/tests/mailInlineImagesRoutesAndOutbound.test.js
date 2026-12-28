'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const sharp = require('sharp');

const models = require('../models');
const uploadRouter = require('../routes/upload');
const emailSender = require('../services/emailSender');
const {
    SCOPED_ACCESS_PURPOSES,
    issueScopedAccessToken,
} = require('../services/scopedAccessTokens');
const { writeImmutableObject } = require('../services/mailInlineImageStore');
const { InlineImageOutboundError } = require('../services/mailInlineImageHtml');
const { buildRequestFingerprint } = require('../services/outboundSendService');
const { createImapFixture } = require('./helpers/imapSyncModules');

async function makePngBuffer(r = 100, g = 150, b = 200) {
    return sharp({
        create: { width: 10, height: 10, channels: 4, background: { r, g, b, alpha: 1 } },
    }).png().toBuffer();
}

function makeRes() {
    const res = {
        statusCode: 200,
        headers: {},
        body: null,
        headersSent: false,
        chunks: [],
        ended: false,
        status(code) { this.statusCode = code; return this; },
        setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
        json(payload) { this.body = payload; this.headersSent = true; this.ended = true; return this; },
        write(chunk) { this.chunks.push(Buffer.from(chunk)); return true; },
        end(chunk) { if (chunk) this.chunks.push(Buffer.from(chunk)); this.headersSent = true; this.ended = true; },
        on() { return this; },
        once() { return this; },
        emit() { return true; },
        removeListener() { return this; },
    };
    return res;
}

test('GET /api/uploads/mail-inline/:refId enforces UUID, auth, email-binding, operational account, and ZERO htmlBody reads', async (t) => {
    const tmpUploads = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'inline-route-test-')));
    const prevUploadsRoot = process.env.MAIL_INLINE_UPLOADS_ROOT;
    process.env.MAIL_INLINE_UPLOADS_ROOT = tmpUploads;

    const png = await makePngBuffer();
    const stored = await writeImmutableObject(png, { ext: 'png', uploadsRoot: tmpUploads });
    const refId = crypto.randomUUID();
    const emailId = 501;

    const origUserFind = models.User.findByPk;
    const origRefFind = models.EmailInlineImageRef.findByPk;
    const origEmailFind = models.Email.findByPk;
    const authService = require('../authorization/authorizationService');
    const origAuthSnap = authService.getAuthorizationSnapshot;

    let refLookupCalls = 0;
    let emailSelectAttributes = null;
    let emailAccountRemoved = false;
    let userHasEmailView = true;

    models.User.findByPk = async (id) => ({
        id,
        username: 'agent1',
        displayName: 'Agent 1',
        role: 'agent',
        isActive: true,
    });
    authService.getAuthorizationSnapshot = async () => ({
        state: 'ready',
        effectivePermissionKeys: userHasEmailView ? ['email:view'] : [],
        isRoot: false,
    });
    models.EmailInlineImageRef.findByPk = async (id) => {
        refLookupCalls += 1;
        if (id !== refId) return null;
        return {
            refId,
            emailId,
            storageVersion: 1,
            sha256: stored.sha256,
            mimeType: 'image/png',
            ext: 'png',
            sizeBytes: stored.sizeBytes,
        };
    };
    models.Email.findByPk = async (id, opts) => {
        emailSelectAttributes = opts?.attributes;
        if (emailAccountRemoved || id !== emailId) return null;
        return { id: emailId, accountId: 1 };
    };

    t.after(() => {
        if (prevUploadsRoot === undefined) delete process.env.MAIL_INLINE_UPLOADS_ROOT;
        else process.env.MAIL_INLINE_UPLOADS_ROOT = prevUploadsRoot;
        models.User.findByPk = origUserFind;
        models.EmailInlineImageRef.findByPk = origRefFind;
        models.Email.findByPk = origEmailFind;
        authService.getAuthorizationSnapshot = origAuthSnap;
        fs.rmSync(tmpUploads, { recursive: true, force: true });
    });

    const handler = uploadRouter._internal.handleMailInlineImageRequest;

    // 1. Invalid refId -> 400 without DB lookup
    const rBad = makeRes();
    await handler({ params: { refId: '../etc/passwd' }, query: {}, headers: {} }, rBad);
    assert.equal(rBad.statusCode, 400);
    assert.equal(refLookupCalls, 0);

    // 2. Invalid token -> 401 BEFORE ref lookup (no existence oracle!)
    const rUnauth = makeRes();
    await handler({ params: { refId }, query: { access_token: 'invalid.jwt.token' }, headers: {} }, rUnauth);
    assert.equal(rUnauth.statusCode, 401);
    assert.equal(refLookupCalls, 0);

    // 3. Cross-email token (emailId 999 requesting ref of emailId 501) -> 403
    const wrongEmailToken = issueScopedAccessToken({ id: 7, username: 'agent1' }, {
        purpose: SCOPED_ACCESS_PURPOSES.MAIL_INLINE_IMAGE,
        resource: '999',
        expiresIn: '10m',
    });
    const rCross = makeRes();
    await handler({ params: { refId }, query: { access_token: wrongEmailToken }, headers: {} }, rCross);
    assert.equal(rCross.statusCode, 403);

    // 4. User without email:view -> 403
    userHasEmailView = false;
    const validToken = issueScopedAccessToken({ id: 7, username: 'agent1' }, {
        purpose: SCOPED_ACCESS_PURPOSES.MAIL_INLINE_IMAGE,
        resource: String(emailId),
        expiresIn: '10m',
    });
    const rNoPerm = makeRes();
    await handler({ params: { refId }, query: { access_token: validToken }, headers: {} }, rNoPerm);
    assert.equal(rNoPerm.statusCode, 403);
    userHasEmailView = true;

    // 5. Removed mail account -> 404
    emailAccountRemoved = true;
    const rRemoved = makeRes();
    await handler({ params: { refId }, query: { access_token: validToken }, headers: {} }, rRemoved);
    assert.equal(rRemoved.statusCode, 404);
    emailAccountRemoved = false;

    // 6. Valid access -> streams exact PNG bytes with strict headers AND NEVER reads htmlBody
    const chunks = [];
    const rOk = {
        statusCode: 200,
        headers: {},
        headersSent: false,
        status(code) { this.statusCode = code; return this; },
        setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
        json(payload) { this.body = payload; },
    };
    const { PassThrough } = require('node:stream');
    const pt = new PassThrough();
    Object.assign(pt, rOk);
    const done = new Promise((resolve, reject) => {
        pt.on('data', (c) => chunks.push(c));
        pt.on('end', resolve);
        pt.on('error', reject);
    });
    await handler({ params: { refId }, query: { access_token: validToken }, headers: {} }, pt);
    await done;

    assert.equal(pt.statusCode, 200);
    assert.equal(pt.headers['content-type'], 'image/png');
    assert.equal(pt.headers['x-content-type-options'], 'nosniff');
    assert.equal(pt.headers['content-security-policy'], "default-src 'none'; sandbox");
    assert.equal(pt.headers['cache-control'], 'private, no-store');
    assert.deepEqual(Buffer.concat(chunks), png);
    assert.deepEqual(emailSelectAttributes, ['id', 'accountId']);
    assert.equal(emailSelectAttributes.includes('htmlBody'), false);
});

test('async IMAP dedup compares migrated email against raw incoming data URI using EmailInlineImageRefs', async () => {
    const pngA = await makePngBuffer(255, 0, 0);
    const pngB = await makePngBuffer(0, 0, 255);
    const shaA = crypto.createHash('sha256').update(pngA).digest('hex');
    const refIdA = crypto.randomUUID();

    const refQueries = [];
    const { service } = createImapFixture({
        models: {
            EmailInlineImageRef: {
                findAll: async (query) => {
                    refQueries.push(query);
                    return [{ refId: refIdA, sha256: shaA }];
                },
            },
        },
    });

    const base = {
        accountId: 4,
        folder: 'INBOX',
        direction: 'incoming',
        from: 'customer@example.com',
        to: 'support@example.com',
        cc: null,
        bcc: null,
        subject: 'Screenshot',
        body: 'See image',
        receivedAt: new Date('2026-12-17T10:00:00Z'),
        hasAttachment: false,
        attachments: [],
    };
    const existingMigrated = {
        ...base,
        id: 88,
        messageId: '<msg-88@example.com>',
        htmlBody: `<p>See image</p><img src="/api/uploads/mail-inline/${refIdA}">`,
    };
    const incomingSameImage = {
        ...base,
        rfcMessageId: '<msg-88@example.com>',
        messageId: '<msg-88@example.com>',
        htmlBody: `<p>See image</p><img src="data:image/png;base64,${pngA.toString('base64')}">`,
        rawHtmlBody: `<p>See image</p><img src="data:image/png;base64,${pngA.toString('base64')}">`,
    };
    const incomingDifferentImage = {
        ...base,
        rfcMessageId: '<msg-88@example.com>',
        messageId: '<msg-88@example.com>',
        htmlBody: `<p>See image</p><img src="data:image/png;base64,${pngB.toString('base64')}">`,
        rawHtmlBody: `<p>See image</p><img src="data:image/png;base64,${pngB.toString('base64')}">`,
    };

    const tx = { id: 'tx-1' };
    assert.equal(await service.isStrictParsedMessageMatch(existingMigrated, incomingSameImage, { transaction: tx }), true);
    assert.equal(refQueries[0].transaction, tx);
    assert.equal(await service.isStrictParsedMessageMatch(existingMigrated, incomingDifferentImage, { transaction: tx }), false);
});

test('Forward v2 builds wire cid: + independent persisted HTML (both write-flag OFF and ON), escapes headers, and blocks cross-email IDOR & >30MiB MIME', async (t) => {
    const tmpUploads = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'inline-outbound-test-')));
    const prevUploadsRoot = process.env.MAIL_INLINE_UPLOADS_ROOT;
    const prevWriteFlag = process.env.MAIL_INLINE_IMAGE_WRITE_ENABLED;
    process.env.MAIL_INLINE_UPLOADS_ROOT = tmpUploads;

    const png = await makePngBuffer(10, 200, 120);
    const stored = await writeImmutableObject(png, { ext: 'png', uploadsRoot: tmpUploads });
    const origRefId = crypto.randomUUID();
    const otherEmailRefId = crypto.randomUUID();

    const origRefFindOne = models.EmailInlineImageRef.findOne;
    models.EmailInlineImageRef.findOne = async ({ where }) => {
        if (where.refId === origRefId && where.emailId === 42) {
            return {
                refId: origRefId,
                emailId: 42,
                storageVersion: 1,
                sha256: stored.sha256,
                mimeType: 'image/png',
                ext: 'png',
                sizeBytes: stored.sizeBytes,
                width: 10,
                height: 10,
            };
        }
        return null;
    };

    t.after(() => {
        if (prevUploadsRoot === undefined) delete process.env.MAIL_INLINE_UPLOADS_ROOT;
        else process.env.MAIL_INLINE_UPLOADS_ROOT = prevUploadsRoot;
        if (prevWriteFlag === undefined) delete process.env.MAIL_INLINE_IMAGE_WRITE_ENABLED;
        else process.env.MAIL_INLINE_IMAGE_WRITE_ENABLED = prevWriteFlag;
        models.EmailInlineImageRef.findOne = origRefFindOne;
        fs.rmSync(tmpUploads, { recursive: true, force: true });
    });

    const originalEmail = {
        id: 42,
        from: 'evil@example.com',
        fromName: '<b>Evil</b><script>alert(1)</script>',
        to: 'support@example.com',
        subject: 'Sub <img src=x onerror=alert(1)>',
        body: 'Plain <script>x</script>',
        htmlBody: `<p>Customer screenshot:</p><img src="/api/uploads/mail-inline/${origRefId}">`,
        receivedAt: new Date('2026-12-17T10:00:00Z'),
        attachments: [],
    };
    const account = { id: 1, email: 'support@example.com' };

    // 1. Write-flag OFF: wire uses cid:, local persistedContent uses full lossless forwarded HTML with verified data: URI (NEVER cid:, NEVER origRefId!)
    process.env.MAIL_INLINE_IMAGE_WRITE_ENABLED = 'false';
    const fwdOff = await emailSender.prepareForwardMessageAsync({
        account,
        originalEmail,
        to: 'colleague@example.com',
        message: '<p>Please check</p>',
        forwardVersion: 2,
        actorUserId: 9,
    });
    assert.match(fwdOff.mailOptions.html, /src="cid:inline-[a-f0-9]+"/);
    assert.equal(fwdOff.mailOptions.attachments.length, 1);
    assert.deepEqual(fwdOff.mailOptions.attachments[0].content, png);
    // Escaped headers!
    assert.ok(fwdOff.mailOptions.html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.equal(fwdOff.mailOptions.html.includes('<script>'), false);
    // Persisted HTML: full lossless forward, data: URI, zero cid:, zero origRefId!
    assert.ok(fwdOff.persistedContent.includes('Please check'));
    assert.ok(fwdOff.persistedContent.includes('Customer screenshot:'));
    assert.ok(fwdOff.persistedContent.includes(`data:image/png;base64,${png.toString('base64')}`));
    assert.equal(fwdOff.persistedContent.includes('cid:'), false);
    assert.equal(fwdOff.persistedContent.includes(origRefId), false);
    assert.deepEqual(fwdOff.persistedInlineImageRefs, []);

    // 2. Write-flag ON: persistedContent gets a BRAND-NEW independent refId (not origRefId!)
    process.env.MAIL_INLINE_IMAGE_WRITE_ENABLED = 'true';
    const fwdOn = await emailSender.prepareForwardMessageAsync({
        account,
        originalEmail,
        to: 'colleague@example.com',
        message: '<p>Please check</p>',
        forwardVersion: 2,
        actorUserId: 9,
    });
    assert.equal(fwdOn.persistedInlineImageRefs.length, 1);
    const newRefId = fwdOn.persistedInlineImageRefs[0].refId;
    assert.notEqual(newRefId, origRefId);
    assert.equal(fwdOn.persistedInlineImageRefs[0].sha256, stored.sha256);
    assert.ok(fwdOn.persistedContent.includes(`/api/uploads/mail-inline/${newRefId}`));
    assert.equal(fwdOn.persistedContent.includes(origRefId), false);

    // 3. Cross-email IDOR in user cover note MUST fail 403 rejected_before_acceptance
    await assert.rejects(
        () => emailSender.prepareForwardMessageAsync({
            account,
            originalEmail,
            to: 'colleague@example.com',
            message: `<img src="/api/uploads/mail-inline/${otherEmailRefId}">`,
            forwardVersion: 2,
            actorUserId: 9,
        }),
        (err) => err instanceof InlineImageOutboundError
            && err.status === 403
            && err.outboundOutcome === 'rejected_before_acceptance',
    );

    // 4. Quoted originalEmail HTML referencing unowned flat /api/uploads/ file MUST fail 403
    await assert.rejects(
        () => emailSender.prepareForwardMessageAsync({
            account,
            originalEmail: {
                ...originalEmail,
                htmlBody: '<img src="/api/uploads/other-users-secret.png">',
            },
            to: 'colleague@example.com',
            message: '',
            forwardVersion: 2,
            actorUserId: 9,
        }),
        (err) => err instanceof InlineImageOutboundError && err.status === 403,
    );

    // 5. >30 MiB RFC 2045 MIME budget rejects with 413 rejected_before_acceptance
    await assert.rejects(
        () => emailSender.prepareComposeMessageAsync({
            account,
            to: ['a@example.com'],
            subject: 'Too big',
            content: '<p>Hi</p>',
            isHtml: true,
            attachments: [{ filename: 'huge.bin', content: Buffer.alloc(0), size: 24 * 1024 * 1024, contentType: 'application/octet-stream' }],
        }),
        (err) => err instanceof InlineImageOutboundError
            && err.status === 413
            && err.code === 'OUTBOUND_MIME_TOO_LARGE'
            && err.outboundOutcome === 'rejected_before_acceptance',
    );

    // 6. Distinct fingerprints for Forward v1 vs Forward v2
    const fpV1 = buildRequestFingerprint({
        operationType: 'forward',
        actorUserId: 9,
        accountId: 1,
        sourceEmailId: 42,
        recipients: { to: 'colleague@example.com' },
        subject: 'Fwd: Sub',
        isHtml: true,
        content: '<p>note</p>',
        attachments: [],
        forwardVersion: 1,
    });
    const fpV2 = buildRequestFingerprint({
        operationType: 'forward',
        actorUserId: 9,
        accountId: 1,
        sourceEmailId: 42,
        recipients: { to: 'colleague@example.com' },
        subject: 'Fwd: Sub',
        isHtml: true,
        content: '<p>note</p>',
        attachments: [],
        forwardVersion: 2,
    });
    assert.notEqual(fpV1, fpV2);
});

test('P1-6 & P2-1: Forward v2 converts legacy Data URI and mixed emails to real Nodemailer CID MIME parts and rejects swapped flat uploads', async (t) => {
    const nodemailer = require('nodemailer');
    const tmpUploads = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'inline-legacy-fwd-')));
    const prevUploadsRoot = process.env.MAIL_INLINE_UPLOADS_ROOT;
    const prevWriteFlag = process.env.MAIL_INLINE_IMAGE_WRITE_ENABLED;
    process.env.MAIL_INLINE_UPLOADS_ROOT = tmpUploads;

    const png = await makePngBuffer(220, 40, 40);
    const jpg = await sharp({
        create: { width: 12, height: 10, channels: 3, background: { r: 20, g: 140, b: 220 } },
    }).jpeg().toBuffer();
    const storedPng = await writeImmutableObject(png, { ext: 'png', uploadsRoot: tmpUploads });
    const migratedRefId = crypto.randomUUID();

    const origRefFindOne = models.EmailInlineImageRef.findOne;
    const origUploadedFind = models.UploadedMediaRecord.findByPk;
    models.EmailInlineImageRef.findOne = async ({ where }) => {
        if (where.refId === migratedRefId && where.emailId === 700) {
            return {
                refId: migratedRefId,
                emailId: 700,
                storageVersion: 1,
                sha256: storedPng.sha256,
                mimeType: 'image/png',
                ext: 'png',
                sizeBytes: storedPng.sizeBytes,
                width: 10,
                height: 10,
            };
        }
        return null;
    };

    // Create a flat upload file whose on-disk bytes do NOT match UploadedMediaRecord sha256 (P2-1)
    const flatUploadsDir = (process.env.MAIL_TEST_ROOT && process.env.MAIL_TEST_UPLOADS) || path.join(__dirname, '../uploads');
    const swappedName = `test-swapped-${Date.now()}-${process.pid}.png`;
    fs.writeFileSync(path.join(flatUploadsDir, swappedName), png);
    models.UploadedMediaRecord.findByPk = async (name) => {
        if (name === swappedName) {
            return {
                storedName: swappedName,
                uploadedByUserId: 9,
                kind: 'image',
                sha256: 'f'.repeat(64), // mismatched hash!
                mimeType: 'image/png',
                sizeBytes: png.length,
            };
        }
        return null;
    };

    t.after(() => {
        if (prevUploadsRoot === undefined) delete process.env.MAIL_INLINE_UPLOADS_ROOT;
        else process.env.MAIL_INLINE_UPLOADS_ROOT = prevUploadsRoot;
        if (prevWriteFlag === undefined) delete process.env.MAIL_INLINE_IMAGE_WRITE_ENABLED;
        else process.env.MAIL_INLINE_IMAGE_WRITE_ENABLED = prevWriteFlag;
        models.EmailInlineImageRef.findOne = origRefFindOne;
        models.UploadedMediaRecord.findByPk = origUploadedFind;
        try { fs.unlinkSync(path.join(flatUploadsDir, swappedName)); } catch { /* ignore */ }
        fs.rmSync(tmpUploads, { recursive: true, force: true });
    });

    const account = { id: 1, email: 'support@example.com' };
    const mixedEmail = {
        id: 700,
        from: 'customer@example.com',
        fromName: 'Customer',
        to: 'support@example.com',
        subject: 'Mixed Legacy + Migrated',
        htmlBody: `<p>Mixed</p><img src="data:image/jpeg;base64,${jpg.toString('base64')}"><img src="/api/uploads/mail-inline/${migratedRefId}"><img src="data:image/png;base64,${png.toString('base64')}">`,
        receivedAt: new Date('2026-12-17T10:00:00Z'),
        attachments: [],
    };

    // 1. Write-flag OFF: both Data URI and migrated ref convert to CID (deduplicated: 2 unique attachments, NOT 3!), ZERO data:image on wire!
    process.env.MAIL_INLINE_IMAGE_WRITE_ENABLED = 'false';
    const fwdMixedOff = await emailSender.prepareForwardMessageAsync({
        account,
        originalEmail: mixedEmail,
        to: 'peer@example.com',
        message: '<p>FYI</p>',
        forwardVersion: 2,
        actorUserId: 9,
    });
    assert.equal(fwdMixedOff.mailOptions.attachments.length, 2);
    assert.equal(fwdMixedOff.mailOptions.html.includes('data:image/'), false);
    assert.equal(fwdMixedOff.mailOptions.html.includes('/api/uploads/'), false);
    assert.equal(fwdMixedOff.persistedContent.includes('cid:'), false);
    assert.ok(fwdMixedOff.persistedContent.includes(`data:image/jpeg;base64,${jpg.toString('base64')}`));
    assert.ok(fwdMixedOff.persistedContent.includes(`data:image/png;base64,${png.toString('base64')}`));

    // Emit real RFC MIME via Nodemailer streamTransport and verify CID parts on wire
    const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
    const mimeInfo = await transport.sendMail(fwdMixedOff.mailOptions);
    const mimeText = mimeInfo.message.toString('utf8');
    assert.match(mimeText, /Content-ID: <inline-[a-f0-9]+>/i);
    assert.equal(mimeText.includes('data:image/'), false);

    // 2. Write-flag ON: persistedContent uses 2 brand-new independent refIds (none equal migratedRefId)
    process.env.MAIL_INLINE_IMAGE_WRITE_ENABLED = 'true';
    const fwdMixedOn = await emailSender.prepareForwardMessageAsync({
        account,
        originalEmail: mixedEmail,
        to: 'peer@example.com',
        message: '<p>FYI</p>',
        forwardVersion: 2,
        actorUserId: 9,
    });
    assert.equal(fwdMixedOn.persistedInlineImageRefs.length, 2);
    assert.ok(fwdMixedOn.persistedInlineImageRefs.every((r) => r.refId !== migratedRefId));
    assert.equal(fwdMixedOn.persistedContent.includes('data:image/'), false);

    // 3. P2-1: Swapped flat upload file rejected with 403 UPLOAD_PROVENANCE_CONTENT_MISMATCH
    await assert.rejects(
        () => emailSender.prepareComposeMessageAsync({
            account,
            to: ['a@example.com'],
            subject: 'Swapped file',
            content: `<img src="/api/uploads/${swappedName}">`,
            isHtml: true,
            actorUserId: 9,
        }),
        (err) => err instanceof InlineImageOutboundError
            && err.status === 403
            && err.code === 'UPLOAD_PROVENANCE_CONTENT_MISMATCH',
    );
});

test('P1-3: flat upload provenance rejects orphaned NULL-owner and missing-integrity records while allowing source email attachments', async (t) => {
    const png = await makePngBuffer(12, 180, 90);
    const pngSha = crypto.createHash('sha256').update(png).digest('hex');
    const flatUploadsDir = (process.env.MAIL_TEST_ROOT && process.env.MAIL_TEST_UPLOADS) || path.join(__dirname, '../uploads');
    const orphanName = `test-orphan-${Date.now()}-${process.pid}.png`;
    const noHashName = `test-nohash-${Date.now()}-${process.pid}.png`;
    const sourceAttName = `test-source-att-${Date.now()}-${process.pid}.png`;
    fs.writeFileSync(path.join(flatUploadsDir, orphanName), png);
    fs.writeFileSync(path.join(flatUploadsDir, noHashName), png);
    fs.writeFileSync(path.join(flatUploadsDir, sourceAttName), png);

    const origUploadedFind = models.UploadedMediaRecord.findByPk;
    models.UploadedMediaRecord.findByPk = async (name) => {
        if (name === orphanName) {
            return {
                storedName: orphanName,
                uploadedByUserId: null, // deleted user -> ON DELETE SET NULL
                kind: 'image',
                sha256: pngSha,
                mimeType: 'image/png',
                sizeBytes: png.length,
            };
        }
        if (name === noHashName) {
            return {
                storedName: noHashName,
                uploadedByUserId: 9,
                kind: 'image',
                sha256: null,
                mimeType: 'image/png',
                sizeBytes: 0,
            };
        }
        return null;
    };

    t.after(() => {
        models.UploadedMediaRecord.findByPk = origUploadedFind;
        for (const f of [orphanName, noHashName, sourceAttName]) {
            try { fs.unlinkSync(path.join(flatUploadsDir, f)); } catch { /* ignore */ }
        }
    });

    const account = { id: 1, email: 'support@example.com' };

    // 1. Orphaned upload (uploadedByUserId = NULL) MUST be rejected even with matching sha256/size
    await assert.rejects(
        () => emailSender.prepareComposeMessageAsync({
            account,
            to: ['a@example.com'],
            subject: 'Orphaned upload',
            content: `<img src="/api/uploads/${orphanName}">`,
            isHtml: true,
            actorUserId: 9,
        }),
        (err) => err instanceof InlineImageOutboundError
            && err.status === 403
            && err.code === 'UPLOAD_PROVENANCE_DENIED'
            && err.details?.reason === 'upload_provenance_owner_missing',
    );

    // 2. Upload record missing sha256 / sizeBytes MUST be rejected
    await assert.rejects(
        () => emailSender.prepareComposeMessageAsync({
            account,
            to: ['a@example.com'],
            subject: 'Incomplete provenance record',
            content: `<img src="/api/uploads/${noHashName}">`,
            isHtml: true,
            actorUserId: 9,
        }),
        (err) => err instanceof InlineImageOutboundError
            && err.status === 403
            && err.code === 'UPLOAD_PROVENANCE_DENIED'
            && err.details?.reason === 'upload_provenance_integrity_missing',
    );

    // 3. Original email's own attachment continues to work via its independent source_email_attachment path
    const fwdSourceAtt = await emailSender.prepareForwardMessageAsync({
        account,
        originalEmail: {
            id: 701,
            from: 'customer@example.com',
            to: 'support@example.com',
            subject: 'Has attachment image',
            htmlBody: `<p>Pic</p><img src="/api/uploads/${sourceAttName}">`,
            receivedAt: new Date('2026-12-17T10:00:00Z'),
            attachments: [{ filename: 'pic.png', path: `/api/uploads/${sourceAttName}` }],
        },
        to: 'peer@example.com',
        message: '<p>See pic</p>',
        forwardVersion: 2,
        actorUserId: 9,
    });
    assert.equal(fwdSourceAtt.mailOptions.attachments.length, 1);
    assert.equal(fwdSourceAtt.mailOptions.html.includes('/api/uploads/'), false);
});

test('quoted_original strips truncated/corrupt data URIs on reply & forward while preserving valid images, user_composed strictness, transient failures, and ref ownership', async (t) => {
    const { resolveHtmlFragmentForOutbound } = require('../services/outboundInlineImageService');
    const tmpUploads = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'inline-quoted-corrupt-')));
    const prevUploadsRoot = process.env.MAIL_INLINE_UPLOADS_ROOT;
    process.env.MAIL_INLINE_UPLOADS_ROOT = tmpUploads;

    const validPng = await makePngBuffer(20, 120, 220);
    const validPng2 = await makePngBuffer(220, 80, 40);
    const stored = await writeImmutableObject(validPng2, { ext: 'png', uploadsRoot: tmpUploads });
    const ownRefId = crypto.randomUUID();
    const foreignRefId = crypto.randomUUID();

    const origRefFindOne = models.EmailInlineImageRef.findOne;
    models.EmailInlineImageRef.findOne = async ({ where }) => {
        if (where?.refId === ownRefId && where?.emailId === 87476) {
            return {
                refId: ownRefId,
                emailId: 87476,
                storageVersion: 1,
                sha256: stored.sha256,
                mimeType: 'image/png',
                ext: 'png',
                sizeBytes: stored.sizeBytes,
            };
        }
        return null;
    };

    t.after(() => {
        if (prevUploadsRoot === undefined) delete process.env.MAIL_INLINE_UPLOADS_ROOT;
        else process.env.MAIL_INLINE_UPLOADS_ROOT = prevUploadsRoot;
        models.EmailInlineImageRef.findOne = origRefFindOne;
        fs.rmSync(tmpUploads, { recursive: true, force: true });
    });

    // Outlook 2083-byte URL truncation: 22-byte prefix + 2061 base64 chars (mod4=1)
    const truncatedBase64 = 'A'.repeat(2061);
    const truncatedDataUri = `data:image/png;base64,${truncatedBase64}`;
    // Syntactically valid base64, but invalid PNG bytes
    const corruptPngDataUri = `data:image/png;base64,${Buffer.from('not-a-valid-png-image').toString('base64')}`;
    const validDataUri = `data:image/png;base64,${validPng.toString('base64')}`;

    const account = { id: 1, email: 'support@example.com' };
    const originalEmail = {
        id: 87476,
        from: 'customer@example.de',
        to: 'support@example.com',
        subject: 'AW: AW: failed voice replacement',
        messageId: '<orig-87476@example.de>',
        receivedAt: new Date('2026-12-18T23:38:29Z'),
        htmlBody: [
            '<p>Customer history</p>',
            `<img alt="logo"src="${truncatedDataUri}"width="120">`,
            `<img src="${corruptPngDataUri}" alt="broken">`,
            `<img src="${validDataUri}" alt="valid-inline">`,
            `<img src="/api/uploads/mail-inline/${ownRefId}" alt="valid-ref">`,
        ].join(''),
    };

    // 1. Reply succeeds: broken data URIs stripped cleanly, valid images remain as cid attachments
    const replyPrepared = await emailSender.prepareReplyMessageAsync({
        account,
        originalEmail,
        content: '<p>Mit freundlichen Grüßen</p>',
        isHtml: true,
        actorUserId: 7,
    });
    assert.equal(replyPrepared.mailOptions.attachments.length, 2);
    assert.equal(replyPrepared.mailOptions.html.includes('data:image/png'), false);
    assert.match(replyPrepared.mailOptions.html, /alt="logo"\s+width="120"/);
    assert.equal((replyPrepared.mailOptions.html.match(/cid:inline-/g) || []).length, 2);

    // 2. Forward v2 succeeds: both wire HTML and persistedContent drop broken data URIs
    const forwardPrepared = await emailSender.prepareForwardMessageAsync({
        account,
        originalEmail,
        to: 'peer@example.com',
        message: '<p>FYI</p>',
        forwardVersion: 2,
        actorUserId: 7,
    });
    assert.equal(forwardPrepared.mailOptions.attachments.length, 2);
    assert.equal(forwardPrepared.mailOptions.html.includes('data:image/png'), false);
    assert.equal(forwardPrepared.persistedContent.includes(truncatedBase64), false);
    assert.equal(forwardPrepared.persistedContent.includes(corruptPngDataUri), false);

    // 3. user_composed remains strictly fail-closed for truncated/corrupt data URIs
    await assert.rejects(
        () => emailSender.prepareReplyMessageAsync({
            account,
            originalEmail: { ...originalEmail, htmlBody: '<p>Clean original</p>' },
            content: `<p>Hi</p><img src="${truncatedDataUri}">`,
            isHtml: true,
            actorUserId: 7,
        }),
        (err) => err instanceof InlineImageOutboundError
            && err.status === 400
            && err.code === 'INVALID_INLINE_DATA_URI',
    );
    await assert.rejects(
        () => emailSender.prepareComposeMessageAsync({
            account,
            to: ['a@example.com'],
            subject: 'Corrupt image',
            content: `<p>Hi</p><img src="${corruptPngDataUri}">`,
            isHtml: true,
            actorUserId: 7,
        }),
        (err) => err instanceof InlineImageOutboundError
            && err.status === 400
            && err.code === 'INVALID_INLINE_IMAGE_CONTENT',
    );
    await assert.rejects(
        () => emailSender.prepareForwardMessageAsync({
            account,
            originalEmail: { ...originalEmail, htmlBody: '<p>Clean original</p>' },
            to: 'peer@example.com',
            message: `<p>FYI</p><img src="${truncatedDataUri}">`,
            forwardVersion: 2,
            actorUserId: 7,
        }),
        (err) => err instanceof InlineImageOutboundError
            && err.status === 400
            && err.code === 'INVALID_INLINE_DATA_URI',
    );

    // 4. quoted_original MUST NOT silently strip valid images on transient decode_timeout / decode_queue_full
    for (const transientReason of ['decode_timeout', 'decode_queue_full']) {
        await assert.rejects(
            () => resolveHtmlFragmentForOutbound(`<img src="${validDataUri}">`, {
                mode: 'quoted_original',
                originalEmail: { id: 87476, htmlBody: '' },
                validateRasterImageBufferImpl: async () => ({ ok: false, reason: transientReason }),
            }),
            (err) => err instanceof InlineImageOutboundError
                && err.status === 400
                && err.code === 'INVALID_INLINE_IMAGE_CONTENT'
                && err.details?.reason === transientReason,
        );
    }

    // 5. quoted_original still enforces fail-closed ownership for forged cross-email mailInlineRef
    await assert.rejects(
        () => resolveHtmlFragmentForOutbound(`<img src="/api/uploads/mail-inline/${foreignRefId}">`, {
            mode: 'quoted_original',
            originalEmail: { id: 87476, htmlBody: `<img src="/api/uploads/mail-inline/${foreignRefId}">` },
        }),
        (err) => err instanceof InlineImageOutboundError
            && err.status === 403
            && err.code === 'MAIL_INLINE_REF_OWNERSHIP_MISMATCH',
    );
});
