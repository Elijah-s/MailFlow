const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Op } = require('sequelize');

const imapSync = require('../services/imapSync');
const coreMigration = require('../migrations/20261228000000-v2-core-schema');
const { Email, EmailImapUidClaim, MailAccount, sequelize } = require('../models');

const UPLOADS_DIR = (process.env.MAIL_TEST_ROOT && process.env.MAIL_TEST_UPLOADS) || path.join(__dirname, '../uploads');

const {
    buildMailboxFingerprint,
    buildClaimWhere,
    buildUidIdentity,
    normalizeFolderUidMetadata,
    toEmailImapUid,
    mergeSyncOptions,
} = imapSync._internal;

function makeAccount(overrides = {}) {
    return {
        id: 4,
        email: 'support@example.com',
        username: 'support@example.com',
        imapHost: 'imap.mail-a.example.com',
        imapPort: 993,
        ...overrides,
    };
}

function makeParsedPayload(overrides = {}) {
    return {
        accountId: 4,
        folder: 'INBOX',
        imapUid: 13655,
        rfcMessageId: '<legacy@example.com>',
        messageId: '<legacy@example.com>',
        from: 'customer@example.com',
        to: 'support@example.com, copied@example.com',
        cc: null,
        bcc: null,
        recipientInfoIncomplete: false,
        recipientInfoReason: null,
        subject: 'Historical message',
        body: 'same plain body',
        htmlBody: '<p>same html body</p>',
        receivedAt: new Date('2026-01-14T11:02:42.000Z'),
        hasAttachment: false,
        attachments: [],
        direction: 'incoming',
        ...overrides,
    };
}

function makeStoredEmail(overrides = {}) {
    return {
        id: 10875,
        accountId: 4,
        folder: 'INBOX',
        imapUid: 13655,
        messageId: '<legacy@example.com>#4:INBOX:13655',
        from: 'customer@example.com',
        to: 'support@example.com',
        cc: null,
        bcc: null,
        recipientInfoIncomplete: false,
        recipientInfoReason: null,
        subject: 'Historical message',
        body: 'same plain body',
        htmlBody: '<p>same html body</p>',
        receivedAt: new Date('2026-01-14T11:02:42.000Z'),
        hasAttachment: false,
        attachments: [],
        direction: 'incoming',
        createdAt: new Date('2026-01-14T11:02:43.000Z'),
        ...overrides,
    };
}

