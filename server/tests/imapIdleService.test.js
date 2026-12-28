const { after, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');

const imapIdleService = require('../services/imapIdleService');
const { MailAccount } = require('../models');
const { MailAccountLifecycleError } = require('../services/mailAccountLifecycleService');
const originalFindOperationalAccountByPk = imapIdleService.findOperationalAccountByPk;
const originalWithOperationalSourceMutation = imapIdleService.withOperationalSourceMutation;

beforeEach(() => {
    imapIdleService.findOperationalAccountByPk = async (_accountId, account) => {
        if (account && account.isActive === undefined) account.isActive = true;
        return account;
    };
    imapIdleService.withOperationalSourceMutation = async (accountId, callback, options) => {
        const account = await options.accountModel.findByPk(accountId);
        if (!account) {
            throw new MailAccountLifecycleError(
                'ACCOUNT_REMOVED',
                '该邮箱已解除接入，无法访问源邮箱',
            );
        }
        return callback(account);
    };
});

after(() => {
    imapIdleService.findOperationalAccountByPk = originalFindOperationalAccountByPk;
    imapIdleService.withOperationalSourceMutation = originalWithOperationalSourceMutation;
});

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
        disposed: false,
        connectAttempt: null,
    };
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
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

test('removed IDLE state cannot schedule a stale reconnect', () => {
    const originalConnections = imapIdleService.connections;
    const originalIsRunning = imapIdleService.isRunning;
    const state = createState(16);
    let ended = 0;
    state.connection = { end: () => { ended += 1; } };
    imapIdleService.connections = new Map([[16, state]]);
    imapIdleService.isRunning = true;

    try {
        assert.equal(imapIdleService.removeAccount(16), true);
        imapIdleService.scheduleReconnect({ id: 16 }, state);

        assert.equal(ended, 1);
        assert.equal(state.disposed, true);
        assert.equal(state.reconnectTimer, null);
        assert.equal(imapIdleService.connections.has(16), false);
    } finally {
        imapIdleService.connections = originalConnections;
        imapIdleService.isRunning = originalIsRunning;
    }
});

test('stop disposes registered states and closes active and pending connections', async () => {
    const originalConnections = imapIdleService.connections;
    const originalIsRunning = imapIdleService.isRunning;
    const activeState = createState(17);
    const pendingState = createState(18);
    let activeEnds = 0;
    let pendingEnds = 0;
    activeState.connection = { end: () => { activeEnds += 1; } };
    pendingState.isConnecting = true;
    pendingState.connectAttempt = {
        connection: { end: () => { pendingEnds += 1; } },
    };
    imapIdleService.connections = new Map([
        [activeState.accountId, activeState],
        [pendingState.accountId, pendingState],
    ]);
    imapIdleService.isRunning = true;

    try {
        await imapIdleService.stop();

        assert.equal(imapIdleService.connections.size, 0);
        assert.equal(activeState.disposed, true);
        assert.equal(pendingState.disposed, true);
        assert.equal(activeEnds, 1);
        assert.equal(pendingEnds, 1);
        assert.equal(pendingState.isConnecting, false);
    } finally {
        imapIdleService.connections = originalConnections;
        imapIdleService.isRunning = originalIsRunning;
    }
});

test('stop during account discovery prevents late IDLE states from registering', async () => {
    const originalConnections = imapIdleService.connections;
    const originalIsRunning = imapIdleService.isRunning;
    const originalFindAll = MailAccount.findAll;
    const discovery = deferred();
    const discoveryStarted = deferred();
    imapIdleService.connections = new Map();
    imapIdleService.isRunning = false;
    MailAccount.findAll = async () => {
        discoveryStarted.resolve();
        return discovery.promise;
    };

    try {
        const starting = imapIdleService.start();
        await discoveryStarted.promise;
        await imapIdleService.stop();
        discovery.resolve([{ id: 22, email: 'late@example.com', isActive: true }]);
        await starting;

        assert.equal(imapIdleService.isRunning, false);
        assert.equal(imapIdleService.connections.size, 0);
    } finally {
        imapIdleService.connections = originalConnections;
        imapIdleService.isRunning = originalIsRunning;
        MailAccount.findAll = originalFindAll;
    }
});

