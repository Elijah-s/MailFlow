const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createImapFixture } = require('./helpers/imapSyncModules');

const ACCOUNT = { id: 7, email: 'support@example.test' };
const HISTORICAL = { source: 'cron', windowKind: 'backfill', notificationEligibility: 'historical' };
const NOW = Date.parse('2026-10-22T12:00:00Z');

function headerMessage(uid, messageId = '<original@example.test>') {
    return { attributes: { uid }, parts: [{ which: 'HEADER', body: { 'message-id': [messageId] } }] };
}

function timeoutError() {
    return Object.assign(new Error('fixture timeout'), { code: 'IMAP_OP_TIMEOUT' });
}

test('UID search failures propagate without processing mail or changing the persisted cursor', async () => {
    const { service } = createImapFixture();
    const state = { uidScanHighWater: 19 };
    const failure = new Error('search rejected');
    service.processMessageWithOutcome = () => assert.fail('failed search must not ingest');
    await assert.rejects(async () => {
        const result = await service.fetchAndProcessUidRange({
            connection: { search: async () => { throw failure; } },
            account: ACCOUNT, folderName: 'INBOX', windowStart: 20, windowEnd: 40,
        });
        service.applyUidSearchResult(state, result);
    }, error => error === failure);
    assert.equal(state.uidScanHighWater, 19);
});

test('reversed UID ranges never search and cannot advance high-water', async () => {
    const { service } = createImapFixture();
    const result = await service.fetchAndProcessUidRange({
        connection: { search: () => assert.fail('invalid range must not search') },
        account: ACCOUNT, folderName: 'INBOX', windowStart: 40, windowEnd: 20,
    });
    assert.equal(result.searchCompleted, false);
    assert.equal(result.processedCount, 0);
    assert.equal(service.applyUidSearchResult({ uidScanHighWater: 19 }, result), false);
});

test('historical range timeout splits around a bad singleton and aggregates recoverable outcomes', async () => {
    const { service } = createImapFixture();
    const ranges = [];
    const headers = [];
    const opened = [];
    let resets = 0;
    const currentConnection = {};
    service.fetchAndProcessSequenceRange = async input => {
        assert.equal(input.connection, currentConnection);
        assert.equal(input.ingestContext, HISTORICAL);
        ranges.push([input.seqStart, input.seqEnd]);
        if (input.seqStart === input.seqEnd && input.seqStart !== 2) {
            return { processedCount: 1, savedCount: 1, outcomes: [{ status: 'saved', uid: input.seqStart + 100 }] };
        }
        throw timeoutError();
    };
    service.fetchHeaderOnlySequence = async input => {
        headers.push(input.seq);
        assert.equal(input.connection, currentConnection);
        assert.equal(input.ingestContext, HISTORICAL);
        return { status: 'existing', uid: 102 };
    };
    const result = await service.fetchSequenceRangeResilient({
        account: ACCOUNT, folderName: 'Archive', seqStart: 1, seqEnd: 3,
        ingestContext: HISTORICAL,
        getConnection: () => currentConnection,
        openBoxSafe: async folder => opened.push(folder),
        resetConnection: () => { resets++; },
    });
    assert.deepEqual(ranges, [[1, 3], [1, 2], [1, 1], [2, 2], [3, 3]]);
    assert.deepEqual(headers, [2]);
    assert.equal(opened.length, 6);
    assert.equal(resets, 4);
    assert.deepEqual(result, {
        processedCount: 3, savedCount: 2,
        outcomes: [{ status: 'saved', uid: 101 }, { status: 'existing', uid: 102 }, { status: 'saved', uid: 103 }],
    });
});

