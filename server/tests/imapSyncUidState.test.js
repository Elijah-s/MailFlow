const test = require('node:test');
const assert = require('node:assert/strict');

const imapSync = require('../services/imapSync');
const migration = require('../migrations/20260618110000-create-email-imap-uid-claims');
const { Email, EmailImapUidClaim } = require('../models');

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
        email: 'support@example.test',
        username: 'support@example.test',
        imapHost: 'imap.example.test',
        imapPort: 993,
        ...overrides,
    };
}

test('mailbox fingerprint changes when provider identity changes and excludes password', () => {
    const base = makeAccount({ password: 'old-secret' });
    const sameMailboxNewPassword = makeAccount({ password: 'new-secret' });
    const newProvider = makeAccount({ imapHost: 'imap.feishu.cn' });

    assert.equal(buildMailboxFingerprint(base), buildMailboxFingerprint(sameMailboxNewPassword));
    assert.notEqual(buildMailboxFingerprint(base), buildMailboxFingerprint(newProvider));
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
    const oldAccount = makeAccount({ imapHost: 'imap.feishu.cn' });
    const newAccount = makeAccount({ imapHost: 'imap2.example.test' });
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
    const oldAccount = makeAccount({ imapHost: 'imap.feishu.cn' });
    const newAccount = makeAccount({ imapHost: 'imap2.example.test' });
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

test('source UID lookup falls back to claim when legacy email UID is empty', async () => {
    const originalFindOne = EmailImapUidClaim.findOne;
    EmailImapUidClaim.findOne = async (query) => {
        assert.deepEqual(query.where, { emailId: 123 });
        return { imapUid: '2147483648' };
    };

    try {
        const uid = await imapSync.getEmailSourceUid({ id: 123, imapUid: null });
        assert.equal(uid, 2147483648);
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

        assert.deepEqual(calls, [firstAccount.id, secondAccount.id, firstAccount.id]);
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

test('folder-scoped sync-state save preserves unrelated folder state', () => {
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
        imapSync.saveFolderSyncState(50, '已发送', { latestSeqSynced: 8, lastRunAt: 'maintenance' });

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
    const account = makeAccount({ id: 48, email: 'race@example.com' });
    const existingEmail = { id: 987 };
    let ensured = null;

    imapSync.parseRawEmailPayload = async () => ({
        accountId: account.id,
        folder: 'INBOX',
        imapUid: 77,
        messageId: '<race@example.com>',
        from: 'a@example.com',
        to: 'race@example.com',
        subject: 'Race',
        receivedAt: new Date(),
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
    };
    Email.findOne = async (query) => {
        assert.deepEqual(query.where, { messageId: '<race@example.com>' });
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

test('IMAP UID claim migration is canonical, generation-aware, and lock-bounded', async () => {
    const calls = [];
    const sequelize = {
        async query(sql, options) {
            calls.push({ sql: String(sql), options });
            return [[]];
        },
    };

    await migration.up({ sequelize, transaction: { id: 'tx' } });

    const combined = calls.map(call => call.sql).join('\n');
    assert.match(combined, /SET LOCAL lock_timeout = '5s'/);
    assert.match(combined, /SET LOCAL statement_timeout = '60s'/);
    assert.doesNotMatch(combined, /ALTER TABLE "Emails"\s+ALTER COLUMN "imapUid" TYPE BIGINT/);
    assert.match(combined, /"mailboxFingerprint" VARCHAR\(128\) NULL/);
    assert.match(combined, /ROW_NUMBER\(\) OVER/);
    assert.match(combined, /"accountId", "folder", "mailboxFingerprint", "uidValidity", "imapUid"/);
    assert.match(combined, /WHERE "uidValidityKnown" = TRUE/);
    assert.match(combined, /WHERE "uidValidityKnown" = FALSE/);
});