test('replacement while imapConnect is in flight closes the orphan before openBox', async () => {
    const originalConnect = imapIdleService.imapConnect;
    const originalConnections = imapIdleService.connections;
    const originalIsRunning = imapIdleService.isRunning;
    const account = { id: 19, email: 'old@example.com', isActive: true };
    const staleState = createState(account.id);
    const replacementState = createState(account.id);
    const connectResult = deferred();
    let openBoxCalls = 0;
    let endCalls = 0;
    const connection = {
        on() {},
        openBox: async () => { openBoxCalls += 1; },
        end: () => { endCalls += 1; },
    };
    imapIdleService.connections = new Map([[account.id, staleState]]);
    imapIdleService.isRunning = true;
    imapIdleService.imapConnect = async () => connectResult.promise;

    try {
        const connecting = imapIdleService.connect(account, staleState);
        await Promise.resolve();
        imapIdleService.removeAccount(account.id);
        imapIdleService.connections.set(account.id, replacementState);
        connectResult.resolve(connection);
        await connecting;

        assert.equal(staleState.disposed, true);
        assert.equal(staleState.connection, null);
        assert.equal(openBoxCalls, 0);
        assert.equal(endCalls, 1);
        assert.equal(imapIdleService.connections.get(account.id), replacementState);
    } finally {
        imapIdleService.imapConnect = originalConnect;
        imapIdleService.connections = originalConnections;
        imapIdleService.isRunning = originalIsRunning;
    }
});

test('removal while openBox is in flight cannot publish or schedule stale work', async () => {
    const originalConnect = imapIdleService.imapConnect;
    const originalConnections = imapIdleService.connections;
    const originalIsRunning = imapIdleService.isRunning;
    const originalScheduleIdleRefresh = imapIdleService.scheduleIdleRefresh;
    const account = { id: 20, email: 'opening@example.com', isActive: true };
    const state = createState(account.id);
    const openResult = deferred();
    const openStarted = deferred();
    let endCalls = 0;
    let refreshCalls = 0;
    const connection = {
        on() {},
        imap: { box: { messages: { total: 1 } } },
        openBox: () => {
            openStarted.resolve();
            return openResult.promise;
        },
        end: () => { endCalls += 1; },
    };
    imapIdleService.connections = new Map([[account.id, state]]);
    imapIdleService.isRunning = true;
    imapIdleService.imapConnect = async () => connection;
    imapIdleService.scheduleIdleRefresh = () => { refreshCalls += 1; };

    try {
        const connecting = imapIdleService.connect(account, state);
        await openStarted.promise;
        imapIdleService.removeAccount(account.id);
        openResult.resolve();
        await connecting;

        assert.equal(state.disposed, true);
        assert.equal(state.connection, null);
        assert.equal(state.initialMailEventTimer, null);
        assert.equal(state.initialSyncTimer, null);
        assert.equal(state.reconnectTimer, null);
        assert.equal(refreshCalls, 0);
        assert.equal(endCalls, 1);
    } finally {
        imapIdleService.imapConnect = originalConnect;
        imapIdleService.connections = originalConnections;
        imapIdleService.isRunning = originalIsRunning;
        imapIdleService.scheduleIdleRefresh = originalScheduleIdleRefresh;
    }
});

test('stale connection callbacks and timers cannot reconnect or enqueue after replacement', async () => {
    const originalConnect = imapIdleService.imapConnect;
    const originalConnections = imapIdleService.connections;
    const originalIsRunning = imapIdleService.isRunning;
    const originalSyncService = imapIdleService.imapSyncService;
    const originalSetTimeout = global.setTimeout;
    const originalClearTimeout = global.clearTimeout;
    const account = { id: 21, email: 'callbacks@example.com', isActive: true };
    const state = createState(account.id);
    const replacementState = createState(account.id);
    const handlers = {};
    const timers = [];
    let enqueueCalls = 0;
    const connection = {
        on(event, handler) { handlers[event] = handler; },
        imap: { box: { messages: { total: 1 } } },
        openBox: async () => {},
        closeBox: async () => {},
        end() {},
    };
    imapIdleService.connections = new Map([[account.id, state]]);
    imapIdleService.isRunning = true;
    imapIdleService.imapConnect = async () => connection;
    imapIdleService.imapSyncService = {
        enqueueSync() {
            enqueueCalls += 1;
            return true;
        },
    };
    global.setTimeout = (handler, ms) => {
        const timer = { handler, ms };
        timers.push(timer);
        return timer;
    };
    global.clearTimeout = () => {};

    try {
        await imapIdleService.connect(account, state);
        imapIdleService.removeAccount(account.id);
        imapIdleService.connections.set(account.id, replacementState);

        handlers.error(new Error('stale error'));
        handlers.close(true);
        for (const timer of timers) await timer.handler();

        assert.equal(enqueueCalls, 0);
        assert.equal(state.reconnectTimer, null);
        assert.equal(replacementState.reconnectTimer, null);
        assert.equal(state.initialMailEventReceived, false);
    } finally {
        imapIdleService.imapConnect = originalConnect;
        imapIdleService.connections = originalConnections;
        imapIdleService.isRunning = originalIsRunning;
        imapIdleService.imapSyncService = originalSyncService;
        global.setTimeout = originalSetTimeout;
        global.clearTimeout = originalClearTimeout;
    }
});