function writeUploadFixture(t, content) {
    const filename = `imap-uid-state-${process.pid}-${crypto.randomUUID()}.bin`;
    const filePath = path.join(UPLOADS_DIR, filename);
    fs.writeFileSync(filePath, content);
    t.after(() => {
        try {
            fs.unlinkSync(filePath);
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
    });
    return `/api/uploads/${filename}`;
}

test('mailbox fingerprint changes when provider identity changes and excludes password', () => {
    const base = makeAccount({ password: 'old-secret' });
    const sameMailboxNewPassword = makeAccount({ password: 'new-secret' });
    const newProvider = makeAccount({ imapHost: 'imap.mail-b.example.com' });

    assert.equal(buildMailboxFingerprint(base), buildMailboxFingerprint(sameMailboxNewPassword));
    assert.notEqual(buildMailboxFingerprint(base), buildMailboxFingerprint(newProvider));
});

test('account removal evicts maintenance, realtime, and body-fetch queue entries', () => {
    const account = makeAccount({ id: 404 });
    imapSync._syncQueue.set(account.id, { account });
    imapSync._realtimeQueue.set(`${account.id}:INBOX`, { account });
    imapSync._realtimeQueue.set('405:INBOX', { account: makeAccount({ id: 405 }) });
    imapSync._bodyFetchQueue.set(9001, { emailId: 9001, accountId: account.id });
    imapSync._bodyFetchQueue.set(9002, { emailId: 9002, accountId: 405 });

    imapSync.removeAccount(account.id);

    assert.equal(imapSync._syncQueue.has(account.id), false);
    assert.equal(imapSync._realtimeQueue.has(`${account.id}:INBOX`), false);
    assert.equal(imapSync._bodyFetchQueue.has(9001), false);
    assert.equal(imapSync._realtimeQueue.has('405:INBOX'), true);
    assert.equal(imapSync._bodyFetchQueue.has(9002), true);

    imapSync._realtimeQueue.delete('405:INBOX');
    imapSync._bodyFetchQueue.delete(9002);
});

test('stale queued sync revalidates and skips a removed account before source access', async () => {
    const originalFindByPk = MailAccount.findByPk;
    const originalAcquireAdvisoryLock = imapSync.acquireSourceAdvisoryLock;
    imapSync.acquireSourceAdvisoryLock = async () => ({ release: async () => {} });
    MailAccount.findByPk = async () => makeAccount({
        id: 406,
        removedAt: new Date('2026-07-25T00:00:00Z'),
    });

    try {
        const result = await imapSync.syncAccount(makeAccount({ id: 406 }), {
            _skipDistributedLock: true,
        });
        assert.deepEqual(result, { skipped: true, reason: 'account_removed' });
    } finally {
        MailAccount.findByPk = originalFindByPk;
        imapSync.acquireSourceAdvisoryLock = originalAcquireAdvisoryLock;
    }
});

test('account source lock wraps operational reload and the complete sync operation', async () => {
    const originalFindByPk = MailAccount.findByPk;
    const originalAcquireAdvisoryLock = imapSync.acquireSourceAdvisoryLock;
    const originalSyncWithSourceLock = imapSync._syncAccountWithSourceLock;
    const events = [];

    imapSync.acquireSourceAdvisoryLock = async (lockDb) => {
        assert.equal(lockDb, imapSync.sourceMutationSequelize);
        events.push('lock');
        return {
            release: async () => {
                events.push('release');
            },
        };
    };
    MailAccount.findByPk = async () => {
        events.push('reload');
        return makeAccount({ id: 408, removedAt: null });
    };
    imapSync._syncAccountWithSourceLock = async () => {
        events.push('sync');
        assert.equal(events.includes('release'), false);
        return { skipped: false, accountId: 408 };
    };

    try {
        const result = await imapSync.syncAccount(makeAccount({ id: 408 }));
        assert.deepEqual(result, { skipped: false, accountId: 408 });
        assert.deepEqual(events, ['lock', 'reload', 'sync', 'release']);
    } finally {
        MailAccount.findByPk = originalFindByPk;
        imapSync.acquireSourceAdvisoryLock = originalAcquireAdvisoryLock;
        imapSync._syncAccountWithSourceLock = originalSyncWithSourceLock;
    }
});

test('attachment source lock wraps account reload and the complete source fetch', async () => {
    const originalFindByPk = MailAccount.findByPk;
    const originalAcquireAdvisoryLock = imapSync.acquireSourceAdvisoryLock;
    const originalGetEmailSourceUid = imapSync.getEmailSourceUid;
    const originalFetchWithSourceLock = imapSync._fetchAttachmentsWithSourceLock;
    const events = [];
    const email = { id: 7001, accountId: 409, attachments: [] };

    imapSync.acquireSourceAdvisoryLock = async () => {
        events.push('lock');
        return { release: async () => events.push('release') };
    };
    imapSync.getEmailSourceUid = async () => 71;
    MailAccount.findByPk = async () => {
        events.push('reload');
        return makeAccount({ id: email.accountId, removedAt: null });
    };
    imapSync._fetchAttachmentsWithSourceLock = async (_email, account, context) => {
        events.push('fetch');
        assert.equal(account.id, email.accountId);
        assert.deepEqual(context, { existingAttachments: [] });
        assert.equal(events.includes('release'), false);
        return { skipped: false, attachments: [] };
    };

    try {
        const result = await imapSync.fetchAttachmentsForEmail(email, { force: true });
        assert.deepEqual(result, { skipped: false, attachments: [] });
        assert.deepEqual(events, ['lock', 'reload', 'fetch', 'release']);
    } finally {
        MailAccount.findByPk = originalFindByPk;
        imapSync.acquireSourceAdvisoryLock = originalAcquireAdvisoryLock;
        imapSync.getEmailSourceUid = originalGetEmailSourceUid;
        imapSync._fetchAttachmentsWithSourceLock = originalFetchWithSourceLock;
    }
});

test('attachment source fetch does not start when removal wins the source lock', async () => {
    const originalFindByPk = MailAccount.findByPk;
    const originalAcquireAdvisoryLock = imapSync.acquireSourceAdvisoryLock;
    const originalGetEmailSourceUid = imapSync.getEmailSourceUid;
    const originalFetchWithSourceLock = imapSync._fetchAttachmentsWithSourceLock;
    const originalAreAllAttachmentFilesPresent = imapSync.areAllAttachmentFilesPresent;
    const email = { id: 7002, accountId: 410, attachments: [{ path: '/api/uploads/existing.pdf' }] };
    let fetchCalled = false;
    let released = false;

    imapSync.acquireSourceAdvisoryLock = async () => ({
        release: async () => {
            released = true;
        },
    });
    imapSync.getEmailSourceUid = async () => 72;
    imapSync.areAllAttachmentFilesPresent = () => true;
    MailAccount.findByPk = async () => makeAccount({
        id: email.accountId,
        removedAt: new Date('2026-07-25T00:00:00Z'),
    });
    imapSync._fetchAttachmentsWithSourceLock = async () => {
        fetchCalled = true;
    };

    try {
        await assert.rejects(
            imapSync.fetchAttachmentsForEmail(email),
            error => error?.code === 'ACCOUNT_REMOVED',
        );
        assert.equal(fetchCalled, false);
        assert.equal(released, true);
    } finally {
        MailAccount.findByPk = originalFindByPk;
        imapSync.acquireSourceAdvisoryLock = originalAcquireAdvisoryLock;
        imapSync.getEmailSourceUid = originalGetEmailSourceUid;
        imapSync._fetchAttachmentsWithSourceLock = originalFetchWithSourceLock;
        imapSync.areAllAttachmentFilesPresent = originalAreAllAttachmentFilesPresent;
    }
});

test('body source lock wraps account reload and the complete source fetch', async () => {
    const originalFindByPk = MailAccount.findByPk;
    const originalAcquireAdvisoryLock = imapSync.acquireSourceAdvisoryLock;
    const originalGetEmailSourceUid = imapSync.getEmailSourceUid;
    const originalFetchWithSourceLock = imapSync._fetchBodyWithSourceLock;
    const events = [];
    const email = { id: 7003, accountId: 411, body: '', htmlBody: '' };

    imapSync.acquireSourceAdvisoryLock = async () => {
        events.push('lock');
        return { release: async () => events.push('release') };
    };
    imapSync.getEmailSourceUid = async () => 73;
    MailAccount.findByPk = async () => {
        events.push('reload');
        return makeAccount({ id: email.accountId, removedAt: null });
    };
    imapSync._fetchBodyWithSourceLock = async (_email, account, context) => {
        events.push('fetch');
        assert.equal(account.id, email.accountId);
        assert.equal(context.emailUid, undefined);
        assert.ok(context.timeoutMs > 0);
        assert.equal(events.includes('release'), false);
        return { skipped: false };
    };

    try {
        const result = await imapSync.fetchBodyForEmail(email, { force: true });
        assert.deepEqual(result, { skipped: false });
        assert.deepEqual(events, ['lock', 'reload', 'fetch', 'release']);
    } finally {
        MailAccount.findByPk = originalFindByPk;
        imapSync.acquireSourceAdvisoryLock = originalAcquireAdvisoryLock;
        imapSync.getEmailSourceUid = originalGetEmailSourceUid;
        imapSync._fetchBodyWithSourceLock = originalFetchWithSourceLock;
    }
});

test('body source fetch does not start when removal wins the source lock', async () => {
    const originalFindByPk = MailAccount.findByPk;
    const originalAcquireAdvisoryLock = imapSync.acquireSourceAdvisoryLock;
    const originalGetEmailSourceUid = imapSync.getEmailSourceUid;
    const originalFetchWithSourceLock = imapSync._fetchBodyWithSourceLock;
    const email = { id: 7004, accountId: 412, body: 'existing body', htmlBody: '' };
    let fetchCalled = false;
    let released = false;

    imapSync.acquireSourceAdvisoryLock = async () => ({
        release: async () => {
            released = true;
        },
    });
    imapSync.getEmailSourceUid = async () => 74;
    MailAccount.findByPk = async () => makeAccount({
        id: email.accountId,
        removedAt: new Date('2026-07-25T00:00:00Z'),
    });
    imapSync._fetchBodyWithSourceLock = async () => {
        fetchCalled = true;
    };

    try {
        await assert.rejects(
            imapSync.fetchBodyForEmail(email),
            error => error?.code === 'ACCOUNT_REMOVED',
        );
        assert.equal(fetchCalled, false);
        assert.equal(released, true);
    } finally {
        MailAccount.findByPk = originalFindByPk;
        imapSync.acquireSourceAdvisoryLock = originalAcquireAdvisoryLock;
        imapSync.getEmailSourceUid = originalGetEmailSourceUid;
        imapSync._fetchBodyWithSourceLock = originalFetchWithSourceLock;
    }
});

test('realtime folder source lock wraps account reload and the complete sync', async () => {
    const originalFindByPk = MailAccount.findByPk;
    const originalAcquireAdvisoryLock = imapSync.acquireSourceAdvisoryLock;
    const originalTryAcquireAccountFetchSlot = imapSync._tryAcquireAccountFetchSlot;
    const originalTryAcquireFolderLock = imapSync._tryAcquireFolderLock;
    const originalSyncWithSourceLock = imapSync._syncFolderWithSourceLock;
    const events = [];
    const account = makeAccount({ id: 413 });

    imapSync._tryAcquireAccountFetchSlot = () => ({ release: () => {} });
    imapSync._tryAcquireFolderLock = () => ({ release: () => {} });
    imapSync.acquireSourceAdvisoryLock = async () => {
        events.push('lock');
        return { release: async () => events.push('release') };
    };
    MailAccount.findByPk = async () => {
        events.push('reload');
        return { ...account, removedAt: null };
    };
    imapSync._syncFolderWithSourceLock = async (lockedAccount, folder, mode) => {
        events.push('sync');
        assert.equal(lockedAccount.id, account.id);
        assert.equal(folder, 'INBOX');
        assert.equal(mode, 'realtime');
        assert.equal(events.includes('release'), false);
        return { skipped: false, accountId: account.id };
    };

    try {
        const result = await imapSync.syncFolder(account);
        assert.deepEqual(result, { skipped: false, accountId: account.id });
        assert.deepEqual(events, ['lock', 'reload', 'sync', 'release']);
    } finally {
        MailAccount.findByPk = originalFindByPk;
        imapSync.acquireSourceAdvisoryLock = originalAcquireAdvisoryLock;
        imapSync._tryAcquireAccountFetchSlot = originalTryAcquireAccountFetchSlot;
        imapSync._tryAcquireFolderLock = originalTryAcquireFolderLock;
        imapSync._syncFolderWithSourceLock = originalSyncWithSourceLock;
    }
});

test('realtime folder sync does not start when removal wins the source lock', async () => {
    const originalFindByPk = MailAccount.findByPk;
    const originalAcquireAdvisoryLock = imapSync.acquireSourceAdvisoryLock;
    const originalTryAcquireAccountFetchSlot = imapSync._tryAcquireAccountFetchSlot;
    const originalTryAcquireFolderLock = imapSync._tryAcquireFolderLock;
    const originalSyncWithSourceLock = imapSync._syncFolderWithSourceLock;
    const account = makeAccount({ id: 414 });
    let syncCalled = false;
    let sourceLockReleased = false;
    let accountSlotReleased = false;
    let folderLockReleased = false;

    imapSync._tryAcquireAccountFetchSlot = () => ({
        release: () => {
            accountSlotReleased = true;
        },
    });
    imapSync._tryAcquireFolderLock = () => ({
        release: () => {
            folderLockReleased = true;
        },
    });
    imapSync.acquireSourceAdvisoryLock = async () => ({
        release: async () => {
            sourceLockReleased = true;
        },
    });
    MailAccount.findByPk = async () => ({ ...account, removedAt: new Date('2026-07-25T00:00:00Z') });
    imapSync._syncFolderWithSourceLock = async () => {
        syncCalled = true;
    };

    try {
        const result = await imapSync.syncFolder(account);
        assert.deepEqual(result, { skipped: true, reason: 'account_removed' });
        assert.equal(syncCalled, false);
        assert.equal(sourceLockReleased, true);
        assert.equal(accountSlotReleased, true);
        assert.equal(folderLockReleased, true);
    } finally {
        MailAccount.findByPk = originalFindByPk;
        imapSync.acquireSourceAdvisoryLock = originalAcquireAdvisoryLock;
        imapSync._tryAcquireAccountFetchSlot = originalTryAcquireAccountFetchSlot;
        imapSync._tryAcquireFolderLock = originalTryAcquireFolderLock;
        imapSync._syncFolderWithSourceLock = originalSyncWithSourceLock;
    }
});

test('body-fetch worker drops removed-account email jobs before fetching source', async () => {
    const originalFindByPk = Email.findByPk;
    const originalFetchBodyForEmail = imapSync.fetchBodyForEmail;
    let sourceFetchCalled = false;
    Email.findByPk = async () => null;
    imapSync.fetchBodyForEmail = async () => {
        sourceFetchCalled = true;
    };
    const job = {
        emailId: 9003,
        accountId: 407,
        attempts: 0,
        inProgress: true,
        nextAt: Date.now(),
    };
    imapSync._bodyFetchQueue.set(job.emailId, job);
    imapSync._bodyFetchActive = 1;

    try {
        await imapSync._runBodyFetchJob(job);
        assert.equal(sourceFetchCalled, false);
        assert.equal(imapSync._bodyFetchQueue.has(job.emailId), false);
    } finally {
        Email.findByPk = originalFindByPk;
        imapSync.fetchBodyForEmail = originalFetchBodyForEmail;
        imapSync._bodyFetchQueue.delete(job.emailId);
        imapSync._bodyFetchActive = 0;
        imapSync._clearBodyFetchTimer();
    }
});

test('known UID identity includes mailbox fingerprint and UIDVALIDITY', () => {
    const account = makeAccount();
    const uidContext = {
        mailboxFingerprint: buildMailboxFingerprint(account),
        uidValidity: 12345,
        uidValidityKnown: true,
    };

    const identity = buildUidIdentity({
        account,
        folder: 'INBOX',
        imapUid: 1781693954,
        uidContext,
    });

    assert.equal(identity.accountId, 4);
    assert.equal(identity.folder, 'INBOX');
    assert.equal(identity.mailboxFingerprint, uidContext.mailboxFingerprint);
    assert.equal(identity.uidValidity, 12345);
    assert.equal(identity.uidValidityKnown, true);
    assert.equal(identity.imapUid, 1781693954);
});

test('generated message ids include known mailbox generation to avoid provider UID reuse collisions', () => {
    const oldAccount = makeAccount({ imapHost: 'imap.mail-b.example.com' });
    const newAccount = makeAccount({ imapHost: 'imap.mail-a.example.com' });
    const oldIdentity = buildUidIdentity({
        account: oldAccount,
        folder: 'INBOX',
        imapUid: 7,
        uidContext: {
            mailboxFingerprint: buildMailboxFingerprint(oldAccount),
            uidValidity: 1,
            uidValidityKnown: true,
        },
    });
    const newIdentity = buildUidIdentity({
        account: newAccount,
        folder: 'INBOX',
        imapUid: 7,
        uidContext: {
            mailboxFingerprint: buildMailboxFingerprint(newAccount),
            uidValidity: 1,
            uidValidityKnown: true,
        },
    });

    const oldId = imapSync.buildGeneratedMessageId({
        accountId: 4,
        folder: 'INBOX',
        imapUid: 7,
        identity: oldIdentity,
    });
    const newId = imapSync.buildGeneratedMessageId({
        accountId: 4,
        folder: 'INBOX',
        imapUid: 7,
        identity: newIdentity,
    });

    assert.notEqual(oldId, newId);
});

test('strict parsed-message identity allows recipient representation drift only when all content matches', async () => {
    const payload = makeParsedPayload();
    const collision = makeStoredEmail();

    assert.equal(await imapSync.isStrictParsedMessageMatch(collision, payload), true);
    assert.equal(await imapSync.isStrictParsedMessageMatch(
        { ...collision, htmlBody: '<p>different html body</p>' },
        payload,
    ), false);
    assert.equal(await imapSync.isStrictParsedMessageMatch(
        { ...collision, body: '' },
        payload,
    ), false);
    assert.equal(await imapSync.isStrictParsedMessageMatch(
        { ...collision, createdAt: new Date('2026-05-01T00:00:00.000Z') },
        payload,
    ), false);
    assert.equal(await imapSync.isStrictParsedMessageMatch(
        collision,
        { ...payload, to: 'different@example.com' },
    ), false);
    assert.equal(await imapSync.isStrictParsedMessageMatch(
        collision,
        { ...payload, cc: 'different@example.com' },
    ), false);

    const incompleteOutgoing = makeStoredEmail({
        direction: 'outgoing',
        from: 'mailbox@example.com',
        to: 'mailbox@example.com',
        cc: null,
        bcc: null,
        recipientInfoIncomplete: true,
        recipientInfoReason: 'sent_copy_missing_recipients',
    });
    const outgoingPayload = makeParsedPayload({
        direction: 'outgoing',
        from: 'mailbox@example.com',
        to: 'customer@example.com',
        cc: null,
        bcc: null,
    });
    assert.equal(await imapSync.isStrictParsedMessageMatch(incompleteOutgoing, outgoingPayload), false);
    assert.equal(await imapSync.isStrictParsedMessageMatch(incompleteOutgoing, {
        ...outgoingPayload,
        to: 'mailbox@example.com, customer@example.com',
    }), true);
});

test('strict parsed-message identity rejects mismatched source identity or message content', async () => {
    const payload = makeParsedPayload();
    const collision = makeStoredEmail();
    const mismatches = [
        { accountId: 5 },
        { direction: 'outgoing' },
        { from: 'other@example.com' },
        { subject: 'Different subject' },
        { receivedAt: new Date('2026-01-14T11:08:42.000Z') },
        { messageId: '<different@example.com>#4:INBOX:13655' },
        { messageId: '<legacy@example.com>unexpected-suffix' },
        { body: 'different plain body' },
        { htmlBody: '<p>different html body</p>' },
    ];

    for (const mismatch of mismatches) {
        assert.equal(await imapSync.isStrictParsedMessageMatch({ ...collision, ...mismatch }, payload), false);
    }
    assert.equal(await imapSync.isStrictParsedMessageMatch(
        { ...collision, body: '', htmlBody: null },
        { ...payload, body: '', htmlBody: null },
    ), false);
});

function makeOutgoingSentCopyFixtures(overrides = {}) {
    const sentAt = new Date('2026-09-03T10:00:00.000Z');
    const payload = makeParsedPayload({
        accountId: 4,
        folder: 'Sent',
        rfcMessageId: '<outgoing@example.com>',
        messageId: '<outgoing@example.com>',
        from: ' MAILBOX@EXAMPLE.COM ',
        to: 'customer@example.com, SECOND@example.com',
        cc: 'CC@example.com',
        bcc: 'Bcc@example.com',
        recipientInfoIncomplete: false,
        recipientInfoReason: null,
        subject: ' Re:   Subject ',
        body: 'server body with quoted original',
        htmlBody: '<p>server body with quoted original</p>',
        receivedAt: new Date('2026-09-03T10:04:59.999Z'),
        hasAttachment: true,
        attachments: [{
            filename: 'server-copy.eml',
            size: 12,
            contentType: 'message/rfc822',
            _content: Buffer.from('server copy'),
        }],
        direction: 'outgoing',
        ...overrides.payload,
    });
    const canonical = makeStoredEmail({
        accountId: 4,
        folder: '已发送',
        messageId: '<outgoing@example.com>',
        from: 'mailbox@example.com',
        to: 'SECOND@example.com, customer@example.com',
        cc: 'cc@example.com',
        bcc: 'bcc@example.com',
        recipientInfoIncomplete: false,
        recipientInfoReason: null,
        subject: 'Re: Subject',
        body: 'local reply only',
        htmlBody: '<p>local reply only</p>',
        receivedAt: new Date('2026-09-03T10:00:01.000Z'),
        hasAttachment: true,
        attachments: [{
            filename: 'local-copy.bin',
            size: 11,
            contentType: 'application/octet-stream',
            _content: Buffer.from('server copy'),
        }],
        direction: 'outgoing',
        sentBy: 77,
        sentAt,
        replyTo: 10874,
        status: 'resolved',
        imapUid: null,
        ...overrides.canonical,
    });
    return { canonical, payload, sentAt };
}

test('outgoing sent-copy matching ignores wire body and attachment metadata only when attachment bytes match', async () => {
    const { canonical, payload } = makeOutgoingSentCopyFixtures();

    assert.equal(await imapSync.isStrictParsedMessageMatch(canonical, payload), false);
    assert.equal(await imapSync.isOutgoingSentCopyMatch(canonical, payload), true);

    const mismatches = [
        { payload: { folder: 'INBOX' } },
        { payload: { direction: 'incoming' } },
        { payload: { accountId: 5 } },
        { payload: { rfcMessageId: '<outgoing@example.com>#derived' } },
        { payload: { messageId: '<outgoing@example.com>#derived' } },
        { canonical: { messageId: '<outgoing@example.com>#derived' } },
        { canonical: { direction: 'incoming' } },
        { canonical: { sentBy: null } },
        { canonical: { sentAt: null } },
        { payload: { from: 'other@example.com' } },
        { payload: { subject: 'different subject' } },
        { payload: { to: 'other@example.com' } },
        { payload: { cc: 'other@example.com' } },
        { payload: { bcc: 'other@example.com' } },
        { payload: { attachments: [{ _content: Buffer.from('different bytes') }] } },
        { payload: { receivedAt: new Date('2026-09-03T10:05:00.000Z') } },
        { canonical: { recipientInfoIncomplete: true } },
        { payload: { recipientInfoIncomplete: true } },
    ];

    for (const mismatch of mismatches) {
        assert.equal(
            await imapSync.isOutgoingSentCopyMatch(
                { ...canonical, ...mismatch.canonical },
                { ...payload, ...mismatch.payload },
            ),
            false,
            JSON.stringify(mismatch),
        );
    }
});

test('RFC collision resolves to the manual outgoing canonical through the explicit sent-copy match mode', async () => {
    const originalFindLegacy = imapSync.findLegacyUnknownUidCandidate;
    const originalFindOne = Email.findOne;
    const originalFindClaim = EmailImapUidClaim.findOne;
    const originalBind = imapSync.bindUidClaimToExisting;
    const { canonical, payload } = makeOutgoingSentCopyFixtures();
    const identity = { accountId: 4, folder: 'Sent', imapUid: 2468, uidValidityKnown: true };
    let bindArgs = null;

    imapSync.findLegacyUnknownUidCandidate = async () => null;
    EmailImapUidClaim.findOne = async query => {
        assert.deepEqual(query.where, { emailId: canonical.id });
        return null;
    };
    Email.findOne = async query => {
        assert.deepEqual(query.where, { messageId: payload.rfcMessageId });
        return canonical;
    };
    imapSync.bindUidClaimToExisting = async (...args) => {
        bindArgs = args;
        return canonical;
    };

    try {
        const result = await imapSync.resolveExistingMessage(payload, identity);
        assert.deepEqual(result, { status: 'existing', email: canonical });
        assert.equal(bindArgs[0], identity);
        assert.equal(bindArgs[1], canonical);
        assert.equal(bindArgs[2], payload);
        assert.deepEqual(bindArgs[3], { matchMode: 'outgoing_sent_copy' });
    } finally {
        imapSync.findLegacyUnknownUidCandidate = originalFindLegacy;
        Email.findOne = originalFindOne;
        EmailImapUidClaim.findOne = originalFindClaim;
        imapSync.bindUidClaimToExisting = originalBind;
    }
});

test('an existing UID claim rejects sent-copy reuse and keeps the derived-message path', async () => {
    const originalFindLegacy = imapSync.findLegacyUnknownUidCandidate;
    const originalFindOne = Email.findOne;
    const originalFindClaim = EmailImapUidClaim.findOne;
    const originalBind = imapSync.bindUidClaimToExisting;
    const { canonical, payload } = makeOutgoingSentCopyFixtures();
    const identity = {
        accountId: payload.accountId,
        folder: payload.folder,
        mailboxFingerprint: 'sha256:sent-copy',
        uidValidity: 9,
        uidValidityKnown: true,
        imapUid: payload.imapUid,
    };
    const expectedDerivedMessageId = imapSync.buildDerivedMessageId({
        rfcMessageId: payload.rfcMessageId,
        accountId: payload.accountId,
        folder: payload.folder,
        imapUid: payload.imapUid,
        identity,
        sourceContentHash: payload._sourceContentHash,
    });
    let lookupCount = 0;

    imapSync.findLegacyUnknownUidCandidate = async () => null;
    EmailImapUidClaim.findOne = async query => {
        assert.deepEqual(query.where, { emailId: canonical.id });
        return { id: 991, emailId: canonical.id };
    };
    Email.findOne = async query => {
        lookupCount += 1;
        if (lookupCount === 1) {
            assert.deepEqual(query.where, { messageId: payload.rfcMessageId });
            return canonical;
        }
        assert.deepEqual(query.where, { messageId: expectedDerivedMessageId });
        return null;
    };
    imapSync.bindUidClaimToExisting = async () => {
        throw new Error('an existing canonical UID claim must not bind a sent copy');
    };

    try {
        const result = await imapSync.resolveExistingMessage(payload, identity);
        assert.deepEqual(result, { status: 'new', messageId: expectedDerivedMessageId });
        assert.equal(lookupCount, 2);
    } finally {
        imapSync.findLegacyUnknownUidCandidate = originalFindLegacy;
        Email.findOne = originalFindOne;
        EmailImapUidClaim.findOne = originalFindClaim;
        imapSync.bindUidClaimToExisting = originalBind;
    }
});

test('a sent-copy metadata mismatch keeps the derived-message path', async () => {
    const originalFindLegacy = imapSync.findLegacyUnknownUidCandidate;
    const originalFindOne = Email.findOne;
    const originalBind = imapSync.bindUidClaimToExisting;
    const { canonical, payload } = makeOutgoingSentCopyFixtures({
        payload: { receivedAt: new Date('2026-09-03T10:05:00.000Z') },
    });
    const identity = {
        accountId: payload.accountId,
        folder: payload.folder,
        mailboxFingerprint: 'sha256:sent-copy',
        uidValidity: 9,
        uidValidityKnown: true,
        imapUid: payload.imapUid,
    };
    const expectedDerivedMessageId = imapSync.buildDerivedMessageId({
        rfcMessageId: payload.rfcMessageId,
        accountId: payload.accountId,
        folder: payload.folder,
        imapUid: payload.imapUid,
        identity,
        sourceContentHash: payload._sourceContentHash,
    });
    let lookupCount = 0;

    imapSync.findLegacyUnknownUidCandidate = async () => null;
    Email.findOne = async query => {
        lookupCount += 1;
        if (lookupCount === 1) {
            assert.deepEqual(query.where, { messageId: payload.rfcMessageId });
            return canonical;
        }
        assert.deepEqual(query.where, { messageId: expectedDerivedMessageId });
        return null;
    };
    imapSync.bindUidClaimToExisting = async () => {
        throw new Error('mismatched sent-copy must not bind a UID claim');
    };

    try {
        const result = await imapSync.resolveExistingMessage(payload, identity);
        assert.deepEqual(result, { status: 'new', messageId: expectedDerivedMessageId });
        assert.equal(lookupCount, 2);
    } finally {
        imapSync.findLegacyUnknownUidCandidate = originalFindLegacy;
        Email.findOne = originalFindOne;
        imapSync.bindUidClaimToExisting = originalBind;
    }
});

test('sent-copy claim binding updates only the legacy imapUid and preserves canonical business fields', async () => {
    const originalEnsure = imapSync.ensureUidClaimForExisting;
    const originalFindEmail = Email.findByPk;
    const originalFindClaim = EmailImapUidClaim.findOne;
    const originalTransaction = sequelize.transaction;
    const { canonical, payload } = makeOutgoingSentCopyFixtures({
        payload: { folder: 'Sent Mail', imapUid: 2468 },
    });
    const identity = {
        accountId: payload.accountId,
        folder: payload.folder,
        mailboxFingerprint: 'sha256:sent-copy',
        uidValidity: 9,
        uidValidityKnown: true,
        imapUid: payload.imapUid,
    };
    const transaction = { LOCK: { UPDATE: 'UPDATE' } };
    const updates = [];
    const owner = {
        ...canonical,
        update: async (values, options) => {
            updates.push({ values, options });
        },
    };

    sequelize.transaction = async callback => callback(transaction);
    EmailImapUidClaim.findOne = async query => {
        assert.deepEqual(query.where, { emailId: owner.id });
        assert.equal(query.transaction, transaction);
        assert.equal(query.lock, transaction.LOCK.UPDATE);
        return null;
    };
    imapSync.ensureUidClaimForExisting = async () => ({ emailId: owner.id });
    Email.findByPk = async (id, options) => {
        assert.equal(id, owner.id);
        assert.equal(options.transaction, transaction);
        assert.equal(options.lock, transaction.LOCK.UPDATE);
        return owner;
    };

    try {
        const result = await imapSync.bindUidClaimToExisting(
            identity,
            owner,
            payload,
            { matchMode: 'outgoing_sent_copy' },
        );

        assert.equal(result, owner);
        assert.deepEqual(updates, [{
            values: { imapUid: payload.imapUid },
            options: { transaction },
        }]);
        assert.equal(owner.folder, canonical.folder);
        assert.equal(owner.body, canonical.body);
        assert.equal(owner.replyTo, canonical.replyTo);
        assert.equal(owner.sentBy, canonical.sentBy);
        assert.equal(owner.status, canonical.status);
    } finally {
        imapSync.ensureUidClaimForExisting = originalEnsure;
        Email.findByPk = originalFindEmail;
        EmailImapUidClaim.findOne = originalFindClaim;
        sequelize.transaction = originalTransaction;
    }
});

test('strict parsed-message identity calculates attachment hashes from controlled content', async (t) => {
    const attachmentContent = Buffer.from('same attachment bytes');
    const storedPath = writeUploadFixture(t, attachmentContent);
    const payload = makeParsedPayload({
        hasAttachment: true,
        attachments: [{
            filename: 'invoice.pdf',
            size: attachmentContent.length,
            contentType: 'application/pdf',
            _content: attachmentContent,
            sha256: 'untrusted-incoming-value',
        }],
    });
    const collision = makeStoredEmail({
        hasAttachment: true,
        attachments: [{
            filename: 'invoice.pdf',
            size: attachmentContent.length,
            contentType: 'application/pdf',
            path: storedPath,
            sha256: 'different-untrusted-stored-value',
        }],
    });

    assert.equal(await imapSync.isStrictParsedMessageMatch(collision, payload), true);
    assert.equal(await imapSync.isStrictParsedMessageMatch({
        ...collision,
    }, {
        ...payload,
        attachments: [{
            ...payload.attachments[0],
            _content: Buffer.from('different attachment bytes'),
        }],
    }), false);
    assert.equal(await imapSync.isStrictParsedMessageMatch({
        ...collision,
        attachments: [{
            filename: 'invoice.pdf',
            size: attachmentContent.length,
            contentType: 'application/pdf',
            path: '/api/uploads/missing-attachment.bin',
        }],
    }, payload), false);
    const fixtureFilename = path.basename(storedPath);
    for (const unsafePath of [
        `/api/uploads/%2e%2e%2f${fixtureFilename}`,
        `${storedPath}?download=1`,
        `${storedPath}#fragment`,
    ]) {
        assert.equal(await imapSync.isStrictParsedMessageMatch({
            ...collision,
            attachments: [{ ...collision.attachments[0], path: unsafePath }],
        }, payload), false);
    }
    assert.equal(await imapSync.isStrictParsedMessageMatch(
        makeStoredEmail({ hasAttachment: false, attachments: [{ filename: 'hidden.bin' }] }),
        makeParsedPayload({ hasAttachment: false, attachments: [{ filename: 'hidden.bin' }] }),
    ), false);
});

test('known generation reuses matching legacy unknown claim despite recipient and AI folder drift', async () => {
    const originalFindClaim = EmailImapUidClaim.findOne;
    const originalFindEmail = Email.findByPk;
    const originalBind = imapSync.bindUidClaimToExisting;
    const originalFindOne = Email.findOne;
    const payload = makeParsedPayload({ folder: '垃圾邮件' });
    const legacyEmail = makeStoredEmail({
        folder: 'INBOX',
        spamAnalyzed: true,
        spamAnalysisResult: { isLegitimate: true },
    });
    const identity = buildUidIdentity({
        account: makeAccount(),
        folder: '垃圾邮件',
        imapUid: payload.imapUid,
        uidContext: {
            mailboxFingerprint: buildMailboxFingerprint(makeAccount()),
            uidValidity: 1,
            uidValidityKnown: true,
        },
    });
    let bindArgs = null;

    EmailImapUidClaim.findOne = async query => {
        assert.deepEqual(query.where, {
            accountId: identity.accountId,
            folder: identity.folder,
            uidValidityKnown: false,
            imapUid: identity.imapUid,
        });
        return { emailId: legacyEmail.id };
    };
    Email.findByPk = async id => {
        assert.equal(id, legacyEmail.id);
        return legacyEmail;
    };
    Email.findOne = async () => {
        throw new Error('Message-ID lookup should not run after a strict legacy UID match');
    };
    imapSync.bindUidClaimToExisting = async (...args) => {
        bindArgs = args;
        return legacyEmail;
    };

    try {
        const result = await imapSync.resolveExistingMessage(payload, identity);
        assert.equal(result.status, 'existing');
        assert.equal(result.email.id, legacyEmail.id);
        assert.equal(legacyEmail.folder, 'INBOX');
        assert.equal(bindArgs[0], identity);
        assert.equal(bindArgs[1], legacyEmail);
        assert.equal(bindArgs[2], payload);
    } finally {
        EmailImapUidClaim.findOne = originalFindClaim;
        Email.findByPk = originalFindEmail;
        Email.findOne = originalFindOne;
        imapSync.bindUidClaimToExisting = originalBind;
    }
});

test('known generation does not reuse a legacy UID when content differs', async () => {
    const originalFindClaim = EmailImapUidClaim.findOne;
    const originalFindEmail = Email.findByPk;
    const originalFindOne = Email.findOne;
    const payload = makeParsedPayload({ body: 'new generation body' });
    const legacyEmail = makeStoredEmail();
    const identity = buildUidIdentity({
        account: makeAccount(),
        folder: 'INBOX',
        imapUid: payload.imapUid,
        uidContext: {
            mailboxFingerprint: buildMailboxFingerprint(makeAccount()),
            uidValidity: 1,
            uidValidityKnown: true,
        },
    });

    EmailImapUidClaim.findOne = async () => ({ emailId: legacyEmail.id });
    Email.findByPk = async () => legacyEmail;
    Email.findOne = async () => null;

    try {
        const result = await imapSync.resolveExistingMessage(payload, identity);
        assert.deepEqual(result, { status: 'new', messageId: payload.rfcMessageId });
    } finally {
        EmailImapUidClaim.findOne = originalFindClaim;
        Email.findByPk = originalFindEmail;
        Email.findOne = originalFindOne;
    }
});

test('claim binding returns and validates the final owner after a unique-key race', async () => {
    const originalEnsure = imapSync.ensureUidClaimForExisting;
    const originalFindEmail = Email.findByPk;
    const originalTransaction = sequelize.transaction;
    const payload = makeParsedPayload();
    const candidate = makeStoredEmail({ id: 10875 });
    const winner = makeStoredEmail({ id: 54112 });
    const identity = { accountId: 4, folder: 'INBOX', imapUid: 13655, uidValidityKnown: true };
    const transaction = { LOCK: { UPDATE: 'UPDATE' } };

    sequelize.transaction = async callback => callback(transaction);
    imapSync.ensureUidClaimForExisting = async () => ({ emailId: winner.id });
    Email.findByPk = async (id, options) => {
        assert.equal(id, winner.id);
        assert.equal(options.transaction, transaction);
        assert.equal(options.lock, transaction.LOCK.UPDATE);
        return winner;
    };

    try {
        const owner = await imapSync.bindUidClaimToExisting(identity, candidate, payload);
        assert.equal(owner.id, winner.id);

        Email.findByPk = async () => ({ ...winner, body: 'different content' });
        await assert.rejects(
            imapSync.bindUidClaimToExisting(identity, candidate, payload),
            /UID claim owner mismatch/,
        );
    } finally {
        imapSync.ensureUidClaimForExisting = originalEnsure;
        Email.findByPk = originalFindEmail;
        sequelize.transaction = originalTransaction;
    }
});

test('UID claim creation and empty-owner binding resolve to one final owner', async () => {
    const originalFindOrCreate = EmailImapUidClaim.findOrCreate;
    const originalFindOne = EmailImapUidClaim.findOne;
    const originalUpdate = EmailImapUidClaim.update;
    const originalTransaction = sequelize.transaction;
    const identity = {
        accountId: 4,
        folder: 'INBOX',
        mailboxFingerprint: 'sha256:test',
        uidValidity: 1,
        uidValidityKnown: true,
        imapUid: 13655,
    };
    const emptyClaim = { id: 71, emailId: null };
    const winningClaim = { id: 71, emailId: 54112 };
    const transaction = { LOCK: { UPDATE: 'UPDATE' } };
    let findCount = 0;
    let updateArgs = null;

    sequelize.transaction = async callback => callback(transaction);
    EmailImapUidClaim.findOrCreate = async options => {
        assert.deepEqual(options.where, buildClaimWhere(identity));
        assert.equal(options.defaults.emailId, 10875);
        assert.equal(options.transaction, transaction);
        return [emptyClaim, false];
    };
    EmailImapUidClaim.findOne = async options => {
        assert.deepEqual(options.where, buildClaimWhere(identity));
        assert.equal(options.transaction, transaction);
        assert.equal(options.lock, transaction.LOCK.UPDATE);
        findCount += 1;
        return findCount === 1 ? emptyClaim : winningClaim;
    };
    EmailImapUidClaim.update = async (...args) => {
        updateArgs = args;
        return [0];
    };

    try {
        const claim = await imapSync.ensureUidClaimForExisting(identity, 10875);
        assert.deepEqual(updateArgs, [
            { emailId: 10875 },
            {
                where: { id: emptyClaim.id, emailId: { [Op.is]: null } },
                transaction,
            },
        ]);
        assert.equal(claim.emailId, 54112);
    } finally {
        EmailImapUidClaim.findOrCreate = originalFindOrCreate;
        EmailImapUidClaim.findOne = originalFindOne;
        EmailImapUidClaim.update = originalUpdate;
        sequelize.transaction = originalTransaction;
    }
});

test('existing-message outcome skips attachment persistence and email creation', async () => {
    const originalFindClaim = imapSync.findUidClaim;
    const originalParse = imapSync.parseRawEmailPayload;
    const originalResolve = imapSync.resolveExistingMessage;
    const originalPersist = imapSync.persistParsedAttachments;
    const originalCreate = imapSync.createEmailWithTicketAndClaim;
    const originalDiscard = imapSync.discardParsedAttachments;
    const account = makeAccount();
    const payload = makeParsedPayload({
        hasAttachment: true,
        attachments: [{
            filename: 'unpersisted.pdf',
            size: 4,
            contentType: 'application/pdf',
            _content: Buffer.from('test'),
        }],
    });
    let persistCalled = false;
    let createCalled = false;
    let discarded = null;

    imapSync.findUidClaim = async () => null;
    imapSync.parseRawEmailPayload = async () => payload;
    imapSync.resolveExistingMessage = async () => ({ status: 'existing', email: { id: 10875 } });
    imapSync.persistParsedAttachments = () => {
        persistCalled = true;
    };
    imapSync.createEmailWithTicketAndClaim = async () => {
        createCalled = true;
    };
    imapSync.discardParsedAttachments = parsedPayload => {
        discarded = parsedPayload;
        return { removed: 0, failed: 1 };
    };

    try {
        const outcome = await imapSync.processMessageWithOutcome({
            attributes: { uid: payload.imapUid },
            parts: [{ which: '', body: Buffer.from('raw') }],
        }, account, 'INBOX', {
            uidContext: {
                mailboxFingerprint: buildMailboxFingerprint(account),
                uidValidity: 1,
                uidValidityKnown: true,
            },
        });

        assert.deepEqual(outcome, { status: 'existing', uid: payload.imapUid, emailId: 10875 });
        assert.equal(persistCalled, false);
        assert.equal(createCalled, false);
        assert.equal(discarded, payload);
    } finally {
        imapSync.findUidClaim = originalFindClaim;
        imapSync.parseRawEmailPayload = originalParse;
        imapSync.resolveExistingMessage = originalResolve;
        imapSync.persistParsedAttachments = originalPersist;
        imapSync.createEmailWithTicketAndClaim = originalCreate;
        imapSync.discardParsedAttachments = originalDiscard;
    }
});

test('attachment persistence writes controlled files and explicit discard removes them', async (t) => {
    const originalManifestDir = imapSync.attachmentManifestDir;
    const manifestRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'imap-sync-manifest-'));
    imapSync.attachmentManifestDir = manifestRoot;
    const payload = makeParsedPayload({
        hasAttachment: true,
        attachments: [{
            filename: 'invoice?.pdf',
            size: 7,
            contentType: 'application/pdf',
            _content: Buffer.from('invoice'),
        }],
    });
    let filePath = null;
    t.after(() => {
        imapSync.attachmentManifestDir = originalManifestDir;
        fs.rmSync(manifestRoot, { recursive: true, force: true });
        if (!filePath) return;
        try {
            fs.unlinkSync(filePath);
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
    });

    await imapSync.persistParsedAttachments(payload);

    assert.equal(payload.attachments.length, 1);
    assert.equal(payload.attachments[0].filename, 'invoice?.pdf');
    assert.equal(Object.hasOwn(payload.attachments[0], '_content'), false);
    assert.match(payload.attachments[0].sha256, /^[a-f0-9]{64}$/);
    assert.match(payload.attachments[0].path, /^\/api\/uploads\//);
    filePath = path.join(UPLOADS_DIR, path.basename(payload.attachments[0].path));
    assert.equal(fs.readFileSync(filePath, 'utf8'), 'invoice');

    assert.deepEqual(await imapSync.discardParsedAttachments(payload, {
        isReferenced: async () => false,
        acquireCleanupLock: async () => ({ acquired: true, release: async () => {} }),
    }), { removed: 1, failed: 0 });
    assert.equal(fs.existsSync(filePath), false);
    assert.deepEqual(payload._createdAttachmentPaths, []);
});

test('failed email creation removes attachment files created by the current ingest', async () => {
    const originalFindClaim = imapSync.findUidClaim;
    const originalParse = imapSync.parseRawEmailPayload;
    const originalResolve = imapSync.resolveExistingMessage;
    const originalCreate = imapSync.createEmailWithTicketAndClaim;
    const originalReferenceCheck = imapSync.isAttachmentPathReferenced;
    const originalCleanupLock = imapSync.acquireAttachmentCleanupLock;
    const originalManifestDir = imapSync.attachmentManifestDir;
    const manifestRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'imap-sync-failed-manifest-'));
    const account = makeAccount();
    const payload = makeParsedPayload({
        hasAttachment: true,
        attachments: [{
            filename: 'failed-create.txt',
            size: 4,
            contentType: 'text/plain',
            _content: Buffer.from('test'),
        }],
    });
    let createdFilePath = null;

    imapSync.findUidClaim = async () => null;
    imapSync.parseRawEmailPayload = async () => payload;
    imapSync.resolveExistingMessage = async () => ({ status: 'new', messageId: payload.messageId });
    imapSync.isAttachmentPathReferenced = async () => false;
    imapSync.acquireAttachmentCleanupLock = async () => ({
        acquired: true,
        release: async () => {},
    });
    imapSync.attachmentManifestDir = manifestRoot;
    imapSync.createEmailWithTicketAndClaim = async persistedPayload => {
        persistedPayload._attachmentStagingId = imapSync.attachmentStaging.createManifestId();
        await imapSync.persistParsedAttachments(persistedPayload);
        createdFilePath = path.join(UPLOADS_DIR, path.basename(persistedPayload.attachments[0].path));
        assert.equal(fs.existsSync(createdFilePath), true);
        throw new Error('forced_create_failure');
    };

    try {
        const outcome = await imapSync.processMessageWithOutcome({
            attributes: { uid: payload.imapUid },
            parts: [{ which: '', body: Buffer.from('raw') }],
        }, account, 'INBOX', {
            uidContext: {
                mailboxFingerprint: buildMailboxFingerprint(account),
                uidValidity: 1,
                uidValidityKnown: true,
            },
        });

        assert.deepEqual(outcome, {
            status: 'failed',
            uid: payload.imapUid,
            error: 'forced_create_failure',
        });
        assert.ok(createdFilePath);
        assert.equal(fs.existsSync(createdFilePath), false);
        assert.deepEqual(payload._createdAttachmentPaths, []);
    } finally {
        imapSync.findUidClaim = originalFindClaim;
        imapSync.parseRawEmailPayload = originalParse;
        imapSync.resolveExistingMessage = originalResolve;
        imapSync.createEmailWithTicketAndClaim = originalCreate;
        imapSync.isAttachmentPathReferenced = originalReferenceCheck;
        imapSync.acquireAttachmentCleanupLock = originalCleanupLock;
        imapSync.attachmentManifestDir = originalManifestDir;
        fs.rmSync(manifestRoot, { recursive: true, force: true });
        if (createdFilePath && fs.existsSync(createdFilePath)) fs.unlinkSync(createdFilePath);
    }
});

