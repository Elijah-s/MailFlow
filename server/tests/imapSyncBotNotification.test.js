const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const imaps = require('imap-simple');

const imapSync = require('../services/imapSync');

const {
    buildMailboxFingerprint,
    capturePreRunSyncState,
    createIngestContext,
    createLiveIngestContext,
    normalizeFolderUidMetadata,
    resolveMessageIngestContext,
} = imapSync._internal;

function makeAccount(overrides = {}) {
    return {
        id: 41,
        email: 'gamma@example.com',
        username: 'gamma@example.com',
        imapHost: 'imap.example.com',
        imapPort: 993,
        externalCode: 'GAMMA',
        ...overrides,
    };
}

test('missing ingest context is explicitly historical and invalid live combinations fail closed', () => {
    assert.deepEqual(createIngestContext(), {
        source: 'unknown',
        windowKind: 'baseline',
        notificationEligibility: 'historical',
    });
    assert.equal(
        createLiveIngestContext('unknown', 'live_seq_tail').notificationEligibility,
        'historical',
    );

    assert.throws(
        () => createIngestContext({
            source: 'cron',
            windowKind: 'backfill',
            notificationEligibility: 'live_new',
        }),
        /BOT_NOTIFICATION_INVALID_LIVE_INGEST_WINDOW/,
    );
    assert.throws(
        () => createIngestContext({
            source: 'cron',
            windowKind: 'live_uid_tail',
            notificationEligibility: 'live_new',
        }),
        /BOT_NOTIFICATION_INVALID_LIVE_UID_FLOOR/,
    );
});

test('pre-run state becomes stable only after mailbox generation and cursors already exist', () => {
    const account = makeAccount();
    const metadata = normalizeFolderUidMetadata({ uidvalidity: 7, uidnext: 103 }, account);
    const stable = capturePreRunSyncState({
        mailboxFingerprint: buildMailboxFingerprint(account),
        uidValidityKnown: true,
        uidValidity: 7,
        latestSeqSynced: 20,
        uidScanHighWater: 100,
    }, metadata);

    assert.equal(stable.generationStable, true);
    assert.equal(stable.hasStableSeqBaseline, true);
    assert.equal(stable.hasStableUidBaseline, true);

    const firstRun = capturePreRunSyncState({ latestSeqSynced: 20 }, metadata);
    assert.equal(firstRun.generationStable, false);
    assert.equal(firstRun.hasStableSeqBaseline, false);
    assert.equal(firstRun.hasStableUidBaseline, false);
});

test('matching fingerprint without UIDVALIDITY cannot establish a live sync generation', () => {
    const account = makeAccount();
    const metadata = normalizeFolderUidMetadata({ uidnext: 103 }, account);
    const state = capturePreRunSyncState({
        mailboxFingerprint: buildMailboxFingerprint(account),
        uidValidityKnown: false,
        uidValidity: null,
        latestSeqSynced: 20,
        uidScanHighWater: 100,
    }, metadata);

    assert.equal(state.generationStable, false);
    assert.equal(state.hasStableSeqBaseline, false);
    assert.equal(state.hasStableUidBaseline, false);
});

test('UID tail marks only UIDs above the pre-run high-water as live', async (t) => {
    const originalProcess = imapSync.processMessageWithOutcome;
    const seen = [];
    imapSync.processMessageWithOutcome = async (item, _account, _folder, options) => {
        seen.push({ uid: item.attributes.uid, ingestContext: options.ingestContext });
        return { status: 'saved', uid: item.attributes.uid };
    };
    t.after(() => {
        imapSync.processMessageWithOutcome = originalProcess;
    });

    const result = await imapSync.fetchAndProcessUidRange({
        connection: {
            search: async () => ([
                { attributes: { uid: 101 } },
                { attributes: { uid: 99 } },
            ]),
        },
        account: makeAccount(),
        folderName: 'INBOX',
        windowStart: 50,
        windowEnd: 101,
        uidContext: { uidValidityKnown: true, uidValidity: 7 },
        ingestContext: createLiveIngestContext('cron', 'live_uid_tail', {
            liveUidFloorExclusive: 100,
        }),
    });

    assert.equal(result.searchCompleted, true);
    assert.equal(result.windowStart, 50);
    assert.equal(result.windowEnd, 101);
    assert.deepEqual(seen.map(item => [
        item.uid,
        item.ingestContext.windowKind,
        item.ingestContext.notificationEligibility,
    ]), [
        [99, 'overlap', 'historical'],
        [101, 'live_uid_tail', 'live_new'],
    ]);
});

