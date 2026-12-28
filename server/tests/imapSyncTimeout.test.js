const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

process.env.IMAP_OPERATION_TIMEOUT_MS = '30';
const imaps = require('imap-simple');
const imapSync = require('../services/imapSync');
const { MailAccount } = require('../models');
const spamFilter = require('../services/spamFilter');

for (const mode of ['realtime', 'maintenance']) {
    test(`${mode} UID timeout releases gates and ignores late results before the next sync`, async t => {
        const account = {
            id: 90005, email: 'sync@example.test', username: 'sync@example.test',
            imapHost: '1.1.1.1', imapPort: 993, password: 'fixture',
            removedAt: null, update: async () => {},
        };
        let state = { uidScanHighWater: 49, latestSeqSynced: 1, fullyBackfilled: true,
            uidDiscoveryComplete: true, backfillNextSeq: 0 };
        const sockets = [];
        let settleOldSearch;
        let searches = 0;
        let processed = 0;
        let sourceLocks = 0;
        t.mock.method(imaps, 'connect', async () => {
            const conn = new EventEmitter();
            const socket = new EventEmitter();
            socket.destroy = () => { socket.destroyed = true; };
            sockets.push(socket);
            conn.imap = new EventEmitter();
            conn.imap._sock = socket;
            conn.imap.status = (_folder, callback) => callback(null, { messages: { total: 1 } });
            conn.openBox = async () => ({ messages: { total: 1 } });
            conn.getBoxes = async () => ({ INBOX: {} });
            conn.end = () => {};
            conn.search = async () => {
                searches += 1;
                if (searches === 1) return new Promise(resolve => { settleOldSearch = resolve; });
                return [{ attributes: { uid: 50 } }];
            };
            return conn;
        });
        t.mock.method(MailAccount, 'findByPk', async () => account);
        t.mock.method(MailAccount, 'findAll', async () => [account]);
        t.mock.method(imapSync, 'acquireSourceAdvisoryLock', async () => {
            sourceLocks += 1;
            return { release: async () => { sourceLocks -= 1; } };
        });
        t.mock.method(imapSync, 'loadSyncState', () => ({}));
        t.mock.method(imapSync, 'getFolderSyncState', () => ({ ...state }));
        t.mock.method(imapSync, 'saveFolderSyncState', (_id, _folder, next) => { state = { ...next }; });
        t.mock.method(imapSync, 'saveAccountSyncMetadata', () => {});
        t.mock.method(imapSync, 'prepareFolderUidState', () => ({}));
        t.mock.method(imapSync, 'decideUidTailWindow', () => ({ windowStart: 50, windowEnd: 50 }));
        t.mock.method(imapSync, 'processMessageWithOutcome', async () => {
            processed += 1;
            return { status: 'saved', uid: 50 };
        });
        t.mock.method(imapSync, 'enqueueMissingBodies', async () => {});
        t.mock.method(spamFilter, 'processAccountSpam', async () => {});
        const run = () => mode === 'realtime'
            ? imapSync.syncFolder(account, 'INBOX', 'realtime', { skipOverlapScan: true })
            : imapSync.syncAllAccounts({ _skipDistributedLock: true, incrementalOnly: true, skipOverlapScan: true });

        const pending = run();
        // The test guard settles the fixture too, so the old implementation fails cleanly.
        let guard;
        const bounded = await Promise.race([
            pending.then(() => true),
            new Promise(resolve => { guard = setTimeout(() => resolve(false), 1000); }),
        ]);
        clearTimeout(guard);
        if (!bounded) { settleOldSearch([]); await pending; }
        assert.equal(bounded, true, 'UID search must stop on its own timeout');
        assert.match(state.lastError, /Timeout after 30ms/);
        assert.equal(state.uidScanHighWater, 49);
        assert.equal(sockets[0].destroyed, true);
        assert.equal(imapSync._isFolderLocked(account.id, 'INBOX'), false);
        assert.equal(imapSync._getAccountFetchCount(account.id), 0);
        assert.equal(imapSync.syncInProgress, false);
        assert.equal(sourceLocks, 0);

        settleOldSearch([{ attributes: { uid: 50 } }]);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(processed, 0, 'late response must not ingest mail or emit notifications');
        assert.equal(state.uidScanHighWater, 49);
        await run();
        assert.equal(processed, 1);
        assert.equal(state.uidScanHighWater, 50);
        assert.equal(state.lastError, null);
        assert.equal(sourceLocks, 0);
        await new Promise(resolve => setImmediate(resolve));
    });
}