test('email transaction locks an attachment manifest before files are persisted', async () => {
    const originals = {
        transaction: sequelize.transaction,
        acquireAttachmentTransactionLock: imapSync.acquireAttachmentTransactionLock,
        persistParsedAttachments: imapSync.persistParsedAttachments,
        recordNewEmailNotificationFacts: imapSync.recordNewEmailNotificationFacts,
        createEmail: Email.create,
    };
    const transaction = { id: 'mail-transaction' };
    const payload = makeParsedPayload({
        folder: 'Archive',
        hasAttachment: true,
        attachments: [{
            filename: 'locked.txt',
            size: 6,
            contentType: 'text/plain',
            _content: Buffer.from('locked'),
        }],
    });
    const order = [];

    sequelize.transaction = async callback => {
        order.push('transaction-start');
        const result = await callback(transaction);
        order.push('transaction-commit');
        return result;
    };
    imapSync.acquireAttachmentTransactionLock = async (manifestId, suppliedTransaction) => {
        assert.match(manifestId, /^[a-f0-9-]{36}$/);
        assert.equal(suppliedTransaction, transaction);
        order.push('attachment-lock');
    };
    imapSync.persistParsedAttachments = persistedPayload => {
        assert.ok(persistedPayload._attachmentStagingId);
        order.push('attachment-persist');
        persistedPayload.attachments = [];
    };
    Email.create = async (_values, options) => {
        assert.equal(options.transaction, transaction);
        order.push('email-create');
        return { id: 912, direction: 'incoming' };
    };
    imapSync.recordNewEmailNotificationFacts = async (_email, _payload, _context, suppliedTransaction) => {
        assert.equal(suppliedTransaction, transaction);
        order.push('notification-facts');
    };

    try {
        const email = await imapSync.createEmailWithTicketAndClaim(
            payload,
            null,
            payload.messageId,
        );
        assert.equal(email.id, 912);
        assert.deepEqual(order, [
            'transaction-start',
            'attachment-lock',
            'attachment-persist',
            'email-create',
            'notification-facts',
            'transaction-commit',
        ]);
    } finally {
        sequelize.transaction = originals.transaction;
        imapSync.acquireAttachmentTransactionLock = originals.acquireAttachmentTransactionLock;
        imapSync.persistParsedAttachments = originals.persistParsedAttachments;
        imapSync.recordNewEmailNotificationFacts = originals.recordNewEmailNotificationFacts;
        Email.create = originals.createEmail;
    }
});