test('successful empty UID search advances only its searched boundary', async () => {
    const folderState = { uidScanHighWater: 100 };
    const result = await imapSync.fetchAndProcessUidRange({
        connection: { search: async () => [] },
        account: makeAccount(),
        folderName: 'INBOX',
        windowStart: 51,
        windowEnd: 120,
        ingestContext: createIngestContext(),
    });

    assert.equal(result.searchCompleted, true);
    assert.equal(imapSync.applyUidSearchResult(folderState, result), true);
    assert.equal(folderState.uidScanHighWater, 120);

    assert.equal(imapSync.applyUidSearchResult(folderState, {
        searchCompleted: false,
        windowEnd: 999,
        outcomes: [],
    }), false);
    assert.equal(folderState.uidScanHighWater, 120);
});

test('failed returned UID fences high-water before the failure', () => {
    const folderState = { uidScanHighWater: 100 };
    const applied = imapSync.applyUidSearchResult(folderState, {
        searchCompleted: true,
        windowEnd: 150,
        outcomes: [
            { uid: 130, status: 'failed' },
            { uid: 145, status: 'saved' },
        ],
    });

    assert.equal(applied, true);
    assert.equal(folderState.uidScanHighWater, 129);

    const unknownFailureState = { uidScanHighWater: 129 };
    imapSync.applyUidSearchResult(unknownFailureState, {
        searchCompleted: true,
        windowStart: 130,
        windowEnd: 180,
        outcomes: [{ uid: null, status: 'failed' }],
    });
    assert.equal(unknownFailureState.uidScanHighWater, 129);
});

test('unchanged sequence count still searches a new UID tail before advancing high-water', async (t) => {
    const account = makeAccount({ id: 42, imapHost: '1.1.1.1' });
    const fingerprint = buildMailboxFingerprint(account);
    const folderState = {
        latestSeqSynced: 10,
        backfillNextSeq: 0,
        fullyBackfilled: true,
        mailboxFingerprint: fingerprint,
        uidValidity: 7,
        uidValidityKnown: true,
        uidScanHighWater: 100,
        uidDiscoveryNextSeq: 0,
        uidDiscoveryComplete: true,
    };
    const state = { accounts: { '42': { folders: { INBOX: folderState } } } };
    const connection = new EventEmitter();
    connection.imap = new EventEmitter();
    const openedBox = {
        messages: { total: 10 },
        uidvalidity: 7,
        uidnext: 102,
    };
    connection.imap.status = (_folder, callback) => callback(null, { messages: { total: 10 } });
    connection.openBox = async () => openedBox;
    connection.end = () => {};

    const originalConnect = imaps.connect;
    const originalLoadState = imapSync.loadSyncState;
    const originalSaveState = imapSync.saveFolderSyncState;
    const originalUidFetch = imapSync.fetchAndProcessUidRange;
    const originalSeqFetch = imapSync.fetchSequenceRangeResilient;
    const calls = [];

    imaps.connect = async () => connection;
    imapSync.loadSyncState = () => state;
    imapSync.saveFolderSyncState = () => {};
    imapSync.fetchAndProcessUidRange = async input => {
        calls.push(['uid', input]);
        return {
            processedCount: 1,
            savedCount: 1,
            outcomes: [{ uid: 101, status: 'saved' }],
            searchCompleted: true,
            windowStart: input.windowStart,
            windowEnd: input.windowEnd,
        };
    };
    imapSync.fetchSequenceRangeResilient = async input => {
        calls.push(['seq', input]);
        return { processedCount: 0, savedCount: 0, outcomes: [] };
    };
    t.after(() => {
        imaps.connect = originalConnect;
        imapSync.loadSyncState = originalLoadState;
        imapSync.saveFolderSyncState = originalSaveState;
        imapSync.fetchAndProcessUidRange = originalUidFetch;
        imapSync.fetchSequenceRangeResilient = originalSeqFetch;
    });

    const result = await imapSync._syncFolderWithSourceLock(account, 'INBOX', 'realtime', {
        source: 'cron',
        skipOverlapScan: true,
    });

    assert.equal(result.saved, 1);
    assert.deepEqual(calls.map(call => call[0]), ['uid']);
    assert.equal(calls[0][1].windowEnd, 101);
    assert.equal(calls[0][1].ingestContext.windowKind, 'live_uid_tail');
    assert.equal(calls[0][1].ingestContext.notificationEligibility, 'live_new');
    assert.equal(folderState.uidScanHighWater, 101);
});

