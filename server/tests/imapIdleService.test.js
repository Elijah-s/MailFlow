const test = require('node:test');
const assert = require('node:assert/strict');

const imapIdleService = require('../services/imapIdleService');

function createState(accountId = 1) {
    return {
        accountId,
        accountEmail: `user${accountId}@example.com`,
        connection: null,
        idleRefreshTimer: null,
        reconnectTimer: null,
        initialMailEventTimer: null,
        initialSyncTimer: null,
        reconnectAttempts: 0,
        isConnecting: false,
        lastActivity: Date.now(),
        initialMailEventReceived: false,
        suppressNextMailEvent: false,
        knownInboxTotal: null,
    };
}

test('syncAccount starts active account when service is running', async () => {
    const originalIsRunning = imapIdleService.isRunning;
    const originalStartIdleForAccount = imapIdleService.startIdleForAccount;

    let receivedAccount = null;
    imapIdleService.isRunning = true;
    imapIdleService.startIdleForAccount = async (account) => {
        receivedAccount = account;
    };

    const account = { id: 7, email: 'new@example.com', isActive: true };
    await imapIdleService.syncAccount(account);

    assert.deepEqual(receivedAccount, account);

    imapIdleService.isRunning = originalIsRunning;
    imapIdleService.startIdleForAccount = originalStartIdleForAccount;
});

test('syncAccount removes inactive account when service is running', async () => {
    const originalIsRunning = imapIdleService.isRunning;
    const originalConnections = imapIdleService.connections;

    const state = createState(8);
    imapIdleService.isRunning = true;
    imapIdleService.connections = new Map([[8, state]]);

    await imapIdleService.syncAccount({ id: 8, email: 'disabled@example.com', isActive: false });

    assert.equal(imapIdleService.connections.has(8), false);

    imapIdleService.isRunning = originalIsRunning;
    imapIdleService.connections = originalConnections;
});

test('removeAccount clears timers and removes connection state', () => {
    const originalConnections = imapIdleService.connections;

    const state = createState(9);
    state.idleRefreshTimer = setTimeout(() => {}, 60_000);
    state.reconnectTimer = setTimeout(() => {}, 60_000);
    state.initialMailEventTimer = setTimeout(() => {}, 60_000);
    state.initialSyncTimer = setTimeout(() => {}, 60_000);
    state.connection = { end() {} };

    imapIdleService.connections = new Map([[9, state]]);

    const removed = imapIdleService.removeAccount(9);

    assert.equal(removed, true);
    assert.equal(imapIdleService.connections.has(9), false);
    assert.equal(state.idleRefreshTimer, null);
    assert.equal(state.reconnectTimer, null);
    assert.equal(state.initialMailEventTimer, null);
    assert.equal(state.initialSyncTimer, null);
    assert.equal(state.connection, null);

    imapIdleService.connections = originalConnections;
});

test('handleNewMail records and skips initial mailbox total event', async () => {
    const originalSyncService = imapIdleService.imapSyncService;
    let enqueueCalled = false;
    imapIdleService.imapSyncService = {
        enqueueSync() {
            enqueueCalled = true;
            return true;
        },
    };

    const state = createState(10);

    try {
        await imapIdleService.handleNewMail({ id: 10, email: 'initial@example.com' }, state, 6147);

        assert.equal(enqueueCalled, false);
        assert.equal(state.knownInboxTotal, 6147);
    } finally {
        imapIdleService.imapSyncService = originalSyncService;
    }
});

test('handleNewMail ignores post-refresh mailbox total event', async () => {
    const originalSyncService = imapIdleService.imapSyncService;
    let enqueueCalled = false;
    imapIdleService.imapSyncService = {
        enqueueSync() {
            enqueueCalled = true;
            return true;
        },
    };

    const state = createState(11);
    state.initialMailEventReceived = true;
    state.suppressNextMailEvent = true;
    state.knownInboxTotal = 3835;

    try {
        await imapIdleService.handleNewMail({ id: 11, email: 'refresh@example.com' }, state, 3835);

        assert.equal(enqueueCalled, false);
        assert.equal(state.suppressNextMailEvent, false);
    } finally {
        imapIdleService.imapSyncService = originalSyncService;
    }
});