test('attachment cleanup failure preserves the original email creation failure', async () => {
    const originals = {
        findUidClaim: imapSync.findUidClaim,
        parseRawEmailPayload: imapSync.parseRawEmailPayload,
        resolveExistingMessage: imapSync.resolveExistingMessage,
        persistParsedAttachments: imapSync.persistParsedAttachments,
        createEmailWithTicketAndClaim: imapSync.createEmailWithTicketAndClaim,
        discardParsedAttachments: imapSync.discardParsedAttachments,
    };
    const account = makeAccount();
    const payload = makeParsedPayload({ hasAttachment: true, attachments: [] });
    let cleanupCalls = 0;

    imapSync.findUidClaim = async () => null;
    imapSync.parseRawEmailPayload = async () => payload;
    imapSync.resolveExistingMessage = async () => ({ status: 'new', messageId: payload.messageId });
    imapSync.persistParsedAttachments = parsedPayload => {
        parsedPayload._createdAttachmentPaths = ['/api/uploads/deferred-cleanup.bin'];
        parsedPayload._attachmentStagingManifestPath = '/private/deferred-cleanup.json';
    };
    imapSync.createEmailWithTicketAndClaim = async () => {
        throw new Error('original_create_failure');
    };
    imapSync.discardParsedAttachments = async () => {
        cleanupCalls += 1;
        return { removed: 0, failed: 1 };
    };

    try {
        const outcome = await imapSync.processMessageWithOutcome({
            attributes: { uid: payload.imapUid },
            parts: [{ which: '', body: Buffer.from('raw') }],
        }, account, 'INBOX', {
            uidContext: {
                mailboxFingerprint: buildMailboxFingerprint(account),
                uidValidity: 1,
                uidValidityKnown: true,
            },
        });
        assert.deepEqual(outcome, {
            status: 'failed',
            uid: payload.imapUid,
            error: 'original_create_failure',
        });
        assert.equal(cleanupCalls, 1);
    } finally {
        Object.assign(imapSync, originals);
    }
});