test('direct inbox creation records immutable ingress fact and evaluates one inbox event', async (t) => {
    const originalEventService = imapSync.botNotificationEventService;
    const originalSavepoint = imapSync.botNotificationSavepoint;
    const calls = [];
    const notificationTransaction = { id: 'notification-savepoint' };

    imapSync.botNotificationEventService = {
        recordIngressFact: async input => {
            calls.push(['fact', input]);
            return { status: 'created' };
        },
        recordInboxEntry: async input => {
            calls.push(['event', input]);
            return { status: 'created' };
        },
    };
    imapSync.botNotificationSavepoint = {
        runNotificationSavepoint: async input => input.callback(notificationTransaction),
    };
    t.after(() => {
        imapSync.botNotificationEventService = originalEventService;
        imapSync.botNotificationSavepoint = originalSavepoint;
    });

    const ingestContext = createLiveIngestContext('idle', 'live_seq_tail');
    await imapSync.recordNewEmailNotificationFacts(
        { id: 501 },
        { accountId: 41, direction: 'incoming', folder: 'INBOX' },
        ingestContext,
        { id: 'parent' },
    );

    assert.equal(calls.length, 2);
    assert.equal(calls[0][0], 'fact');
    assert.deepEqual({
        emailId: calls[0][1].emailId,
        accountId: calls[0][1].accountId,
        source: calls[0][1].source,
        windowKind: calls[0][1].windowKind,
        notificationEligibility: calls[0][1].notificationEligibility,
        transaction: calls[0][1].transaction,
    }, {
        emailId: 501,
        accountId: 41,
        source: 'idle',
        windowKind: 'live_seq_tail',
        notificationEligibility: 'live_new',
        transaction: notificationTransaction,
    });
    assert.equal(calls[1][0], 'event');
    assert.equal(calls[1][1].entryType, 'direct_inbox');
    assert.equal(calls[1][1].transaction, notificationTransaction);
});

test('incoming spam stores only ingress fact and outgoing messages store no notification fact', async (t) => {
    const originalEventService = imapSync.botNotificationEventService;
    const originalSavepoint = imapSync.botNotificationSavepoint;
    const calls = [];

    imapSync.botNotificationEventService = {
        recordIngressFact: async input => calls.push(['fact', input]),
        recordInboxEntry: async input => calls.push(['event', input]),
    };
    imapSync.botNotificationSavepoint = {
        runNotificationSavepoint: async input => input.callback({ id: 'savepoint' }),
    };
    t.after(() => {
        imapSync.botNotificationEventService = originalEventService;
        imapSync.botNotificationSavepoint = originalSavepoint;
    });

    await imapSync.recordNewEmailNotificationFacts(
        { id: 502 },
        { accountId: 41, direction: 'incoming', folder: 'Spam' },
        createIngestContext({ source: 'cron', windowKind: 'backfill' }),
        { id: 'parent' },
    );
    await imapSync.recordNewEmailNotificationFacts(
        { id: 503 },
        { accountId: 41, direction: 'outgoing', folder: 'INBOX' },
        createLiveIngestContext('cron', 'live_seq_tail'),
        { id: 'parent' },
    );

    assert.deepEqual(calls.map(call => call[0]), ['fact']);
    assert.equal(calls[0][1].notificationEligibility, 'historical');
});

test('UID message context resolver never upgrades overlap or missing UIDs to live', () => {
    const liveTail = createLiveIngestContext('startup', 'live_uid_tail', {
        liveUidFloorExclusive: 700,
    });
    assert.equal(resolveMessageIngestContext(liveTail, 701).notificationEligibility, 'live_new');
    assert.equal(resolveMessageIngestContext(liveTail, 700).notificationEligibility, 'historical');
    assert.equal(resolveMessageIngestContext(liveTail, null).notificationEligibility, 'historical');
});