test('handleNewMail enqueues bounded INBOX sync for real mail event', async () => {
    const originalSyncService = imapIdleService.imapSyncService;
    let received = null;
    imapIdleService.imapSyncService = {
        enqueueSync(account, priority, options) {
            received = { account, priority, options };
            return true;
        },
    };

    const state = createState(12);
    state.initialMailEventReceived = true;
    state.suppressNextMailEvent = true;
    state.knownInboxTotal = 6148;
    const account = { id: 12, email: 'real@example.com' };

    try {
        await imapIdleService.handleNewMail(account, state, 1);

        assert.equal(received.account, account);
        assert.equal(received.priority, 10);
        assert.deepEqual(received.options, {
            incrementalOnly: true,
            folders: ['INBOX'],
            maxNewMessages: imapIdleService._internal.IDLE_SYNC_WINDOW_MESSAGES,
            skipOverlapScan: false,
            source: 'idle',
        });
        assert.equal(state.suppressNextMailEvent, false);
    } finally {
        imapIdleService.imapSyncService = originalSyncService;
    }
});

test('startIdleForAccount initial catch-up enqueues bounded INBOX sync', async () => {
    const originalConnect = imapIdleService.imapConnect;
    const originalScheduleIdleRefresh = imapIdleService.scheduleIdleRefresh;
    const originalSetTimeout = global.setTimeout;
    const originalClearTimeout = global.clearTimeout;
    const originalIsRunning = imapIdleService.isRunning;
    const originalSyncService = imapIdleService.imapSyncService;

    const timers = [];
    let received = null;
    imapIdleService.isRunning = true;
    imapIdleService.imapSyncService = {
        enqueueSync(account, priority, options) {
            received = { account, priority, options };
            return true;
        },
    };
    imapIdleService.imapConnect = async () => ({
        on() {},
        imap: { box: { messages: { total: 0 } } },
        openBox: async () => {},
        end() {},
    });
    imapIdleService.scheduleIdleRefresh = () => {};
    global.setTimeout = (handler, ms) => {
        timers.push({ handler, ms });
        return { ms };
    };
    global.clearTimeout = () => {};

    const account = { id: 14, email: 'initial-catchup@example.com' };

    try {
        await imapIdleService.startIdleForAccount(account);
        const initialSyncTimer = timers.find(timer => timer.ms === 5000);
        assert.ok(initialSyncTimer);
        initialSyncTimer.handler();

        assert.equal(received.account, account);
        assert.equal(received.priority, 8);
        assert.deepEqual(received.options, {
            incrementalOnly: true,
            folders: ['INBOX'],
            maxNewMessages: imapIdleService._internal.IDLE_SYNC_WINDOW_MESSAGES,
            skipOverlapScan: false,
            source: 'idle_initial',
        });
    } finally {
        imapIdleService.imapConnect = originalConnect;
        imapIdleService.scheduleIdleRefresh = originalScheduleIdleRefresh;
        global.setTimeout = originalSetTimeout;
        global.clearTimeout = originalClearTimeout;
        imapIdleService.isRunning = originalIsRunning;
        imapIdleService.imapSyncService = originalSyncService;
        imapIdleService.removeAccount(account.id);
    }
});

test('setKnownInboxTotal captures openBox mailbox total', () => {
    const state = createState(13);
    const connection = { imap: { box: { messages: { total: 42 } } } };

    const total = imapIdleService._internal.setKnownInboxTotal(state, connection);

    assert.equal(total, 42);
    assert.equal(state.knownInboxTotal, 42);
});