test('header recovery failure keeps an unknown-UID failure that fences high-water', async () => {
    const { service } = createImapFixture();
    let resets = 0;
    service.fetchAndProcessSequenceRange = async () => { throw timeoutError(); };
    service.fetchHeaderOnlySequence = async () => { throw new Error('header unavailable'); };
    const result = await service.fetchSequenceRangeResilient({
        account: ACCOUNT, folderName: 'Archive', seqStart: 2, seqEnd: 2,
        resetConnection: () => { resets++; },
    });
    assert.deepEqual(result, {
        processedCount: 1, savedCount: 0,
        outcomes: [{ status: 'failed', uid: null, error: 'header unavailable' }],
    });
    const state = { uidScanHighWater: 99 };
    service.advanceUidScanHighWater(state, 150, result.outcomes);
    assert.equal(state.uidScanHighWater, 99);
    assert.equal(resets, 2);
});

test('non-timeout historical fetch errors are surfaced without splitting or header fallback', async () => {
    const { service } = createImapFixture();
    const failure = new Error('permission denied');
    service.fetchAndProcessSequenceRange = async () => { throw failure; };
    service.fetchHeaderOnlySequence = () => assert.fail('permission errors must not use timeout recovery');
    await assert.rejects(service.fetchSequenceRangeResilient({
        account: ACCOUNT, folderName: 'Archive', seqStart: 1, seqEnd: 3,
        resetConnection: () => assert.fail('non-timeout failure must not reset'),
    }), error => error === failure);
});

test('a socket drop after a partial SEQ message rejects the batch without ingesting or advancing UID high-water', async () => {
    const { service } = createImapFixture();
    const state = { uidScanHighWater: 99 };
    const failure = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    const connection = { imap: { seq: { fetch: (range, options) => {
        assert.equal(range, '1:2');
        assert.equal(options.markSeen, false);
        const fetch = new EventEmitter();
        queueMicrotask(() => {
            const message = new EventEmitter();
            const stream = new EventEmitter();
            fetch.emit('message', message);
            message.emit('attributes', { uid: 100 });
            message.emit('body', stream);
            stream.emit('data', Buffer.from('partial MIME'));
            stream.emit('end');
            message.emit('end');
            fetch.emit('error', failure);
        });
        return fetch;
    } } } };
    service.processMessageWithOutcome = () => assert.fail('an incomplete fetch must not ingest its partial results');
    service.fetchHeaderOnlySequence = () => assert.fail('socket errors must surface without header fallback');
    await assert.rejects(async () => {
        const result = await service.fetchSequenceRangeResilient({
            connection, account: ACCOUNT, folderName: 'INBOX', seqStart: 1, seqEnd: 2,
        });
        service.advanceUidScanHighWater(state, 101, result.outcomes);
    }, error => error === failure);
    assert.equal(state.uidScanHighWater, 99);
});

test('body-backfill deduplication preserves retry attempts and future eligibility', () => {
    const { service, bodyDelays } = createImapFixture({ now: NOW });
    assert.equal(service.queueBodyFetch(31, { reason: 'header_only', source: 'idle' }), true);
    const job = service._bodyFetchQueue.get(31);
    job.attempts = 2;
    job.nextAt = NOW + 60000;
    const eligibleAt = job.nextAt;
    assert.equal(service.queueBodyFetch(31, { accountId: 7, reason: 'sweep', source: 'cron' }), false);
    assert.equal(service._bodyFetchQueue.size, 1);
    assert.equal(job.nextAt, eligibleAt);
    assert.equal(job.attempts, 2);
    assert.equal(job.accountId, 7);
    assert.equal(job.reason, 'header_only');
    assert.equal(job.source, 'idle');
    assert.deepEqual(bodyDelays, [0, 1000]);
});

test('body backfill defers during global sync without consuming a retry or fetching the source', async () => {
    const { service, bodyDelays } = createImapFixture({
        now: NOW,
        lifecycle: { findOperationalEmailByPk: () => assert.fail('global sync must defer before loading mail') },
    });
    service.queueBodyFetch(31);
    const job = service._bodyFetchQueue.get(31);
    Object.assign(job, { inProgress: true, attempts: 2 });
    service._bodyFetchActive = 1;
    service.syncInProgress = true;
    await service._runBodyFetchJob(job);
    assert.equal(job.attempts, 2);
    assert.equal(job.inProgress, false);
    assert.equal(service._bodyFetchActive, 0);
    assert.equal(job.nextAt, NOW + 30000);
    assert.equal(service._bodyFetchQueue.get(31), job);
    assert.deepEqual(bodyDelays, [0, 30000]);
});