test('owned-manifest finalization failure does not change a saved email result', async () => {
    const originals = {
        findUidClaim: imapSync.findUidClaim,
        parseRawEmailPayload: imapSync.parseRawEmailPayload,
        resolveExistingMessage: imapSync.resolveExistingMessage,
        persistParsedAttachments: imapSync.persistParsedAttachments,
        createEmailWithTicketAndClaim: imapSync.createEmailWithTicketAndClaim,
        finalizeParsedAttachments: imapSync.finalizeParsedAttachments,
        processIncomingEmailAutomations: imapSync.processIncomingEmailAutomations,
    };
    const account = makeAccount();
    const payload = makeParsedPayload({ hasAttachment: false, attachments: [] });
    const saved = { id: 991, direction: 'incoming' };
    let automationsCalled = false;

    imapSync.findUidClaim = async () => null;
    imapSync.parseRawEmailPayload = async () => payload;
    imapSync.resolveExistingMessage = async () => ({ status: 'new', messageId: payload.messageId });
    imapSync.persistParsedAttachments = () => {};
    imapSync.createEmailWithTicketAndClaim = async () => saved;
    imapSync.finalizeParsedAttachments = () => false;
    imapSync.processIncomingEmailAutomations = () => {
        automationsCalled = true;
    };

    try {
        const outcome = await imapSync.processMessageWithOutcome({
            attributes: { uid: payload.imapUid },
            parts: [{ which: '', body: Buffer.from('raw') }],
        }, account, 'INBOX', {
            uidContext: {
                mailboxFingerprint: buildMailboxFingerprint(account),
                uidValidity: 1,
                uidValidityKnown: true,
            },
        });
        assert.deepEqual(outcome, { status: 'saved', uid: payload.imapUid, emailId: saved.id });
        assert.equal(automationsCalled, true);
    } finally {
        Object.assign(imapSync, originals);
    }
});

test('claim binding preserves an AI-restored inbox location', async () => {
    const originalEnsure = imapSync.ensureUidClaimForExisting;
    const originalFindEmail = Email.findByPk;
    const originalTransaction = sequelize.transaction;
    const payload = makeParsedPayload({ folder: '垃圾邮件' });
    let updateCalled = false;
    const owner = makeStoredEmail({
        folder: 'INBOX',
        spamAnalyzed: true,
        spamAnalysisResult: { isLegitimate: true },
        update: async () => {
            updateCalled = true;
        },
    });
    const identity = {
        accountId: payload.accountId,
        folder: payload.folder,
        mailboxFingerprint: 'sha256:test',
        uidValidity: 1,
        uidValidityKnown: true,
        imapUid: payload.imapUid,
    };
    const transaction = { LOCK: { UPDATE: 'UPDATE' } };

    sequelize.transaction = async callback => callback(transaction);
    imapSync.ensureUidClaimForExisting = async () => ({ emailId: owner.id });
    Email.findByPk = async () => owner;

    try {
        const result = await imapSync.bindUidClaimToExisting(identity, owner, payload, {
            syncSourceLocation: true,
        });
        assert.equal(result, owner);
        assert.equal(owner.folder, 'INBOX');
        assert.equal(updateCalled, false);
    } finally {
        imapSync.ensureUidClaimForExisting = originalEnsure;
        Email.findByPk = originalFindEmail;
        sequelize.transaction = originalTransaction;
    }
});

test('unknown UID identity does not use mailbox fingerprint', () => {
    const account = makeAccount();
    const identity = buildUidIdentity({
        account,
        folder: 'INBOX',
        imapUid: 99,
        uidContext: { mailboxFingerprint: buildMailboxFingerprint(account), uidValidityKnown: false },
    });

    assert.equal(identity.uidValidityKnown, false);
    assert.equal(identity.mailboxFingerprint, null);
    assert.equal(identity.uidValidity, null);
});