test('handleNewMail records and skips initial mailbox total event', async () => {
    const originalSyncService = imapIdleService.imapSyncService;
    const originalConnections = imapIdleService.connections;
    let enqueueCalled = false;
    imapIdleService.imapSyncService = {
        enqueueSync() {
            enqueueCalled = true;
            return true;
        },
    };

    const state = createState(10);
    imapIdleService.connections = new Map([[state.accountId, state]]);

    try {
        await imapIdleService.handleNewMail({ id: 10, email: 'initial@example.com' }, state, 6147);

        assert.equal(enqueueCalled, false);
        assert.equal(state.knownInboxTotal, 6147);
    } finally {
        imapIdleService.imapSyncService = originalSyncService;
        imapIdleService.connections = originalConnections;
    }
});

test('handleNewMail ignores post-refresh mailbox total event', async () => {
    const originalSyncService = imapIdleService.imapSyncService;
    const originalConnections = imapIdleService.connections;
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
    imapIdleService.connections = new Map([[state.accountId, state]]);

    try {
        await imapIdleService.handleNewMail({ id: 11, email: 'refresh@example.com' }, state, 3835);

        assert.equal(enqueueCalled, false);
        assert.equal(state.suppressNextMailEvent, false);
    } finally {
        imapIdleService.imapSyncService = originalSyncService;
        imapIdleService.connections = originalConnections;
    }
});

test('handleNewMail enqueues bounded INBOX sync for real mail event', async () => {
    const originalSyncService = imapIdleService.imapSyncService;
    const originalConnections = imapIdleService.connections;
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
    imapIdleService.connections = new Map([[state.accountId, state]]);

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
        imapIdleService.connections = originalConnections;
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

test('IDLE source lock revalidates before connect and publishes state before release', async () => {
    const originalConnect = imapIdleService.imapConnect;
    const originalScheduleIdleRefresh = imapIdleService.scheduleIdleRefresh;
    const originalIsRunning = imapIdleService.isRunning;
    const originalWithSourceMutation = imapIdleService.withOperationalSourceMutation;
    const state = createState(15);
    const account = { id: 15, email: 'locked@example.com', isActive: true };
    const events = [];

    imapIdleService.isRunning = true;
    imapIdleService.connections = new Map([[account.id, state]]);
    imapIdleService.withOperationalSourceMutation = async (_accountId, callback) => {
        events.push('lock');
        const result = await callback(account);
        assert.ok(state.connection);
        events.push('release');
        return result;
    };
    imapIdleService.imapConnect = async () => {
        events.push('connect');
        return {
            on() {},
            imap: { box: { messages: { total: 0 } } },
            openBox: async () => {},
            end() {},
        };
    };
    imapIdleService.scheduleIdleRefresh = () => {};

    try {
        await imapIdleService.connect(account, state);
        assert.deepEqual(events, ['lock', 'connect', 'release']);
    } finally {
        imapIdleService.imapConnect = originalConnect;
        imapIdleService.scheduleIdleRefresh = originalScheduleIdleRefresh;
        imapIdleService.isRunning = originalIsRunning;
        imapIdleService.withOperationalSourceMutation = originalWithSourceMutation;
        imapIdleService.removeAccount(account.id);
    }
});

test('IDLE does not connect when account removal wins the source lock', async () => {
    const originalConnect = imapIdleService.imapConnect;
    const originalIsRunning = imapIdleService.isRunning;
    const originalWithSourceMutation = imapIdleService.withOperationalSourceMutation;
    const account = { id: 16, email: 'removed@example.com', isActive: true };
    const state = createState(account.id);
    let connectCalled = false;

    imapIdleService.isRunning = true;
    imapIdleService.connections = new Map([[account.id, state]]);
    imapIdleService.withOperationalSourceMutation = async () => {
        throw new MailAccountLifecycleError(
            'ACCOUNT_REMOVED',
            '该邮箱已解除接入，无法访问源邮箱',
        );
    };
    imapIdleService.imapConnect = async () => {
        connectCalled = true;
    };

    try {
        await imapIdleService.connect(account, state);
        assert.equal(connectCalled, false);
        assert.equal(imapIdleService.connections.has(account.id), false);
    } finally {
        imapIdleService.imapConnect = originalConnect;
        imapIdleService.isRunning = originalIsRunning;
        imapIdleService.withOperationalSourceMutation = originalWithSourceMutation;
    }
});

test('setKnownInboxTotal captures openBox mailbox total', () => {
    const state = createState(13);
    const connection = { imap: { box: { messages: { total: 42 } } } };

    const total = imapIdleService._internal.setKnownInboxTotal(state, connection);

    assert.equal(total, 42);
    assert.equal(state.knownInboxTotal, 42);
});