test('transient body fetch failure retains the job, then a successful retry clears it', async () => {
    const email = { id: 31, body: '', htmlBody: '<p></p>' };
    const { service } = createImapFixture({ now: NOW, lifecycle: { findOperationalEmailByPk: async () => email } });
    service.queueBodyFetch(email.id);
    const job = service._bodyFetchQueue.get(email.id);
    service.getEmailSourceUid = async () => 2147483648;
    service._computeBackoffMs = attempt => { assert.equal(attempt, 1); return 60000; };
    let calls = 0;
    service.fetchBodyForEmail = async (actual, options) => {
        assert.equal(actual, email);
        assert.deepEqual(options, { force: true });
        if (++calls === 1) throw timeoutError();
    };
    job.inProgress = true;
    service._bodyFetchActive = 1;
    await service._runBodyFetchJob(job);
    assert.equal(service._bodyFetchQueue.get(email.id), job);
    assert.equal(job.attempts, 1);
    assert.equal(job.lastError, 'fixture timeout');
    assert.equal(job.nextAt, NOW + 60000);
    assert.equal(job.inProgress, false);
    assert.equal(service._bodyFetchActive, 0);
    job.inProgress = true;
    service._bodyFetchActive = 1;
    await service._runBodyFetchJob(job);
    assert.equal(calls, 2);
    assert.equal(service._bodyFetchQueue.size, 0);
    assert.equal(service._bodyFetchActive, 0);
});

for (const scenario of [
    { name: 'a permanent source error', attempts: 0, error: new Error('UID not found') },
    { name: 'the final allowed transient failure', attempts: 4, error: timeoutError() },
]) {
    test(`body backfill drops ${scenario.name} and releases its worker slot`, async () => {
        const { service } = createImapFixture({
            lifecycle: { findOperationalEmailByPk: async () => ({ id: 31, body: '', htmlBody: '' }) },
        });
        service.queueBodyFetch(31);
        const job = service._bodyFetchQueue.get(31);
        Object.assign(job, { attempts: scenario.attempts, inProgress: true });
        service._bodyFetchActive = 1;
        service.getEmailSourceUid = async () => 25;
        service.fetchBodyForEmail = async () => { throw scenario.error; };
        service._computeBackoffMs = () => assert.fail('terminal jobs must not schedule retries');
        await service._runBodyFetchJob(job);
        assert.equal(job.attempts, scenario.attempts + 1);
        assert.equal(service._bodyFetchQueue.size, 0);
        assert.equal(job.inProgress, false);
        assert.equal(service._bodyFetchActive, 0);
    });
}

test('a busy high-priority realtime account cannot starve a lower-priority ready account in the same drain', async () => {
    const { service, realtimeDelays } = createImapFixture();
    const calls = [];
    service.enqueueRealtimeSync(ACCOUNT, 20, { folders: ['INBOX'] });
    service.enqueueRealtimeSync({ id: 8 }, 10, { folders: ['INBOX'] });
    service.syncFolder = async account => {
        calls.push(account.id);
        return account.id === 7 ? { skipped: true, reason: 'folder_lock_busy' } : { skipped: false };
    };
    await service._processRealtimeQueue();
    assert.deepEqual(calls, [7, 8]);
    assert.equal(service._realtimeQueue.has('7:INBOX'), true);
    assert.equal(service._realtimeQueue.has('8:INBOX'), false);
    assert.equal(service._processingRealtimeQueue, false);
    assert.equal(realtimeDelays.at(-1), 1000);
});