test('unknown-generation generated ids include source content identity', () => {
    const identity = {
        accountId: 4,
        folder: 'INBOX',
        uidValidityKnown: false,
        imapUid: 99,
    };
    const first = imapSync.buildGeneratedMessageId({
        accountId: 4,
        folder: 'INBOX',
        imapUid: 99,
        identity,
        sourceContentHash: 'a'.repeat(64),
    });
    const second = imapSync.buildGeneratedMessageId({
        accountId: 4,
        folder: 'INBOX',
        imapUid: 99,
        identity,
        sourceContentHash: 'b'.repeat(64),
    });

    assert.notEqual(first, second);
    assert.match(first, /^gen-4-INBOX-99-a{32}$/);
});

test('unknown-generation UID claim is only reused after strict parsed-message validation', async () => {
    const originalFindClaim = imapSync.findUidClaim;
    const originalParse = imapSync.parseRawEmailPayload;
    const originalBind = imapSync.bindUidClaimToExisting;
    const originalResolve = imapSync.resolveExistingMessage;
    const originalFindByPk = Email.findByPk;
    const account = makeAccount();
    const stored = makeStoredEmail();
    const payload = makeParsedPayload();
    let parsed = false;
    let boundPayload = null;

    imapSync.findUidClaim = async () => ({ emailId: stored.id });
    Email.findByPk = async () => stored;
    imapSync.parseRawEmailPayload = async () => {
        parsed = true;
        return payload;
    };
    imapSync.bindUidClaimToExisting = async (_identity, _candidate, parsedPayload) => {
        boundPayload = parsedPayload;
        return stored;
    };
    imapSync.resolveExistingMessage = async () => {
        throw new Error('Message-ID resolution should not run after a strict UID candidate match');
    };

    try {
        const outcome = await imapSync.processMessageWithOutcome({
            attributes: { uid: payload.imapUid },
            parts: [{ which: '', body: Buffer.from('raw') }],
        }, account, 'INBOX', {
            uidContext: { uidValidityKnown: false },
        });

        assert.equal(parsed, true);
        assert.equal(boundPayload, payload);
        assert.deepEqual(outcome, { status: 'existing', uid: payload.imapUid, emailId: stored.id });
    } finally {
        imapSync.findUidClaim = originalFindClaim;
        imapSync.parseRawEmailPayload = originalParse;
        imapSync.bindUidClaimToExisting = originalBind;
        imapSync.resolveExistingMessage = originalResolve;
        Email.findByPk = originalFindByPk;
    }
});

test('unknown-generation UID reuse with different content creates an unclaimed independent email', async () => {
    const originalFindClaim = imapSync.findUidClaim;
    const originalParse = imapSync.parseRawEmailPayload;
    const originalResolve = imapSync.resolveExistingMessage;
    const originalCreate = imapSync.createEmailWithTicketAndClaim;
    const originalAutomations = imapSync.processIncomingEmailAutomations;
    const originalFindByPk = Email.findByPk;
    const account = makeAccount();
    const stored = makeStoredEmail();
    const payload = makeParsedPayload({
        rfcMessageId: '<new-generation@example.com>',
        messageId: '<new-generation@example.com>',
        body: 'different generation body',
        htmlBody: '<p>different generation body</p>',
        _sourceContentHash: 'c'.repeat(64),
    });
    let resolveIdentity = 'not-called';
    let createIdentity = 'not-called';
    let automationEmailId = null;

    imapSync.findUidClaim = async () => ({ emailId: stored.id });
    Email.findByPk = async () => stored;
    imapSync.parseRawEmailPayload = async () => payload;
    imapSync.resolveExistingMessage = async (_payload, identity) => {
        resolveIdentity = identity;
        return { status: 'new', messageId: payload.messageId };
    };
    imapSync.createEmailWithTicketAndClaim = async (_payload, identity) => {
        createIdentity = identity;
        return { id: 22222 };
    };
    imapSync.processIncomingEmailAutomations = email => {
        automationEmailId = email.id;
    };

    try {
        const outcome = await imapSync.processMessageWithOutcome({
            attributes: { uid: payload.imapUid },
            parts: [{ which: '', body: Buffer.from('different raw') }],
        }, account, 'INBOX', {
            uidContext: { uidValidityKnown: false },
        });

        assert.equal(resolveIdentity, null);
        assert.equal(createIdentity, null);
        assert.equal(automationEmailId, 22222);
        assert.deepEqual(outcome, { status: 'saved', uid: payload.imapUid, emailId: 22222 });
    } finally {
        imapSync.findUidClaim = originalFindClaim;
        imapSync.parseRawEmailPayload = originalParse;
        imapSync.resolveExistingMessage = originalResolve;
        imapSync.createEmailWithTicketAndClaim = originalCreate;
        imapSync.processIncomingEmailAutomations = originalAutomations;
        Email.findByPk = originalFindByPk;
    }
});

test('known claim lookup keeps mailbox generation in where clause', () => {
    const account = makeAccount();
    const identity = buildUidIdentity({
        account,
        folder: 'INBOX',
        imapUid: '1781693954',
        uidContext: {
            mailboxFingerprint: buildMailboxFingerprint(account),
            uidValidity: 7,
            uidValidityKnown: true,
        },
    });

    assert.deepEqual(buildClaimWhere(identity), {
        accountId: 4,
        folder: 'INBOX',
        mailboxFingerprint: buildMailboxFingerprint(account),
        uidValidity: 7,
        uidValidityKnown: true,
        imapUid: 1781693954,
    });
});

test('provider cutover resets UID discovery even when UIDVALIDITY is reused', () => {
    const oldAccount = makeAccount({ imapHost: 'imap.mail-b.example.com' });
    const newAccount = makeAccount({ imapHost: 'imap.mail-a.example.com' });
    const folderState = {
        mailboxFingerprint: buildMailboxFingerprint(oldAccount),
        uidValidity: 7,
        uidValidityKnown: true,
        uidScanHighWater: 200,
        uidDiscoveryNextSeq: 0,
        uidDiscoveryComplete: true,
        latestSeqSynced: 1,
    };
    const metadata = normalizeFolderUidMetadata({ uidvalidity: 7, uidnext: 201 }, newAccount);

    const context = imapSync.prepareFolderUidState(folderState, metadata, 1);

    assert.equal(context.generationChanged, true);
    assert.equal(folderState.mailboxFingerprint, buildMailboxFingerprint(newAccount));
    assert.equal(folderState.uidValidity, 7);
    assert.equal(folderState.uidScanHighWater, null);
    assert.equal(folderState.uidDiscoveryNextSeq, 1);
    assert.equal(folderState.uidDiscoveryComplete, false);
});

test('UID scan high-water treats missing UIDs as gaps and returned failures as blockers', () => {
    const folderState = { uidScanHighWater: 0 };

    imapSync.advanceUidScanHighWater(folderState, 100, [
        { uid: 10, status: 'existing' },
        { uid: 50, status: 'saved' },
    ]);
    assert.equal(folderState.uidScanHighWater, 100);

    imapSync.advanceUidScanHighWater(folderState, 200, [
        { uid: 150, status: 'failed' },
        { uid: 180, status: 'saved' },
    ]);
    assert.equal(folderState.uidScanHighWater, 149);
});

test('full sync failed UID outcome does not mark discovery complete', () => {
    const folderState = { uidScanHighWater: 0 };
    const uidNext = 201;

    imapSync.advanceUidScanHighWater(folderState, uidNext - 1, [
        { uid: 150, status: 'failed' },
        { uid: 180, status: 'saved' },
    ]);

    const hasFailedUid = folderState.uidScanHighWater < uidNext - 1;
    assert.equal(folderState.uidScanHighWater, 149);
    assert.equal(hasFailedUid, true);
});

test('header-only recovery returns failed outcome when header body is missing', async () => {
    const fakeConnection = {
        imap: {
            seq: {
                fetch() {
                    const handlers = {};
                    const fetch = {
                        on(event, handler) {
                            handlers[event] = handler;
                            return fetch;
                        },
                        once(event, handler) {
                            handlers[event] = handler;
                            return fetch;
                        },
                    };
                    setImmediate(() => {
                        const msgHandlers = {};
                        const msg = {
                            on(event, handler) {
                                msgHandlers[event] = handler;
                                return msg;
                            },
                            once(event, handler) {
                                msgHandlers[event] = handler;
                                return msg;
                            },
                        };
                        handlers.message(msg, 3);
                        msgHandlers.attributes?.({ uid: '1781693954' });
                        msgHandlers.end?.();
                        handlers.end?.();
                    });
                    return fetch;
                },
            },
        },
        end() {},
    };

    const outcome = await imapSync.fetchHeaderOnlySequence({
        connection: fakeConnection,
        account: makeAccount(),
        folderName: 'INBOX',
        seq: 3,
        uidContext: {
            mailboxFingerprint: buildMailboxFingerprint(makeAccount()),
            uidValidity: 7,
            uidValidityKnown: true,
        },
    });

    assert.deepEqual(outcome, {
        status: 'failed',
        uid: 1781693954,
        error: 'missing_header_raw',
    });
});

test('header-only recovery does not fall back to sequence when UID is missing', async () => {
    const fakeConnection = {
        imap: {
            seq: {
                fetch() {
                    const handlers = {};
                    const fetch = {
                        on(event, handler) {
                            handlers[event] = handler;
                            return fetch;
                        },
                        once(event, handler) {
                            handlers[event] = handler;
                            return fetch;
                        },
                    };
                    setImmediate(() => {
                        const msgHandlers = {};
                        const msg = {
                            on(event, handler) {
                                msgHandlers[event] = handler;
                                return msg;
                            },
                            once(event, handler) {
                                msgHandlers[event] = handler;
                                return msg;
                            },
                        };
                        handlers.message(msg, 9);
                        msgHandlers.end?.();
                        handlers.end?.();
                    });
                    return fetch;
                },
            },
        },
        end() {},
    };

    const outcome = await imapSync.fetchHeaderOnlySequence({
        connection: fakeConnection,
        account: makeAccount(),
        folderName: 'INBOX',
        seq: 9,
        uidContext: {
            mailboxFingerprint: buildMailboxFingerprint(makeAccount()),
            uidValidity: 7,
            uidValidityKnown: true,
        },
    });

    assert.deepEqual(outcome, {
        status: 'failed',
        uid: null,
        error: 'missing_header_raw',
    });
});

test('header-only recovery with header raw but missing UID does not process message', async () => {
    let processCalled = false;
    const originalProcess = imapSync.processMessageWithOutcome;
    imapSync.processMessageWithOutcome = async () => {
        processCalled = true;
        return { status: 'saved', uid: null };
    };

    const fakeConnection = {
        imap: {
            seq: {
                fetch() {
                    const handlers = {};
                    const fetch = {
                        on(event, handler) {
                            handlers[event] = handler;
                            return fetch;
                        },
                        once(event, handler) {
                            handlers[event] = handler;
                            return fetch;
                        },
                    };
                    setImmediate(() => {
                        const msgHandlers = {};
                        const msg = {
                            on(event, handler) {
                                msgHandlers[event] = handler;
                                return msg;
                            },
                            once(event, handler) {
                                msgHandlers[event] = handler;
                                return msg;
                            },
                        };
                        handlers.message(msg, 10);

                        const streamHandlers = {};
                        const stream = {
                            on(event, handler) {
                                streamHandlers[event] = handler;
                                return stream;
                            },
                            once(event, handler) {
                                streamHandlers[event] = handler;
                                return stream;
                            },
                        };
                        msgHandlers.body?.(stream);
                        streamHandlers.data?.(Buffer.from('Subject: Header only\r\n'));
                        streamHandlers.end?.();
                        msgHandlers.end?.();
                        handlers.end?.();
                    });
                    return fetch;
                },
            },
        },
        end() {},
    };

    try {
        const outcome = await imapSync.fetchHeaderOnlySequence({
            connection: fakeConnection,
            account: makeAccount(),
            folderName: 'INBOX',
            seq: 10,
            uidContext: {
                mailboxFingerprint: buildMailboxFingerprint(makeAccount()),
                uidValidity: 7,
                uidValidityKnown: true,
            },
        });

        assert.deepEqual(outcome, {
            status: 'failed',
            uid: null,
            error: 'missing_uid',
        });
        assert.equal(processCalled, false);
    } finally {
        imapSync.processMessageWithOutcome = originalProcess;
    }
});

