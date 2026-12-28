'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createImapFixture } = require('./helpers/imapSyncModules');
const {
    BODY_FETCH_PERMANENT_SKIP_DEFAULT_TTL_MS,
    BODY_FETCH_PERMANENT_SKIP_MIN_TTL_MS,
    BODY_FETCH_PERMANENT_SKIP_MAX_TTL_MS,
    BODY_FETCH_PERMANENT_ERROR_CODES,
    BODY_FETCH_NON_SKIPPABLE_ERROR_CODES,
    parsePermanentSkipTtlMs,
    createBodyFetchError,
} = require('../services/imapSync/shared');
const {
    BODY_BACKFILL_SKIP_KEY_PREFIX,
    BODY_BACKFILL_SKIP_SCHEMA_VERSION,
    buildBodyBackfillSkipKey,
    computeNextSkipRecord,
    createInMemoryBodyBackfillSkipStore,
    createPostgresBodyBackfillSkipStore,
    isPostgresSequelize,
} = require('../services/imapSync/bodyBackfillSkipStore');

const ACCOUNT = {
    id: 7,
    email: 'support@example.test',
    username: 'support',
    password: 'secret',
    imapHost: 'imap.example.test',
    imapPort: 993,
};
const BASE_NOW = Date.parse('2026-12-27T02:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_MS = 60 * 1000;

function headerMessage(uid, messageId = '<msg-1@example.test>') {
    return {
        attributes: { uid },
        parts: [{ which: 'HEADER', body: { 'message-id': [messageId] } }],
    };
}

test('parsePermanentSkipTtlMs honors explicit 0 without 60s clamping and bounds positive values', () => {
    assert.equal(parsePermanentSkipTtlMs(undefined), BODY_FETCH_PERMANENT_SKIP_DEFAULT_TTL_MS);
    assert.equal(parsePermanentSkipTtlMs(''), BODY_FETCH_PERMANENT_SKIP_DEFAULT_TTL_MS);
    assert.equal(parsePermanentSkipTtlMs('0'), 0);
    assert.equal(parsePermanentSkipTtlMs(' 0 '), 0);
    assert.equal(parsePermanentSkipTtlMs('-100'), BODY_FETCH_PERMANENT_SKIP_DEFAULT_TTL_MS);
    assert.equal(parsePermanentSkipTtlMs('not-a-number'), BODY_FETCH_PERMANENT_SKIP_DEFAULT_TTL_MS);
    assert.equal(parsePermanentSkipTtlMs('5000'), BODY_FETCH_PERMANENT_SKIP_MIN_TTL_MS);
    assert.equal(parsePermanentSkipTtlMs(String(999 * DAY_MS)), BODY_FETCH_PERMANENT_SKIP_MAX_TTL_MS);
    assert.equal(parsePermanentSkipTtlMs(String(30 * DAY_MS)), 30 * DAY_MS);
});

test('isPostgresSequelize requires explicit postgres getDialect() and never defaults missing getDialect to PG', () => {
    assert.equal(isPostgresSequelize(null), false);
    assert.equal(isPostgresSequelize({ query: async () => [] }), false);
    assert.equal(isPostgresSequelize({ query: async () => [], getDialect: () => 'sqlite' }), false);
    assert.equal(isPostgresSequelize({ getDialect: () => 'postgres' }), false);
    assert.equal(isPostgresSequelize({ query: async () => [], getDialect: () => 'postgres' }), true);
});

test('Postgres skip store buildSqlExcludeCondition and queries respect TTL=0 and explicit String(accountId) bind', async () => {
    const store = createPostgresBodyBackfillSkipStore();
    const queries = [];
    const pgSequelize = {
        getDialect: () => 'postgres',
        literal: (sql) => ({ __literal: sql }),
        query: async (sql, opts) => {
            queries.push({ sql, opts });
            return [[]];
        },
    };

    assert.equal(store.buildSqlExcludeCondition({ sequelize: pgSequelize, ttlMs: 0 }), null);
    const expr = store.buildSqlExcludeCondition({ sequelize: pgSequelize, ttlMs: 30 * DAY_MS });
    assert.ok(expr?.__literal.includes('mail_ephemeral'));
    assert.ok(expr.__literal.includes("me.value->>'v' = '1'"));
    assert.ok(expr.__literal.includes('"EmailImapUidClaims"'));

    assert.equal(await store.recordFailure({ sequelize: pgSequelize, emailId: 10, accountId: 7, skipTtlMs: 0 }), null);
    assert.equal(await store.clearSkipped({ sequelize: pgSequelize, emailId: 10, ttlMs: 0 }), false);
    assert.equal(await store.clearSkippedForAccount({ sequelize: pgSequelize, accountId: 7, ttlMs: 0 }), false);
    assert.equal(queries.length, 0);

    await store.clearSkippedForAccount({ sequelize: pgSequelize, accountId: 7, ttlMs: 30 * DAY_MS });
    assert.equal(queries.length, 1);
    assert.deepEqual(queries[0].opts.bind, [`${BODY_BACKFILL_SKIP_KEY_PREFIX}%`, '7']);
    assert.equal(typeof queries[0].opts.bind[1], 'string');

    await store.clearSkippedForFolder({ sequelize: pgSequelize, accountId: 7, folder: 'INBOX', ttlMs: 30 * DAY_MS });
    assert.equal(queries.length, 2);
    assert.deepEqual(queries[1].opts.bind, [`${BODY_BACKFILL_SKIP_KEY_PREFIX}%`, '7', 'INBOX']);
});

test('findEmailUidByMessageIdDetailed and resolveSourceUidForEmailDetailed distinguish missing local ID, not_found, ambiguous, and matched', async () => {
    const { service } = createImapFixture({
        models: { EmailImapUidClaim: { findOne: async () => null } },
    });

    let searchCalls = 0;
    const noSearchConn = {
        search: async () => {
            searchCalls += 1;
            return [];
        },
    };
    const missingLocal = await service.findEmailUidByMessageIdDetailed(noSearchConn, { messageId: 'gen-7-INBOX-1' });
    assert.deepEqual(missingLocal, { uid: null, reason: 'missing_local_message_id' });
    assert.equal(searchCalls, 0);

    const notFound = await service.findEmailUidByMessageIdDetailed(
        { search: async () => [] },
        { messageId: '<missing@example.test>' },
    );
    assert.deepEqual(notFound, { uid: null, reason: 'not_found' });

    const ambiguous = await service.findEmailUidByMessageIdDetailed(
        { search: async () => [headerMessage(11), headerMessage(22)] },
        { messageId: '<msg-1@example.test>' },
    );
    assert.deepEqual(ambiguous, { uid: null, reason: 'ambiguous' });
    // Legacy wrapper preserves null contract
    assert.equal(
        await service.findEmailUidByMessageId(
            { search: async () => [headerMessage(11), headerMessage(22)] },
            { messageId: '<msg-1@example.test>' },
        ),
        null,
    );

    const invalidUid = await service.findEmailUidByMessageIdDetailed(
        { search: async () => [{ attributes: { uid: 0 }, parts: [{ which: 'HEADER', body: { 'message-id': ['<msg-1@example.test>'] } }] }] },
        { messageId: '<msg-1@example.test>' },
    );
    assert.deepEqual(invalidUid, { uid: null, reason: 'invalid_uid' });

    const matched = await service.resolveSourceUidForEmailDetailed(
        { id: 31, accountId: 7, folder: 'INBOX', messageId: '<msg-1@example.test>' },
        {
            account: ACCOUNT,
            folder: 'INBOX',
            uidMetadata: { mailboxFingerprint: 'fp-1', uidValidity: 100, uidValidityKnown: true },
            connection: { search: async () => [headerMessage(42)] },
        },
    );
    assert.deepEqual(matched, { uid: 42, source: 'message_id', reason: 'matched' });
});

test('_fetchBodyWithSourceLock emits structured error codes with sourceGeneration and skips search when local Message-ID is missing', async () => {
    for (const scenario of [
        {
            name: 'missing local Message-ID before search',
            email: { id: 31, accountId: 7, folder: 'INBOX', imapUid: 42, messageId: 'gen-7-INBOX-42' },
            claim: { imapUid: 42 },
            search: () => assert.fail('must not search IMAP when local RFC Message-ID is missing'),
            expectedCode: BODY_FETCH_PERMANENT_ERROR_CODES.LOCAL_MESSAGE_ID_MISSING,
        },
        {
            name: 'ambiguous Message-ID match emits non-skippable error code',
            email: { id: 32, accountId: 7, folder: 'INBOX', imapUid: 42, messageId: '<msg-1@example.test>' },
            claim: null,
            search: async () => [headerMessage(11), headerMessage(22)],
            expectedCode: BODY_FETCH_NON_SKIPPABLE_ERROR_CODES.SOURCE_AMBIGUOUS_BY_MESSAGE_ID,
        },
        {
            name: 'invalid UID match emits explicit non-skippable error code',
            email: { id: 35, accountId: 7, folder: 'INBOX', imapUid: 42, messageId: '<msg-1@example.test>' },
            claim: null,
            search: async () => [{ attributes: { uid: 0 }, parts: [{ which: 'HEADER', body: { 'message-id': ['<msg-1@example.test>'] } }] }],
            expectedCode: BODY_FETCH_NON_SKIPPABLE_ERROR_CODES.SOURCE_INVALID_UID,
        },
        {
            name: 'not found by Message-ID',
            email: { id: 33, accountId: 7, folder: 'INBOX', imapUid: 42, messageId: '<missing@example.test>' },
            claim: null,
            search: async () => [],
            expectedCode: BODY_FETCH_PERMANENT_ERROR_CODES.SOURCE_NOT_FOUND_BY_MESSAGE_ID,
        },
        {
            name: 'not found by UID',
            email: { id: 34, accountId: 7, folder: 'INBOX', imapUid: 42, messageId: '<msg-1@example.test>' },
            claim: { imapUid: 42 },
            search: async () => [],
            expectedCode: BODY_FETCH_PERMANENT_ERROR_CODES.SOURCE_NOT_FOUND_BY_UID,
        },
    ]) {
        let closed = 0;
        const { service } = createImapFixture({
            connection: {
                createSafeImapConnection: async () => ({
                    openBox: async () => ({ uidvalidity: 98765 }),
                    search: scenario.search,
                }),
                closeSafeImapConnection: () => { closed += 1; },
            },
            models: {
                EmailImapUidClaim: {
                    findOne: async () => scenario.claim,
                    findAll: async () => (scenario.claim ? [{ mailboxFingerprint: 'fp-claim', uidValidity: 98765, ...scenario.claim }] : []),
                },
            },
        });

        await assert.rejects(
            service._fetchBodyWithSourceLock(scenario.email, ACCOUNT, { timeoutMs: 1000 }),
            (err) => {
                assert.equal(err.code, scenario.expectedCode, scenario.name);
                assert.equal(err.sourceGeneration.uidValidity, 98765);
                assert.ok(typeof err.sourceGeneration.mailboxFingerprint === 'string' && err.sourceGeneration.mailboxFingerprint.length > 0);
                assert.equal(err.claimSnapshot.claimPresent, Boolean(scenario.claim));
                return true;
            },
        );
        assert.equal(closed, 1);
    }
});

test('2-strike progressive confirmation state machine handles settling window, promotion, and source/generation invalidation', () => {
    const baseInput = {
        emailId: 57772,
        accountId: 7,
        folder: 'INBOX',
        imapUid: 901,
        mailboxFingerprint: 'fp-a',
        uidValidity: 100,
        claimSnapshot: { mailboxFingerprint: 'fp-a', uidValidity: 100 },
        code: BODY_FETCH_PERMANENT_ERROR_CODES.SOURCE_NOT_FOUND_BY_UID,
        confirmDelayMs: 10 * MIN_MS,
        confirmWindowMs: DAY_MS,
        skipTtlMs: 30 * DAY_MS,
    };

    // Strike 1 -> pending_confirm (10m retryAfter, 24h confirm window)
    const strike1 = computeNextSkipRecord(null, { ...baseInput, nowMs: BASE_NOW });
    assert.equal(strike1.value.v, BODY_BACKFILL_SKIP_SCHEMA_VERSION);
    assert.equal(strike1.value.state, 'pending_confirm');
    assert.equal(strike1.value.strikes, 1);
    assert.equal(Date.parse(strike1.value.retryAfter), BASE_NOW + 10 * MIN_MS);
    assert.equal(strike1.expiresMs, BASE_NOW + DAY_MS);

    // Repeat failure inside 10m move-settling buffer must NOT promote to 30-day skipped
    const duringSettle = computeNextSkipRecord(strike1, { ...baseInput, nowMs: BASE_NOW + 3 * MIN_MS });
    assert.equal(duringSettle.value.state, 'pending_confirm');
    assert.equal(duringSettle.value.strikes, 1);
    assert.equal(duringSettle.value.retryAfter, strike1.value.retryAfter);

    // Strike 2 after 10m settling window -> promotes to 30-day skipped
    const strike2 = computeNextSkipRecord(duringSettle, { ...baseInput, nowMs: BASE_NOW + 30 * MIN_MS });
    assert.equal(strike2.value.state, 'skipped');
    assert.equal(strike2.value.strikes, 2);
    assert.equal(strike2.value.retryAfter, null);
    assert.equal(strike2.expiresMs, BASE_NOW + 30 * MIN_MS + 30 * DAY_MS);

    // Changing UIDVALIDITY or mailboxFingerprint or folder or imapUid resets back to strike 1
    for (const mutated of [
        { uidValidity: 200 },
        { mailboxFingerprint: 'fp-b' },
        { claimSnapshot: { mailboxFingerprint: 'fp-a', uidValidity: 200 } },
        { folder: 'Archive' },
        { imapUid: 902 },
    ]) {
        const reset = computeNextSkipRecord(strike2, {
            ...baseInput,
            ...mutated,
            nowMs: BASE_NOW + 31 * MIN_MS,
        });
        assert.equal(reset.value.state, 'pending_confirm');
        assert.equal(reset.value.strikes, 1);
    }

    // LOCAL_MESSAGE_ID_MISSING skips immediately to state='skipped'
    const immediate = computeNextSkipRecord(null, {
        ...baseInput,
        code: BODY_FETCH_PERMANENT_ERROR_CODES.LOCAL_MESSAGE_ID_MISSING,
        immediateSkip: true,
        nowMs: BASE_NOW,
    });
    assert.equal(immediate.value.state, 'skipped');
    assert.equal(immediate.value.strikes, 1);
    assert.equal(immediate.expiresMs, BASE_NOW + 30 * DAY_MS);
});

test('ambiguous Message-ID and transient/auth/openBox/max-attempt failures never persist skip markers', async () => {
    const email = { id: 31, accountId: 7, folder: 'INBOX', imapUid: 42, body: '', htmlBody: '' };
    const nonPersistedErrors = [
        createBodyFetchError(BODY_FETCH_NON_SKIPPABLE_ERROR_CODES.SOURCE_AMBIGUOUS_BY_MESSAGE_ID, 'ambiguous'),
        createBodyFetchError(BODY_FETCH_NON_SKIPPABLE_ERROR_CODES.SOURCE_INVALID_UID, 'invalid uid'),
        new Error('Invalid credentials'),
        new Error('NO Unsafe Login'),
        new Error('打开文件夹失败: INBOX'),
        Object.assign(new Error('timeout'), { code: 'IMAP_OP_TIMEOUT' }),
        new Error('UID not found'),
    ];

    for (const err of nonPersistedErrors) {
        const { service, skipStore } = createImapFixture({
            now: BASE_NOW,
            lifecycle: { findOperationalEmailByPk: async () => email },
        });
        service.queueBodyFetch(email.id, { accountId: email.accountId });
        const job = service._bodyFetchQueue.get(email.id);
        job.attempts = 4; // even on final allowed attempt
        job.inProgress = true;
        service._bodyFetchActive = 1;
        service.fetchBodyForEmail = async () => { throw err; };

        await service._runBodyFetchJob(job);
        assert.equal(skipStore._rows.size, 0, `must not persist skip for ${err.code || err.message}`);
        assert.equal(service._bodyFetchActive, 0);
    }
});

test('in-memory sweep exclusion honors 2-strike lifecycle, source/generation invalidation, manual bypass, and success cleanup', async () => {
    let currentTime = BASE_NOW;
    let latestClaim = { mailboxFingerprint: 'fp-1', uidValidity: 100 };
    const email = { id: 57772, accountId: 7, folder: 'INBOX', imapUid: 42, body: '', htmlBody: '' };
    const skipStore = createInMemoryBodyBackfillSkipStore({
        getLatestClaim: async () => latestClaim,
    });

    const makeServiceAt = (nowMs) => {
        const fixture = createImapFixture({
            now: nowMs,
            bodyBackfillSkipStore: skipStore,
            lifecycle: {
                buildOperationalEmailWhere: (w) => w,
                findOperationalEmailByPk: async () => email,
            },
            models: {
                Email: { findAll: async () => [email] },
                sequelize: {
                    where: () => ({}),
                    fn: () => ({}),
                    col: () => ({}),
                },
            },
        });
        return fixture.service;
    };

    const permanentErr = createBodyFetchError(
        BODY_FETCH_PERMANENT_ERROR_CODES.SOURCE_NOT_FOUND_BY_UID,
        '未在文件夹 INBOX 找到该邮件（UID=42）',
        { sourceGeneration: { mailboxFingerprint: 'fp-1', uidValidity: 100 } },
    );

    // Sweep 1 -> queues email -> fails once -> pending_confirm
    let svc = makeServiceAt(currentTime);
    const sweep1 = await svc.enqueueMissingBodies();
    assert.equal(sweep1.queued, 1);
    svc.fetchBodyForEmail = async () => { throw permanentErr; };
    const job1 = svc._bodyFetchQueue.get(email.id);
    job1.inProgress = true;
    svc._bodyFetchActive = 1;
    await svc._runBodyFetchJob(job1);

    const key = buildBodyBackfillSkipKey(email.id);
    assert.equal(skipStore._rows.get(key).value.state, 'pending_confirm');

    // Sweep inside 10m settling window -> excluded
    svc = makeServiceAt(currentTime + 5 * MIN_MS);
    assert.equal((await svc.enqueueMissingBodies()).queued, 0);

    // Sweep after 30m -> re-queued for 2nd confirmation -> fails again -> promoted to 30d skipped
    currentTime = BASE_NOW + 30 * MIN_MS;
    svc = makeServiceAt(currentTime);
    assert.equal((await svc.enqueueMissingBodies()).queued, 1);
    svc.fetchBodyForEmail = async () => { throw permanentErr; };
    const job2 = svc._bodyFetchQueue.get(email.id);
    job2.inProgress = true;
    svc._bodyFetchActive = 1;
    await svc._runBodyFetchJob(job2);
    assert.equal(skipStore._rows.get(key).value.state, 'skipped');

    // Subsequent sweep -> excluded
    svc = makeServiceAt(currentTime + 30 * MIN_MS);
    assert.equal((await svc.enqueueMissingBodies()).queued, 0);

    // Manual queueBodyFetch (GET /api/emails/:id) is NOT blocked by skip marker
    assert.equal(svc.queueBodyFetch(email.id, { accountId: email.accountId, reason: 'api_get_email', source: 'api' }), true);

    // Changing claim UIDVALIDITY automatically invalidates skip marker for sweep
    latestClaim = { mailboxFingerprint: 'fp-1', uidValidity: 200 };
    svc = makeServiceAt(currentTime + 30 * MIN_MS);
    assert.equal((await svc.enqueueMissingBodies()).queued, 1);

    // Reset claim back to match skip, then verify successful fetchBodyForEmail clears skip marker AFTER source lock release
    latestClaim = { mailboxFingerprint: 'fp-1', uidValidity: 100 };
    const events = [];
    const clearOrig = skipStore.clearSkipped.bind(skipStore);
    skipStore.clearSkipped = async (args) => {
        events.push('clear');
        return clearOrig(args);
    };
    const fetchSvc = createImapFixture({
        now: currentTime + 31 * MIN_MS,
        bodyBackfillSkipStore: skipStore,
        lifecycle: {
            findOperationalAccountByPk: async () => ACCOUNT,
            getMailAccountSourceMutationLockName: (id) => `lock:${id}`,
        },
    }).service;
    fetchSvc.acquireSourceAdvisoryLock = async () => {
        events.push('lock');
        return { release: async () => { events.push('release'); } };
    };
    fetchSvc._fetchBodyWithSourceLock = async (_email, _account, { onBodyPersisted }) => {
        events.push('fetch');
        onBodyPersisted(true);
        return { skipped: false };
    };
    await fetchSvc.fetchBodyForEmail(email, { force: true });
    assert.deepEqual(events, ['lock', 'fetch', 'release', 'clear']);
    assert.equal(skipStore._rows.has(key), false);
});

test('sync throw and async rejection from skip store never leak _bodyFetchActive or crash removeAccount/fetchBodyForEmail', async () => {
    const email = { id: 44, accountId: 7, folder: 'INBOX', imapUid: 88, body: '', htmlBody: '' };
    const permanentErr = createBodyFetchError(
        BODY_FETCH_PERMANENT_ERROR_CODES.SOURCE_NOT_FOUND_BY_UID,
        '未在文件夹 INBOX 找到该邮件（UID=88）',
    );

    for (const mode of ['sync_throw', 'async_reject']) {
        const fail = mode === 'sync_throw'
            ? () => { throw new Error(`store ${mode}`); }
            : async () => { throw new Error(`store ${mode}`); };

        const brokenStore = {
            buildSqlExcludeCondition: () => null,
            filterExcludedEmails: async ({ emails }) => emails,
            recordFailure: fail,
            clearSkipped: fail,
            clearSkippedForAccount: fail,
            clearSkippedForFolder: fail,
        };

        const { service } = createImapFixture({
            now: BASE_NOW,
            bodyBackfillSkipStore: brokenStore,
            lifecycle: {
                findOperationalEmailByPk: async () => email,
                findOperationalAccountByPk: async () => ACCOUNT,
                getMailAccountSourceMutationLockName: (id) => `lock:${id}`,
            },
        });

        // 1. Permanent failure during _runBodyFetchJob must not leak _bodyFetchActive
        service.queueBodyFetch(email.id, { accountId: email.accountId });
        const job = service._bodyFetchQueue.get(email.id);
        job.inProgress = true;
        service._bodyFetchActive = 1;
        service.fetchBodyForEmail = async () => { throw permanentErr; };
        await service._runBodyFetchJob(job);
        assert.equal(job.inProgress, false);
        assert.equal(service._bodyFetchActive, 0);
        assert.equal(service._bodyFetchQueue.has(email.id), false);

        // 2. Existing non-empty body clear failure must not leak _bodyFetchActive
        const populatedEmail = { ...email, body: 'This email now has real body content.' };
        const { service: svc2 } = createImapFixture({
            now: BASE_NOW,
            bodyBackfillSkipStore: brokenStore,
            lifecycle: {
                findOperationalEmailByPk: async () => populatedEmail,
                findOperationalAccountByPk: async () => ACCOUNT,
                getMailAccountSourceMutationLockName: (id) => `lock:${id}`,
            },
        });
        svc2.queueBodyFetch(populatedEmail.id, { accountId: populatedEmail.accountId });
        const job2 = svc2._bodyFetchQueue.get(populatedEmail.id);
        job2.inProgress = true;
        svc2._bodyFetchActive = 1;
        await svc2._runBodyFetchJob(job2);
        assert.equal(job2.inProgress, false);
        assert.equal(svc2._bodyFetchActive, 0);
        assert.equal(svc2._bodyFetchQueue.has(populatedEmail.id), false);

        // 3. fetchBodyForEmail success must not fail when clearSkipped throws/rejects
        svc2.acquireSourceAdvisoryLock = async () => ({ release: async () => {} });
        svc2._fetchBodyWithSourceLock = async (_e, _a, { onBodyPersisted }) => {
            onBodyPersisted(true);
            return { skipped: false };
        };
        const fetchRes = await svc2.fetchBodyForEmail(email, { force: true });
        assert.deepEqual(fetchRes, { skipped: false });

        // 4. removeAccount remains synchronous and never throws
        svc2.queueBodyFetch(99, { accountId: 7 });
        assert.doesNotThrow(() => svc2.removeAccount(7));
        assert.equal(svc2._bodyFetchQueue.has(99), false);
    }
});

test('TTL=0 completely disables reading and writing skip store in enqueueMissingBodies and _runBodyFetchJob', async () => {
    let storeCalls = 0;
    const spyStore = {
        buildSqlExcludeCondition: () => { storeCalls += 1; return null; },
        filterExcludedEmails: async ({ emails }) => { storeCalls += 1; return emails; },
        recordFailure: async () => { storeCalls += 1; return null; },
        clearSkipped: async () => { storeCalls += 1; return true; },
        clearSkippedForAccount: async () => { storeCalls += 1; return true; },
        clearSkippedForFolder: async () => { storeCalls += 1; return true; },
    };
    const email = { id: 51, accountId: 7, folder: 'INBOX', imapUid: 100, body: '', htmlBody: '' };
    const { service } = createImapFixture({
        now: BASE_NOW,
        bodyBackfillSkipStore: spyStore,
        lifecycle: {
            buildOperationalEmailWhere: (w) => w,
            findOperationalEmailByPk: async () => email,
        },
        models: {
            Email: { findAll: async () => [email] },
            sequelize: { where: () => ({}), fn: () => ({}), col: () => ({}) },
        },
    });
    service.bodyBackfillSkipTtlMs = 0;

    const sweep = await service.enqueueMissingBodies();
    assert.equal(sweep.queued, 1);

    const job = service._bodyFetchQueue.get(email.id);
    job.inProgress = true;
    service._bodyFetchActive = 1;
    service.fetchBodyForEmail = async () => {
        throw createBodyFetchError(BODY_FETCH_PERMANENT_ERROR_CODES.SOURCE_NOT_FOUND_BY_UID, 'missing');
    };
    await service._runBodyFetchJob(job);
    service.removeAccount(7);
    assert.equal(storeCalls, 0);
});

test('syncFolder clears folder skip markers after releasing sourceMutationLock when UIDVALIDITY generation changes', async () => {
    const events = [];
    const clearedFolders = [];
    const skipStore = {
        buildSqlExcludeCondition: () => null,
        filterExcludedEmails: async ({ emails }) => emails,
        recordFailure: async () => null,
        clearSkipped: async () => true,
        clearSkippedForAccount: async () => true,
        clearSkippedForFolder: async ({ accountId, folder }) => {
            events.push('clear_folder');
            clearedFolders.push([accountId, folder]);
            return true;
        },
    };
    const { service } = createImapFixture({
        now: BASE_NOW,
        bodyBackfillSkipStore: skipStore,
        lifecycle: {
            findOperationalAccountByPk: async () => ACCOUNT,
            getMailAccountSourceMutationLockName: (id) => `lock:${id}`,
        },
    });
    service.acquireSourceAdvisoryLock = async () => {
        events.push('lock');
        return { release: async () => { events.push('release'); } };
    };
    service._syncFolderWithSourceLock = async (_account, folder, _mode, options) => {
        events.push('sync');
        options._onGenerationChangedFolder(folder);
        return { skipped: false };
    };

    const res = await service.syncFolder(ACCOUNT, 'INBOX');
    assert.deepEqual(res, { skipped: false });
    assert.deepEqual(events, ['lock', 'sync', 'release', 'clear_folder']);
    assert.deepEqual(clearedFolders, [[ACCOUNT.id, 'INBOX']]);
});

test('stale-generation failure interleaved after newer claim is dropped and clears old skip marker', async () => {
    let liveClaim = { mailboxFingerprint: 'fp-1', uidValidity: 100 };
    const skipStore = createInMemoryBodyBackfillSkipStore({
        getLatestClaim: async () => liveClaim,
    });
    const email = { id: 88, accountId: 7, folder: 'INBOX', imapUid: 500, body: '', htmlBody: '' };
    const key = buildBodyBackfillSkipKey(email.id);

    // Seed an existing strike-1 under generation 100
    const s1 = await skipStore.recordFailure({
        emailId: email.id,
        accountId: email.accountId,
        folder: email.folder,
        imapUid: email.imapUid,
        mailboxFingerprint: 'fp-1',
        uidValidity: 100,
        claimSnapshot: { claimPresent: true, claimMailboxFingerprint: 'fp-1', claimUidValidity: 100 },
        code: BODY_FETCH_PERMANENT_ERROR_CODES.SOURCE_NOT_FOUND_BY_UID,
        currentTime: BASE_NOW,
        confirmDelayMs: 10 * MIN_MS,
        confirmWindowMs: DAY_MS,
        skipTtlMs: 30 * DAY_MS,
    });
    assert.equal(s1.state, 'pending_confirm');
    assert.equal(skipStore._rows.has(key), true);

    // Concurrent sync updates live claim to generation 200 BEFORE old-generation failure is recorded
    liveClaim = { mailboxFingerprint: 'fp-1', uidValidity: 200 };
    const staleResult = await skipStore.recordFailure({
        emailId: email.id,
        accountId: email.accountId,
        folder: email.folder,
        imapUid: email.imapUid,
        mailboxFingerprint: 'fp-1',
        uidValidity: 100,
        claimSnapshot: { claimPresent: true, claimMailboxFingerprint: 'fp-1', claimUidValidity: 100 },
        code: BODY_FETCH_PERMANENT_ERROR_CODES.SOURCE_NOT_FOUND_BY_UID,
        currentTime: BASE_NOW + 30 * MIN_MS,
        confirmDelayMs: 10 * MIN_MS,
        confirmWindowMs: DAY_MS,
        skipTtlMs: 30 * DAY_MS,
    });
    assert.equal(staleResult, null);
    assert.equal(skipStore._rows.has(key), false);
});