test('a blocked realtime result merges fresher work enqueued during the source-lock wait', async () => {
    const { service } = createImapFixture();
    const original = { folders: ['INBOX'], maxNewMessages: 10, skipOverlapScan: true, source: 'idle' };
    const refreshed = { folders: ['INBOX'], maxNewMessages: 200, skipOverlapScan: false, source: 'inbox_fallback' };
    service.enqueueRealtimeSync(ACCOUNT, 10, original);
    let finishFetch;
    service.syncFolder = () => new Promise(resolve => { finishFetch = resolve; });
    const running = service._processRealtimeQueue();
    service.enqueueRealtimeSync(ACCOUNT, 20, refreshed);
    finishFetch({ skipped: true, reason: 'account_fetch_slot_busy' });
    await running;
    const pending = service._realtimeQueue.get('7:INBOX');
    assert.equal(pending.priority, 20);
    assert.equal(pending.options.maxNewMessages, 200);
    assert.equal(pending.options.skipOverlapScan, false);
    assert.equal(pending.options.source, 'inbox_fallback');
});

test('fresh realtime work enqueued during a successful fetch is drained after that fetch', async () => {
    const { service } = createImapFixture();
    const windows = [];
    service.enqueueRealtimeSync(ACCOUNT, 10, { folders: ['INBOX'], maxNewMessages: 10 });
    service.syncFolder = async (_account, _folder, _mode, options) => {
        windows.push(options.maxNewMessages);
        if (windows.length === 1) {
            service.enqueueRealtimeSync(ACCOUNT, 20, { folders: ['INBOX'], maxNewMessages: 200 });
        }
        return { skipped: false };
    };
    await service._processRealtimeQueue();
    assert.deepEqual(windows, [10, 200]);
    assert.equal(service._realtimeQueue.size, 0);
    assert.equal(service._processingRealtimeQueue, false);
});

test('raw parsing preserves RFC threading and buffers attachments without writing files', async () => {
    const raw = Buffer.from('synthetic raw MIME');
    const { service } = createImapFixture({ simpleParser: async source => {
        assert.equal(source, raw);
        return {
            messageId: '<wire@example.test>', subject: 'A reply',
            from: { value: [{ address: 'sender@example.test', name: 'Sender' }] },
            text: 'plain body', html: '<p>HTML &amp; body</p>',
            inReplyTo: ['<first@example.test>', '<second@example.test>'],
            references: [' <first@example.test>\r\n', '\t<second@example.test> '],
            attachments: [{ content: 'abc', size: 3, contentType: 'text/plain' }],
        };
    } });
    const payload = await service.parseRawEmailPayload({ raw, account: ACCOUNT, folder: 'Sent Items', imapUid: 99 });
    assert.equal(payload.direction, 'outgoing');
    assert.equal(payload.rfcInReplyTo, '<first@example.test> <second@example.test>');
    assert.equal(payload.rfcReferences, '<first@example.test> <second@example.test>');
    assert.equal(payload.preview, 'HTML & body');
    assert.equal(payload.recipientInfoIncomplete, true);
    assert.equal(payload.recipientInfoReason, 'sent_copy_missing_recipients');
    assert.equal(payload.to, ACCOUNT.email);
    assert.equal(payload.hasAttachment, true);
    assert.equal(payload.attachments[0].filename, 'unnamed');
    assert.deepEqual(payload.attachments[0]._content, Buffer.from('abc'));
    assert.equal(Object.hasOwn(payload.attachments[0], 'path'), false);
});

test('a MIME parser failure becomes a failed UID outcome and prevents cursor advancement', async () => {
    const { service } = createImapFixture({ simpleParser: async () => { throw new Error('malformed MIME'); } });
    service.findUidClaim = async () => null;
    service.resolveExistingMessage = () => assert.fail('failed parsing must not resolve or persist a message');
    const result = await service.fetchAndProcessUidRange({
        connection: { search: async () => [{ attributes: { uid: 100 }, parts: [{ which: '', body: 'invalid MIME' }] }] },
        account: ACCOUNT, folderName: 'INBOX', windowStart: 100, windowEnd: 100,
        uidContext: { uidValidityKnown: true, uidValidity: 7, mailboxFingerprint: 'fixture-mailbox' },
    });

    assert.deepEqual(result.outcomes, [{ status: 'failed', uid: 100, error: 'malformed MIME' }]);
    assert.equal(result.savedCount, 0);
    const state = { uidScanHighWater: 99 };
    service.applyUidSearchResult(state, result);
    assert.equal(state.uidScanHighWater, 99);
});