test('known mailbox generation rejects raw messages without UID before parsing', async () => {
    const account = makeAccount();
    const outcome = await imapSync.processMessageWithOutcome(
        {
            attributes: {},
            parts: [{ which: '', body: Buffer.from('Subject: Missing UID\r\n\r\nBody') }],
        },
        account,
        'INBOX',
        {
            uidContext: {
                mailboxFingerprint: buildMailboxFingerprint(account),
                uidValidity: 7,
                uidValidityKnown: true,
            },
        }
    );

    assert.deepEqual(outcome, {
        status: 'failed',
        uid: null,
        error: 'missing_uid',
    });
});

test('sequence fetch returns failed UID outcome when message body is missing', async () => {
    const fakeConnection = {
        imap: {
            seq: {
                fetch() {
                    const handlers = {};
                    const fetch = {
                        on(event, handler) {
                            handlers[event] = handler;
                            return fetch;
                        },
                        once(event, handler) {
                            handlers[event] = handler;
                            return fetch;
                        },
                    };
                    setImmediate(() => {
                        const msgHandlers = {};
                        const msg = {
                            on(event, handler) {
                                msgHandlers[event] = handler;
                                return msg;
                            },
                            once(event, handler) {
                                msgHandlers[event] = handler;
                                return msg;
                            },
                        };
                        handlers.message(msg, 1);
                        msgHandlers.attributes?.({ uid: '1781693954' });
                        msgHandlers.end?.();
                        handlers.end?.();
                    });
                    return fetch;
                },
            },
        },
        end() {},
    };

    const result = await imapSync.fetchAndProcessSequenceRange({
        connection: fakeConnection,
        account: makeAccount(),
        folderName: 'INBOX',
        seqStart: 1,
        seqEnd: 1,
        uidContext: {
            mailboxFingerprint: buildMailboxFingerprint(makeAccount()),
            uidValidity: 7,
            uidValidityKnown: true,
        },
    });

    assert.equal(result.processedCount, 1);
    assert.equal(result.savedCount, 0);
    assert.deepEqual(result.outcomes, [
        { status: 'failed', uid: 1781693954, error: 'missing_raw_message' },
    ]);

    const folderState = { uidScanHighWater: 0 };
    imapSync.advanceUidScanHighWater(folderState, 1781693954, result.outcomes);
    assert.equal(folderState.uidScanHighWater, 1781693953);
});

test('BIGINT UID strings are parsed as valid positive IMAP UIDs', () => {
    const identity = buildUidIdentity({
        account: makeAccount(),
        folder: 'INBOX',
        imapUid: '1781693954',
        uidContext: { uidValidityKnown: false },
    });

    assert.equal(identity.imapUid, 1781693954);
});

test('large IMAP UIDs stay in claims and are not written to legacy Emails.imapUid', () => {
    assert.equal(toEmailImapUid(1781693954), 1781693954);
    assert.equal(toEmailImapUid('2147483647'), 2147483647);
    assert.equal(toEmailImapUid('2147483648'), null);
});

test('source UID lookup uses a claim only when its generation matches the open folder', async () => {
    const originalFindOne = EmailImapUidClaim.findOne;
    const calls = [];
    EmailImapUidClaim.findOne = async (query) => {
        calls.push(query.where);
        return { imapUid: '2147483648' };
    };

    try {
        const uid = await imapSync.getEmailSourceUid({ id: 123, imapUid: null }, {
            account: { id: 4 },
            folder: 'INBOX',
            uidMetadata: { mailboxFingerprint: 'sha256:current', uidValidity: 9, uidValidityKnown: true },
        });
        assert.equal(uid, 2147483648);
        assert.deepEqual(calls, [{
            emailId: 123,
            accountId: 4,
            folder: 'INBOX',
            mailboxFingerprint: 'sha256:current',
            uidValidity: 9,
            uidValidityKnown: true,
        }]);
    } finally {
        EmailImapUidClaim.findOne = originalFindOne;
    }
});

test('source UID lookup refuses the legacy email UID without a matching generation claim', async () => {
    const originalFindOne = EmailImapUidClaim.findOne;
    EmailImapUidClaim.findOne = async () => null;

    try {
        const uid = await imapSync.getEmailSourceUid({ id: 124, imapUid: 42 }, {
            account: { id: 4 },
            folder: 'INBOX',
            uidMetadata: { mailboxFingerprint: 'sha256:current', uidValidity: 9, uidValidityKnown: true },
        });
        assert.equal(uid, null);
    } finally {
        EmailImapUidClaim.findOne = originalFindOne;
    }
});

test('sync queue merges same-priority IDLE requests for the same account', () => {
    const originalQueue = imapSync._syncQueue;
    const originalRealtimeQueue = imapSync._realtimeQueue;
    const originalProcessing = imapSync._processingQueue;
    const originalProcessingRealtime = imapSync._processingRealtimeQueue;
    const originalSyncInProgress = imapSync.syncInProgress;
    const account = makeAccount({ id: 44, email: 'queue@example.com' });

    imapSync._syncQueue = new Map();
    imapSync._realtimeQueue = new Map();
    imapSync._processingQueue = true;
    imapSync._processingRealtimeQueue = true;
    imapSync.syncInProgress = false;

    try {
        const first = imapSync.enqueueSync(account, 10, {
            incrementalOnly: true,
            folders: ['INBOX'],
            maxNewMessages: 20,
            skipOverlapScan: false,
            source: 'idle',
        });
        const second = imapSync.enqueueSync(account, 10, {
            incrementalOnly: true,
            folders: ['INBOX'],
            maxNewMessages: 1,
            skipOverlapScan: true,
            source: 'idle',
        });

        assert.equal(first, true);
        assert.equal(second, false);
        assert.equal(imapSync._syncQueue.size, 0);
        assert.equal(imapSync._realtimeQueue.size, 1);
        assert.deepEqual(imapSync._realtimeQueue.get('44:INBOX').options, {
            incrementalOnly: true,
            folders: ['INBOX'],
            maxNewMessages: 20,
            skipOverlapScan: false,
            source: 'idle',
        });
    } finally {
        imapSync._syncQueue = originalQueue;
        imapSync._realtimeQueue = originalRealtimeQueue;
        imapSync._processingQueue = originalProcessing;
        imapSync._processingRealtimeQueue = originalProcessingRealtime;
        imapSync.syncInProgress = originalSyncInProgress;
    }
});

test('realtime INBOX queue is processed independently of legacy global sync lock', async () => {
    const originalSyncFolder = imapSync.syncFolder;
    const originalRealtimeQueue = imapSync._realtimeQueue;
    const originalProcessingRealtime = imapSync._processingRealtimeQueue;
    const originalSyncInProgress = imapSync.syncInProgress;
    const account = makeAccount({ id: 45, email: 'realtime@example.com' });
    const calls = [];

    imapSync._realtimeQueue = new Map();
    imapSync._processingRealtimeQueue = false;
    imapSync.syncInProgress = true;
    imapSync.syncFolder = async (...args) => {
        calls.push(args);
        return { skipped: false };
    };

    try {
        const enqueued = imapSync.enqueueSync(account, 10, {
            incrementalOnly: true,
            folders: ['INBOX'],
            maxNewMessages: 20,
            skipOverlapScan: false,
            source: 'idle',
        });
        await new Promise(resolve => setImmediate(resolve));
        await new Promise(resolve => setImmediate(resolve));

        assert.equal(enqueued, true);
        assert.equal(calls.length, 1);
        assert.equal(calls[0][0], account);
        assert.equal(calls[0][1], 'INBOX');
        assert.equal(calls[0][2], 'realtime');
    } finally {
        imapSync.syncFolder = originalSyncFolder;
        imapSync._realtimeQueue = originalRealtimeQueue;
        imapSync._processingRealtimeQueue = originalProcessingRealtime;
        imapSync.syncInProgress = originalSyncInProgress;
    }
});

test('realtime queue skips blocked account and continues other accounts', async () => {
    const originalSyncFolder = imapSync.syncFolder;
    const originalRealtimeQueue = imapSync._realtimeQueue;
    const originalProcessingRealtime = imapSync._processingRealtimeQueue;
    const originalScheduleRealtimeWorker = imapSync._scheduleRealtimeWorker;
    const firstAccount = makeAccount({ id: 51, email: 'blocked@example.com' });
    const secondAccount = makeAccount({ id: 52, email: 'ready@example.com' });
    const calls = [];
    let retryDelay = null;

    imapSync._realtimeQueue = new Map([
        [`${firstAccount.id}:INBOX`, {
            account: firstAccount,
            folder: 'INBOX',
            priority: 10,
            options: { folders: ['INBOX'], source: 'idle' },
            enqueuedAt: 1,
        }],
        [`${secondAccount.id}:INBOX`, {
            account: secondAccount,
            folder: 'INBOX',
            priority: 10,
            options: { folders: ['INBOX'], source: 'idle' },
            enqueuedAt: 2,
        }],
    ]);
    imapSync._processingRealtimeQueue = false;
    imapSync.syncFolder = async (account) => {
        calls.push(account.id);
        if (account.id === firstAccount.id) {
            return { skipped: true, reason: 'folder_lock_busy' };
        }
        return { skipped: false };
    };
    imapSync._scheduleRealtimeWorker = (delayMs) => {
        retryDelay = delayMs;
    };

    try {
        await imapSync._processRealtimeQueue();

        assert.deepEqual(calls, [firstAccount.id, secondAccount.id]);
        assert.equal(imapSync._realtimeQueue.size, 1);
        assert.equal(imapSync._realtimeQueue.has(`${firstAccount.id}:INBOX`), true);
        assert.equal(retryDelay, 1000);
    } finally {
        imapSync.syncFolder = originalSyncFolder;
        imapSync._realtimeQueue = originalRealtimeQueue;
        imapSync._processingRealtimeQueue = originalProcessingRealtime;
        imapSync._scheduleRealtimeWorker = originalScheduleRealtimeWorker;
    }
});

test('maintenance queue yields when same-account realtime INBOX work is pending', async () => {
    const originalQueue = imapSync._syncQueue;
    const originalRealtimeQueue = imapSync._realtimeQueue;
    const originalProcessing = imapSync._processingQueue;
    const originalSyncInProgress = imapSync.syncInProgress;
    const originalSyncAccount = imapSync.syncAccount;
    const originalSetTimeout = global.setTimeout;
    const originalClearTimeout = global.clearTimeout;
    const account = makeAccount({ id: 46, email: 'yield@example.com' });
    let syncAccountCalled = false;
    const timers = [];

    imapSync._syncQueue = new Map([[account.id, { account, priority: 0, options: {}, enqueuedAt: Date.now() }]]);
    imapSync._realtimeQueue = new Map([[`${account.id}:INBOX`, {
        account,
        folder: 'INBOX',
        priority: 10,
        options: { folders: ['INBOX'], source: 'idle' },
        enqueuedAt: Date.now(),
    }]]);
    imapSync._processingQueue = false;
    imapSync.syncInProgress = false;
    imapSync.syncAccount = async () => {
        syncAccountCalled = true;
        return { skipped: false };
    };
    global.setTimeout = (handler, ms) => {
        timers.push({ handler, ms });
        return { ms };
    };
    global.clearTimeout = () => {};

    try {
        await imapSync._processQueue();

        assert.equal(syncAccountCalled, false);
        assert.equal(imapSync._syncQueue.has(account.id), true);
        assert.equal(timers.length, 1);
    } finally {
        imapSync.syncAccount = originalSyncAccount;
        imapSync._syncQueue = originalQueue;
        imapSync._realtimeQueue = originalRealtimeQueue;
        imapSync._processingQueue = originalProcessing;
        imapSync.syncInProgress = originalSyncInProgress;
        global.setTimeout = originalSetTimeout;
        global.clearTimeout = originalClearTimeout;
    }
});