test('redelivering a claimed UID creates one email and runs incoming automations only once', async () => {
    let parses = 0;
    let creates = 0;
    let automations = 0;
    let claim = null;
    const { service } = createImapFixture({ simpleParser: async () => {
        parses++;
        return { messageId: '<duplicate@example.test>', text: 'Customer question', attachments: [] };
    } });
    service.findUidClaim = async () => claim;
    service.resolveExistingMessage = async payload => ({ status: 'new', messageId: payload.messageId });
    service.createEmailWithTicketAndClaim = async () => {
        creates++;
        claim = { emailId: 31 };
        return { id: 31 };
    };
    service.processIncomingEmailAutomations = () => { automations++; };
    const item = { attributes: { uid: 100 }, parts: [{ which: '', body: 'same MIME' }] };
    const options = { uidContext: { uidValidityKnown: true, uidValidity: 7, mailboxFingerprint: 'fixture-mailbox' } };

    assert.deepEqual(await service.processMessageWithOutcome(item, ACCOUNT, 'INBOX', options),
        { status: 'saved', uid: 100, emailId: 31 });
    assert.deepEqual(await service.processMessageWithOutcome(item, ACCOUNT, 'INBOX', options),
        { status: 'existing', uid: 100, emailId: 31 });
    assert.equal(parses, 1);
    assert.equal(creates, 1);
    assert.equal(automations, 1);
});

test('body backfill keeps existing attachment metadata and reports failure when every replacement write fails', async () => {
    const existing = [{ filename: 'old.txt', path: '/api/uploads/old.txt', size: 3 }];
    const writes = [];
    const updates = [];
    let closed = 0;
    const connection = {
        openBox: async () => ({ uidvalidity: 7 }),
        search: async () => [{ parts: [{ which: '', body: Buffer.from('synthetic MIME') }] }],
    };
    const { service, logs } = createImapFixture({
        simpleParser: async () => ({ messageId: '<original@example.test>', text: 'restored body', attachments: [{ filename: 'new.txt', content: Buffer.from('new') }] }),
        connection: {
            createSafeImapConnection: async () => connection,
            closeSafeImapConnection: actual => { assert.equal(actual, connection); closed++; },
        },
        fileSystem: { writeFileSync: (...args) => { writes.push(args); throw new Error('ENOSPC'); } },
        models: { EmailImapUidClaim: { findOne: async query => {
            assert.equal(query.where.emailId, 31);
            assert.equal(query.where.accountId, 7);
            assert.equal(query.where.folder, 'INBOX');
            assert.equal(query.where.uidValidity, 7);
            return { imapUid: 99 };
        } } },
    });
    service.areAllAttachmentFilesPresent = () => false;
    const email = {
        id: 31, folder: 'INBOX', direction: 'incoming', hasAttachment: true, attachments: existing,
        messageId: '<original@example.test>',
        update: async changes => updates.push(changes),
    };
    await assert.rejects(
        service._fetchBodyWithSourceLock(email, ACCOUNT, { timeoutMs: 1000 }),
        /附件保存失败/,
    );
    assert.equal(writes.length, 1);
    assert.equal(closed, 1);
    assert.equal(logs.filter(row => row.level === 'error').length, 1);
    assert.deepEqual(updates, []);
    assert.deepEqual(email.attachments, existing);
});