test('maintenance queue eventually advances after repeated realtime yields', async () => {
    const originalQueue = imapSync._syncQueue;
    const originalRealtimeQueue = imapSync._realtimeQueue;
    const originalYieldCounts = imapSync._maintenanceRealtimeYieldCounts;
    const originalProcessing = imapSync._processingQueue;
    const originalSyncInProgress = imapSync.syncInProgress;
    const originalSyncAccount = imapSync.syncAccount;
    const originalSetTimeout = global.setTimeout;
    const originalClearTimeout = global.clearTimeout;
    const account = makeAccount({ id: 49, email: 'fairness@example.com' });
    let syncAccountCalled = false;

    imapSync._syncQueue = new Map([[account.id, { account, priority: 0, options: {}, enqueuedAt: Date.now() }]]);
    imapSync._realtimeQueue = new Map([[`${account.id}:INBOX`, {
        account,
        folder: 'INBOX',
        priority: 10,
        options: { folders: ['INBOX'], source: 'idle' },
        enqueuedAt: Date.now(),
    }]]);
    imapSync._maintenanceRealtimeYieldCounts = new Map([[String(account.id), 3]]);
    imapSync._processingQueue = false;
    imapSync.syncInProgress = false;
    imapSync.syncAccount = async () => {
        syncAccountCalled = true;
        return { skipped: false };
    };
    global.setTimeout = () => ({});
    global.clearTimeout = () => {};

    try {
        await imapSync._processQueue();

        assert.equal(syncAccountCalled, true);
        assert.equal(imapSync._syncQueue.has(account.id), false);
        assert.equal(imapSync._maintenanceRealtimeYieldCounts.has(String(account.id)), false);
    } finally {
        imapSync.syncAccount = originalSyncAccount;
        imapSync._syncQueue = originalQueue;
        imapSync._realtimeQueue = originalRealtimeQueue;
        imapSync._maintenanceRealtimeYieldCounts = originalYieldCounts;
        imapSync._processingQueue = originalProcessing;
        imapSync.syncInProgress = originalSyncInProgress;
        global.setTimeout = originalSetTimeout;
        global.clearTimeout = originalClearTimeout;
    }
});

test('folder-scoped sync-state save preserves unrelated folder state', async () => {
    const originalLoad = imapSync.loadSyncState;
    const originalSave = imapSync.saveSyncState;
    let persisted = {
        accounts: {
            50: {
                folders: {
                    INBOX: { latestSeqSynced: 20, lastRunAt: 'realtime' },
                    '已发送': { latestSeqSynced: 5, lastRunAt: 'old-sent' },
                },
            },
        },
    };

    imapSync.loadSyncState = () => JSON.parse(JSON.stringify(persisted));
    imapSync.saveSyncState = (state) => {
        persisted = JSON.parse(JSON.stringify(state));
    };

    try {
        await imapSync.saveFolderSyncState(50, '已发送', { latestSeqSynced: 8, lastRunAt: 'maintenance' });

        assert.deepEqual(persisted.accounts[50].folders.INBOX, {
            latestSeqSynced: 20,
            lastRunAt: 'realtime',
        });
        assert.deepEqual(persisted.accounts[50].folders['已发送'], {
            latestSeqSynced: 8,
            lastRunAt: 'maintenance',
        });
    } finally {
        imapSync.loadSyncState = originalLoad;
        imapSync.saveSyncState = originalSave;
    }
});

test('folder and account fetch locks enforce scheduler concurrency boundaries', () => {
    const originalFolderLocks = imapSync._folderLocks;
    const originalFetchCounts = imapSync._accountFetchCounts;
    imapSync._folderLocks = new Set();
    imapSync._accountFetchCounts = new Map();

    try {
        const firstFolder = imapSync._tryAcquireFolderLock(47, 'INBOX');
        const secondFolder = imapSync._tryAcquireFolderLock(47, 'INBOX');
        const otherFolder = imapSync._tryAcquireFolderLock(47, '已发送');
        assert.ok(firstFolder);
        assert.equal(secondFolder, null);
        assert.ok(otherFolder);

        const firstSlot = imapSync._tryAcquireAccountFetchSlot(47);
        const secondSlot = imapSync._tryAcquireAccountFetchSlot(47);
        const thirdSlot = imapSync._tryAcquireAccountFetchSlot(47);
        assert.ok(firstSlot);
        assert.ok(secondSlot);
        assert.equal(thirdSlot, null);

        firstFolder.release();
        otherFolder.release();
        firstSlot.release();
        secondSlot.release();
        assert.equal(imapSync._folderLocks.size, 0);
        assert.equal(imapSync._accountFetchCounts.size, 0);
    } finally {
        imapSync._folderLocks = originalFolderLocks;
        imapSync._accountFetchCounts = originalFetchCounts;
    }
});

test('unique Message-ID creation race resolves existing email and attaches UID claim', async () => {
    const originalParse = imapSync.parseRawEmailPayload;
    const originalResolve = imapSync.resolveExistingMessage;
    const originalCreate = imapSync.createEmailWithTicketAndClaim;
    const originalFindClaim = imapSync.findUidClaim;
    const originalEnsureClaim = imapSync.ensureUidClaimForExisting;
    const originalFindEmail = Email.findOne;
    const originalFindEmailByPk = Email.findByPk;
    const originalTransaction = sequelize.transaction;
    const account = makeAccount({ id: 48, email: 'race@example.com' });
    const receivedAt = new Date('2026-09-02T09:00:00.000Z');
    const existingEmail = {
        id: 987,
        accountId: account.id,
        folder: 'INBOX',
        messageId: '<race@example.com>',
        from: 'a@example.com',
        to: 'race@example.com',
        subject: 'Race',
        body: 'race body',
        htmlBody: '<p>race body</p>',
        receivedAt,
        hasAttachment: false,
        attachments: [],
        direction: 'incoming',
    };
    const transaction = { LOCK: { UPDATE: 'UPDATE' } };
    let ensured = null;

    sequelize.transaction = async callback => callback(transaction);
    imapSync.parseRawEmailPayload = async () => ({
        accountId: account.id,
        folder: 'INBOX',
        imapUid: 77,
        rfcMessageId: '<race@example.com>',
        messageId: '<race@example.com>',
        from: 'a@example.com',
        to: 'race@example.com',
        subject: 'Race',
        body: 'race body',
        htmlBody: '<p>race body</p>',
        receivedAt,
        hasAttachment: false,
        attachments: [],
        direction: 'incoming',
    });
    imapSync.resolveExistingMessage = async () => ({ status: 'new', messageId: '<race@example.com>' });
    imapSync.createEmailWithTicketAndClaim = async () => {
        const error = new Error('duplicate key value violates unique constraint "Emails_messageId_key"');
        error.name = 'SequelizeUniqueConstraintError';
        throw error;
    };
    imapSync.findUidClaim = async () => null;
    imapSync.ensureUidClaimForExisting = async (identity, emailId) => {
        ensured = { identity, emailId };
        return { emailId };
    };
    Email.findOne = async (query) => {
        assert.deepEqual(query.where, { messageId: '<race@example.com>' });
        return existingEmail;
    };
    Email.findByPk = async (id, options) => {
        assert.equal(id, existingEmail.id);
        assert.equal(options.transaction, transaction);
        assert.equal(options.lock, transaction.LOCK.UPDATE);
        return existingEmail;
    };

    try {
        const outcome = await imapSync.processMessageWithOutcome({
            attributes: { uid: 77 },
            parts: [{ which: '', body: Buffer.from('raw') }],
        }, account, 'INBOX', {
            uidContext: {
                mailboxFingerprint: buildMailboxFingerprint(account),
                uidValidity: 1,
                uidValidityKnown: true,
            },
        });

        assert.equal(outcome.status, 'existing');
        assert.equal(outcome.emailId, existingEmail.id);
        assert.equal(ensured.emailId, existingEmail.id);
        assert.equal(ensured.identity.imapUid, 77);
    } finally {
        imapSync.parseRawEmailPayload = originalParse;
        imapSync.resolveExistingMessage = originalResolve;
        imapSync.createEmailWithTicketAndClaim = originalCreate;
        imapSync.findUidClaim = originalFindClaim;
        imapSync.ensureUidClaimForExisting = originalEnsureClaim;
        Email.findOne = originalFindEmail;
        Email.findByPk = originalFindEmailByPk;
        sequelize.transaction = originalTransaction;
    }
});

test('mergeSyncOptions preserves safest overlap and bounded largest new-message window', () => {
    const merged = mergeSyncOptions(
        { folders: ['INBOX'], maxNewMessages: 20, skipOverlapScan: false },
        { folders: ['INBOX', '垃圾邮件'], maxNewMessages: 600, skipOverlapScan: true }
    );

    assert.deepEqual(merged, {
        folders: ['INBOX', '垃圾邮件'],
        maxNewMessages: 500,
        skipOverlapScan: false,
    });
});

test('mergeSyncOptions does not narrow an all-folder sync to an IDLE INBOX-only sync', () => {
    const merged = mergeSyncOptions(
        { incrementalOnly: false, skipOverlapScan: false },
        { incrementalOnly: true, folders: ['INBOX'], maxNewMessages: 20, skipOverlapScan: false }
    );

    assert.deepEqual(merged, {
        incrementalOnly: true,
        maxNewMessages: 20,
        skipOverlapScan: false,
    });
    assert.equal(Object.prototype.hasOwnProperty.call(merged, 'folders'), false);
});

test('actual-message UID discovery is bounded by sequence page, not UID numeric span', () => {
    const folderState = {
        uidDiscoveryNextSeq: 1,
        uidDiscoveryComplete: false,
    };

    const window = imapSync.decideUidDiscoveryWindow(folderState, 1);

    assert.deepEqual(window, { seqStart: 1, seqEnd: 1 });
});

test('UID tail window handles high sparse UID without requiring full numeric scan', () => {
    const folderState = { uidScanHighWater: null };
    const window = imapSync.decideUidTailWindow(folderState, { uidNext: 1781693955 });

    assert.equal(window.windowEnd, 1781693954);
    assert.ok(window.windowStart > 1781693000);
});

test('v2 baseline schema defines generation-aware EmailImapUidClaims table and partial unique indexes', () => {
    const ddl = coreMigration._internal.CORE_DDL_STATEMENTS.join('\n');
    assert.equal(coreMigration.id, '20261228000000-v2-core-schema');
    assert.match(ddl, /CREATE TABLE IF NOT EXISTS "EmailImapUidClaims"/);
    assert.match(ddl, /"mailboxFingerprint" VARCHAR\(128\)/);
    assert.match(ddl, /"accountId", "folder", "mailboxFingerprint", "uidValidity", "imapUid"/);
    assert.match(ddl, /WHERE "uidValidityKnown" = true/i);
    assert.match(ddl, /WHERE "uidValidityKnown" = false/i);
});