test('a stale-generation UID is not used for a move; the Message-ID lookup supplies the current UID', async () => {
    const account = {
        ...ACCOUNT, username: 'support', imapHost: 'imap.example.test', imapPort: 993,
    };
    const searches = [];
    const moves = [];
    const connection = {
        openBox: async folder => {
            assert.equal(folder, 'INBOX');
            return { uidvalidity: 2 };
        },
        search: async criteria => {
            searches.push(criteria);
            assert.deepEqual(criteria, [['HEADER', 'MESSAGE-ID', '<original@example.test>']]);
            return [headerMessage(42, '<original@example.test>.other'), headerMessage(99)];
        },
        imap: {
            move: (uid, targetFolder, callback) => {
                moves.push([uid, targetFolder]);
                callback(null);
            },
        },
    };
    const { service } = createImapFixture({
        lifecycle: {
            findOperationalAccountByPk: async () => account,
            getMailAccountSourceMutationLockName: accountId => `source:${accountId}`,
        },
        connection: {
            createSafeImapConnection: async () => connection,
            closeSafeImapConnection: () => {},
        },
        models: {
            EmailImapUidClaim: {
                findOne: async query => {
                    assert.equal(query.where.emailId, 31);
                    assert.equal(query.where.accountId, 7);
                    assert.equal(query.where.folder, 'INBOX');
                    assert.equal(query.where.uidValidity, 2);
                    // Only the previous generation (UIDVALIDITY 1) holds a claim for UID 42.
                    return query.where.uidValidity === 1 ? { imapUid: 42 } : null;
                },
            },
        },
    });

    const moved = await service.moveEmailOnServer({
        id: 31, accountId: 7, folder: 'INBOX', imapUid: 42, messageId: '<original@example.test>',
    }, 'Archive');

    assert.equal(moved, true);
    assert.equal(searches.length, 1);
    assert.deepEqual(moves, [[99, 'Archive']]);
});

test('Message-ID lookup refuses inexact, missing-header and ambiguous matches', async () => {
    const { service } = createImapFixture();
    for (const messages of [
        [headerMessage(42, '<original@example.test>.other')],
        [{ attributes: { uid: 42 }, parts: [] }],
        [headerMessage(42), headerMessage(99)],
    ]) {
        assert.equal(await service.findEmailUidByMessageId({ search: async () => messages }, {
            messageId: '<original@example.test>#7:INBOX:42',
        }), null);
    }
});

test('a stale-generation UID is not used for a body re-fetch', async () => {
    const account = {
        ...ACCOUNT, username: 'support', imapHost: 'imap.example.test', imapPort: 993,
    };
    const searches = [];
    const updates = [];
    const connection = {
        openBox: async () => ({ uidvalidity: 2 }),
        search: async criteria => {
            searches.push(criteria);
            if (criteria[0][0] === 'HEADER') return [headerMessage(99)];
            assert.deepEqual(criteria, [['UID', '99']]);
            return [{ attributes: { uid: 99 }, parts: [{ which: '', body: Buffer.from('synthetic MIME') }] }];
        },
    };
    const { service } = createImapFixture({
        simpleParser: async () => ({ messageId: '<original@example.test>', text: 'restored body' }),
        connection: {
            createSafeImapConnection: async () => connection,
            closeSafeImapConnection: () => {},
        },
        models: {
            EmailImapUidClaim: {
                findOne: async query => {
                    // Only the previous generation (UIDVALIDITY 1) holds a claim for UID 42.
                    return query.where.uidValidity === 1 ? { imapUid: 42 } : null;
                },
            },
        },
    });
    const email = {
        id: 31, accountId: 7, folder: 'INBOX', direction: 'incoming',
        messageId: '<original@example.test>', imapUid: 42,
        body: '', htmlBody: '', hasAttachment: false, attachments: [],
        update: async changes => updates.push(changes),
    };

    await service._fetchBodyWithSourceLock(email, account, { timeoutMs: 1000 });

    assert.deepEqual(searches[0], [['HEADER', 'MESSAGE-ID', '<original@example.test>']]);
    assert.deepEqual(searches[1], [['UID', '99']]);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].body, 'restored body');
});

test('a stale-generation UID is not used for an attachment re-fetch', async () => {
    const account = {
        ...ACCOUNT, username: 'support', imapHost: 'imap.example.test', imapPort: 993,
    };
    const searches = [];
    const writes = [];
    const updates = [];
    const connection = {
        openBox: async () => ({ uidvalidity: 2 }),
        search: async criteria => {
            searches.push(criteria);
            if (criteria[0][0] === 'HEADER') return [headerMessage(99)];
            assert.deepEqual(criteria, [['UID', '99']]);
            return [{ attributes: { uid: 99 }, parts: [{ which: '', body: Buffer.from('synthetic MIME') }] }];
        },
    };
    const { service } = createImapFixture({
        simpleParser: async () => ({
            messageId: '<original@example.test>',
            attachments: [{ filename: 'a.txt', size: 1, contentType: 'text/plain', content: Buffer.from('x') }],
        }),
        connection: {
            createSafeImapConnection: async () => connection,
            closeSafeImapConnection: () => {},
        },
        fileSystem: { writeFileSync: (filePath, content) => writes.push([filePath, content]) },
        models: {
            EmailImapUidClaim: {
                findOne: async query => {
                    // Only the previous generation (UIDVALIDITY 1) holds a claim for UID 42.
                    return query.where.uidValidity === 1 ? { imapUid: 42 } : null;
                },
            },
        },
    });
    const email = {
        id: 31, accountId: 7, folder: 'INBOX', direction: 'incoming',
        messageId: '<original@example.test>', imapUid: 42,
        hasAttachment: true, attachments: [],
        update: async changes => updates.push(changes),
    };

    const result = await service._fetchAttachmentsWithSourceLock(email, account, { existingAttachments: [] });

    assert.deepEqual(searches[0], [['HEADER', 'MESSAGE-ID', '<original@example.test>']]);
    assert.deepEqual(searches[1], [['UID', '99']]);
    assert.equal(writes.length, 1);
    assert.equal(result.updated, true);
    assert.equal(updates[0].attachments[0].filename, 'a.txt');
});

test('re-fetch rejects unverified identities before writing body or attachments', async (t) => {
    for (const method of ['_fetchBodyWithSourceLock', '_fetchAttachmentsWithSourceLock']) {
        for (const scenario of [
            { local: '<original@example.test>', fetched: '<other@example.test>', error: /Message-ID 与本地记录不一致/ },
            { local: '<original@example.test>', fetched: null, error: /Message-ID 与本地记录不一致/ },
            { local: null, fetched: '<other@example.test>', error: /缺少有效的 Message-ID/ },
            { local: 'generated-local-id', fetched: '<other@example.test>', error: /缺少有效的 Message-ID/ },
        ]) {
            await t.test(`${method}: local=${scenario.local}, fetched=${scenario.fetched}`, async () => {
                const account = {
                    ...ACCOUNT, username: 'support', imapHost: 'imap.example.test', imapPort: 993,
                };
                const updates = [];
                const writes = [];
                let closed = 0;
                const connection = {
                    openBox: async () => ({ uidvalidity: 2 }),
                    search: async criteria => {
                        assert.deepEqual(criteria, [['UID', '99']]);
                        return [{ attributes: { uid: 99 }, parts: [{ which: '', body: Buffer.from('other MIME') }] }];
                    },
                };
                const { service } = createImapFixture({
                    simpleParser: async () => ({
                        messageId: scenario.fetched, text: 'wrong body',
                        attachments: [{ filename: 'wrong.txt', content: Buffer.from('wrong attachment') }],
                    }),
                    fileSystem: { writeFileSync: (...args) => writes.push(args) },
                    connection: {
                        createSafeImapConnection: async () => connection,
                        closeSafeImapConnection: () => { closed++; },
                    },
                    models: {
                        EmailImapUidClaim: { findOne: async () => ({ imapUid: 99 }) },
                    },
                });
                const email = {
                    id: 31, accountId: 7, folder: 'INBOX', direction: 'incoming',
                    messageId: scenario.local, imapUid: 99,
                    body: '', htmlBody: '', hasAttachment: false, attachments: [],
                    update: async changes => updates.push(changes),
                };

                await assert.rejects(
                    service[method](email, account, { timeoutMs: 1000, existingAttachments: [] }),
                    scenario.error,
                );
                assert.deepEqual(updates, []);
                assert.deepEqual(writes, []);
                assert.equal(closed, 1);
            });
        }
    }
});

test('missing source identity fails moves and re-fetches without using the stale UID', async (t) => {
    for (const method of ['moveEmailOnServer', '_fetchBodyWithSourceLock', '_fetchAttachmentsWithSourceLock']) {
        await t.test(method, async () => {
            let closed = 0;
            let released = 0;
            const connection = {
                openBox: async () => ({ uidvalidity: 2 }),
                search: async criteria => {
                    assert.deepEqual(criteria, [['HEADER', 'MESSAGE-ID', '<missing@example.test>']]);
                    return [];
                },
                imap: { move: () => assert.fail('missing message must not be moved') },
            };
            const { service } = createImapFixture({
                lifecycle: {
                    findOperationalAccountByPk: async () => ACCOUNT,
                    getMailAccountSourceMutationLockName: id => `source:${id}`,
                },
                dbLocks: { acquireAdvisorySharedLock: async () => ({ release: async () => { released++; } }) },
                connection: {
                    createSafeImapConnection: async () => connection,
                    closeSafeImapConnection: () => { closed++; },
                },
                models: { EmailImapUidClaim: { findOne: async () => null } },
            });
            const email = {
                id: 31, accountId: 7, folder: 'INBOX', imapUid: 42, messageId: '<missing@example.test>',
                update: () => assert.fail('missing message must not be updated'),
            };
            await assert.rejects(
                method === 'moveEmailOnServer'
                    ? service[method](email, 'Archive')
                    : service[method](email, ACCOUNT, { timeoutMs: 1000, existingAttachments: [] }),
                /未在文件夹 INBOX .*找到/,
            );
            assert.equal(closed, 1);
            assert.equal(released, method === 'moveEmailOnServer' ? 1 : 0);
        });
    }
});

test('outgoing automations schedule preloaders without loading incoming-only services', () => {
    const { automations } = createImapFixture();
    const scheduled = [];
    const calls = [];
    const email = { id: 31, direction: 'outgoing' };
    automations.processIncomingEmailAutomations(email, 'sender@example.test', {
        scheduler: action => scheduled.push(action),
        getTranslationPreloader: () => ({ processSingleEmail: actual => calls.push(['translation', actual]) }),
        getThreadSummaryPreloader: () => ({ enqueueSingleEmail: actual => calls.push(['summary', actual]) }),
        getDisputeService: () => assert.fail('outgoing mail must not load disputes'),
        suggestionsEnabled: () => assert.fail('outgoing mail must not check incoming suggestions'),
    });
    assert.equal(scheduled.length, 2);
    assert.deepEqual(calls, []);
    scheduled.forEach(action => action());
    assert.deepEqual(calls, [['translation', email], ['summary', email]]);
});

test('synchronous translation and asynchronous summary failures leave suggestion scheduling intact', async () => {
    const { automations, logs } = createImapFixture();
    const scheduled = [];
    let suggestions = 0;
    const email = { id: 31, direction: 'incoming' };
    automations.processIncomingEmailAutomations(email, 'sender@example.test', {
        scheduler: action => scheduled.push(action),
        getTranslationPreloader: () => { throw new Error('translation unavailable'); },
        getThreadSummaryPreloader: () => ({ enqueueSingleEmail: async () => { throw new Error('summary unavailable'); } }),
        getDisputeService: () => ({ queueDisputeCheck() {} }),
        suggestionsEnabled: () => true,
        getReplySuggestions: () => ({ enqueueForEmail: async actual => { assert.equal(actual, email); suggestions++; } }),
    });
    assert.equal(scheduled.length, 3);
    scheduled.forEach(action => action());
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(suggestions, 1);
    assert.equal(logs.filter(row => row.level === 'error').length, 2);
    assert.match(logs[0].args[0], /translation trigger error/);
    assert.match(logs[1].args[0], /thread summary preload error/);
});
