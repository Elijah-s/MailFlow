const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const {
    acquireAdvisoryLock,
    acquireAdvisorySharedLock,
    acquireTransactionAdvisoryLock,
    advisoryLockKeyParts,
    tryAcquireAdvisoryLock,
    tryAcquireTransactionAdvisoryLock,
} = require('../services/dbLocks');
const { sequelize, sourceMutationSequelize, outboundSendLockSequelize } = require('../models');

function makePostgresSequelize(acquired = true) {
    const calls = [];
    const connection = new EventEmitter();
    connection.id = 'conn-1';
    connection.query = async function query(sql, values) {
        calls.push({ type: 'connectionQuery', connection: this, sql, values });
        if (/pg_try_advisory_lock/.test(sql)) {
            return { rows: [{ acquired }] };
        }
        if (/pg_advisory_unlock/.test(sql)) {
            return { rows: [{ unlocked: true }] };
        }
        return { rows: [{ acquired: true }] };
    };
    return {
        calls,
        connection,
        getDialect: () => 'postgres',
        connectionManager: {
            async getConnection(options) {
                calls.push({ type: 'getConnection', options });
                return connection;
            },
            async releaseConnection(conn) {
                calls.push({ type: 'releaseConnection', connection: conn });
            },
            async destroyConnection(conn) {
                calls.push({ type: 'destroyConnection', connection: conn });
            },
        },
        async query() {
            throw new Error('advisory locks must not call sequelize.query');
        },
    };
}

test('advisoryLockKeyParts returns stable signed int32 pair', () => {
    const first = advisoryLockKeyParts('imap-sync:all-accounts');
    const second = advisoryLockKeyParts('imap-sync:all-accounts');

    assert.deepEqual(first, second);
    assert.equal(first.length, 2);
    assert.ok(first.every(Number.isInteger));
});

test('source mutation locks have a pool separate from business queries', () => {
    assert.notEqual(sourceMutationSequelize, sequelize);
    assert.equal(sequelize.options.pool.max, 20);
    assert.ok(sourceMutationSequelize.options.pool.max >= 5);
    assert.equal(
        sourceMutationSequelize.options.dialectOptions.application_name,
        'mailflow-source-mutation-locks',
    );
});

test('outbound send locks have a pool separate from both business and source locks', () => {
    assert.notEqual(outboundSendLockSequelize, sequelize);
    assert.notEqual(outboundSendLockSequelize, sourceMutationSequelize);
    assert.equal(
        outboundSendLockSequelize.options.pool.max >= 1,
        true,
    );
    assert.equal(
        outboundSendLockSequelize.options.dialectOptions.application_name,
        'mailflow-outbound-send-locks',
    );
});

test('tryAcquireAdvisoryLock uses one dedicated connection until release', async () => {
    const sequelize = makePostgresSequelize(true);
    const lock = await tryAcquireAdvisoryLock(sequelize, 'test-lock');

    assert.equal(lock.acquired, true);
    assert.equal(sequelize.calls.filter(call => call.type === 'getConnection').length, 1);
    assert.ok(
        sequelize.calls
            .filter(call => call.type === 'connectionQuery')
            .every(call => call.connection === sequelize.connection),
    );

    await lock.release();
    await lock.release();

    assert.equal(
        sequelize.calls.filter(
            call => call.type === 'connectionQuery' && /pg_advisory_unlock/.test(call.sql),
        ).length,
        1,
    );
    assert.equal(sequelize.calls.filter(call => call.type === 'releaseConnection').length, 1);
    assert.equal(sequelize.calls.filter(call => call.type === 'destroyConnection').length, 0);
});

test('acquireAdvisoryLock waits on a dedicated connection and releases exactly once', async () => {
    const sequelize = makePostgresSequelize(true);
    const lock = await acquireAdvisoryLock(sequelize, 'mail-account-source-mutation:7');

    assert.equal(lock.acquired, true);
    assert.equal(
        sequelize.calls.filter(
            call => call.type === 'connectionQuery' && /pg_advisory_lock/.test(call.sql),
        ).length,
        1,
    );
    assert.equal(
        sequelize.calls.filter(
            call => call.type === 'connectionQuery' && /pg_try_advisory_lock/.test(call.sql),
        ).length,
        0,
    );

    await lock.release();
    await lock.release();

    assert.equal(
        sequelize.calls.filter(
            call => call.type === 'connectionQuery' && /pg_advisory_unlock/.test(call.sql),
        ).length,
        1,
    );
    assert.equal(sequelize.calls.filter(call => call.type === 'releaseConnection').length, 1);
});

test('acquireAdvisorySharedLock uses shared SQL and one dedicated connection', async () => {
    const sequelize = makePostgresSequelize(true);
    const lock = await acquireAdvisorySharedLock(sequelize, 'mail-account-source-mutation:7');

    assert.equal(lock.acquired, true);
    assert.deepEqual(
        sequelize.calls.find(call => call.type === 'connectionQuery').sql,
        'SELECT pg_advisory_lock_shared($1, $2) AS "acquired"',
    );
    assert.equal(sequelize.calls.filter(call => call.type === 'getConnection').length, 1);
    assert.ok(
        sequelize.calls
            .filter(call => call.type === 'connectionQuery')
            .every(call => call.connection === sequelize.connection),
    );

    const firstRelease = lock.release();
    const secondRelease = lock.release();
    assert.equal(firstRelease, secondRelease);
    await Promise.all([firstRelease, secondRelease]);

    assert.equal(
        sequelize.calls.filter(
            call => call.type === 'connectionQuery'
                && call.sql === 'SELECT pg_advisory_unlock_shared($1, $2) AS "unlocked"',
        ).length,
        1,
    );
    assert.equal(sequelize.calls.filter(call => call.type === 'releaseConnection').length, 1);
    assert.equal(sequelize.calls.filter(call => call.type === 'destroyConnection').length, 0);
});

test('long-lived shared lock reports an unexpected connection loss once', async () => {
    const sequelize = makePostgresSequelize(true);
    const losses = [];
    const lock = await acquireAdvisorySharedLock(sequelize, 'runtime-lease', {
        onLost: error => losses.push(error.message),
    });

    sequelize.connection.emit('error', new Error('database connection reset'));
    sequelize.connection.emit('end');

    assert.deepEqual(losses, ['database connection reset']);
    await lock.release();
});

async function waitForHeartbeatLoss(sequelize, name, options, losses) {
    const lost = Promise.withResolvers();
    const lock = await acquireAdvisorySharedLock(sequelize, name, {
        ...options,
        heartbeatIntervalMs: 1,
        onLost(error) {
            losses.push(error.message);
            lost.resolve();
        },
    });
    const timeout = setTimeout(() => lost.reject(new Error('No heartbeat loss notification')), 3000);
    try {
        await lost.promise;
    } finally {
        clearTimeout(timeout);
        await lock.release();
    }
}

test('long-lived shared lock heartbeat reports query failure and stops after release', async () => {
    const sequelize = makePostgresSequelize(true);
    const losses = [];
    let heartbeatQueries = 0;
    const originalQuery = sequelize.connection.query;
    sequelize.connection.query = async function query(sql, values) {
        if (sql === 'SELECT 1') {
            heartbeatQueries += 1;
            throw new Error('heartbeat failed');
        }
        return originalQuery.call(this, sql, values);
    };

    await waitForHeartbeatLoss(sequelize, 'runtime-heartbeat', {}, losses);

    assert.equal(heartbeatQueries, 1);
    assert.deepEqual(losses, ['heartbeat failed']);
    assert.equal(sequelize.calls.filter(call => call.type === 'destroyConnection').length, 1);
});

test('long-lived shared lock heartbeat times out a permanently pending query', async () => {
    const sequelize = makePostgresSequelize(true);
    const losses = [];
    let heartbeatQueries = 0;
    const originalQuery = sequelize.connection.query;
    sequelize.connection.query = async function query(sql, values) {
        if (sql === 'SELECT 1') {
            heartbeatQueries += 1;
            return new Promise(() => {});
        }
        return originalQuery.call(this, sql, values);
    };

    await waitForHeartbeatLoss(sequelize, 'runtime-hung-heartbeat', { heartbeatTimeoutMs: 5 }, losses);

    assert.equal(heartbeatQueries, 1);
    assert.deepEqual(losses, ['PostgreSQL advisory-lock heartbeat timed out']);
    assert.equal(sequelize.calls.filter(call => call.type === 'destroyConnection').length, 1);
});

test('intentional shared lock release suppresses connection end callbacks', async () => {
    const sequelize = makePostgresSequelize(true);
    const losses = [];
    const lock = await acquireAdvisorySharedLock(sequelize, 'runtime-release', {
        onLost: error => losses.push(error.message),
    });

    await lock.release();
    sequelize.connection.emit('end');

    assert.deepEqual(losses, []);
});

test('tryAcquireTransactionAdvisoryLock uses the supplied transaction and reports contention', async () => {
    const calls = [];
    const transaction = { id: 'maintenance-transaction' };
    const sequelize = {
        getDialect: () => 'postgres',
        async query(sql, options) {
            calls.push({ sql, options });
            return [[{ acquired: false }], {}];
        },
    };

    const lock = await tryAcquireTransactionAdvisoryLock(
        sequelize,
        'mailflow:database-maintenance:v1',
        transaction,
    );

    assert.equal(lock.acquired, false);
    assert.equal(lock.lockName, 'mailflow:database-maintenance:v1');
    assert.equal(calls.length, 1);
    assert.equal(
        calls[0].sql,
        'SELECT pg_try_advisory_xact_lock($1, $2) AS "acquired"',
    );
    assert.equal(calls[0].options.transaction, transaction);
    assert.deepEqual(calls[0].options.bind, advisoryLockKeyParts(lock.lockName));
});

test('blocking lock logs safe mode and elapsed wait metadata without the raw lock name', async () => {
    const sequelize = makePostgresSequelize(true);
    const lockName = 'mail-account-source-mutation:account@example.com:secret-value';
    const logs = [];
    const originalLog = console.log;
    const originalNow = Date.now;
    let nowCalls = 0;
    console.log = (...args) => logs.push(args);
    Date.now = () => (nowCalls++ === 0 ? 1000 : 1250);

    try {
        const lock = await acquireAdvisorySharedLock(sequelize, lockName);
        await lock.release();
    } finally {
        console.log = originalLog;
        Date.now = originalNow;
    }

    assert.equal(logs.length, 1);
    assert.equal(logs[0].length, 1);
    const event = JSON.parse(logs[0][0]);
    assert.equal(event.event, 'postgres_advisory_lock_acquired');
    assert.equal(event.mode, 'shared');
    assert.equal(Number.isInteger(event.waitMs), true);
    assert.equal(event.waitMs, 250);
    assert.match(event.lockId, /^[a-f0-9]{16}$/);
    assert.doesNotMatch(logs[0][0], /account@example\.com|secret-value/);
});

test('tryAcquireAdvisoryLock releases connection immediately when lock is unavailable', async () => {
    const sequelize = makePostgresSequelize(false);
    const lock = await tryAcquireAdvisoryLock(sequelize, 'busy-lock');

    assert.equal(lock.acquired, false);
    assert.equal(
        sequelize.calls.filter(
            call => call.type === 'connectionQuery' && /pg_advisory_unlock/.test(call.sql),
        ).length,
        0,
    );
    assert.equal(sequelize.calls.filter(call => call.type === 'releaseConnection').length, 1);
});

test('release destroys the session when PostgreSQL reports the lock is not held', async () => {
    const sequelize = makePostgresSequelize(true);
    sequelize.connection.query = async (sql, values) => {
        sequelize.calls.push({
            type: 'connectionQuery',
            connection: sequelize.connection,
            sql,
            values,
        });
        return /pg_advisory_unlock/.test(sql)
            ? { rows: [{ unlocked: false }] }
            : { rows: [{ acquired: true }] };
    };

    const lock = await acquireAdvisoryLock(sequelize, 'mismatched-session');
    await assert.rejects(
        lock.release(),
        /was not held by its dedicated connection/,
    );

    assert.equal(sequelize.calls.filter(call => call.type === 'releaseConnection').length, 0);
    assert.equal(sequelize.calls.filter(call => call.type === 'destroyConnection').length, 1);
});

test('shared release destroys the session when shared unlock fails', async () => {
    const sequelize = makePostgresSequelize(true);
    sequelize.connection.query = async (sql, values) => {
        sequelize.calls.push({
            type: 'connectionQuery',
            connection: sequelize.connection,
            sql,
            values,
        });
        return /pg_advisory_unlock_shared/.test(sql)
            ? { rows: [{ unlocked: false }] }
            : { rows: [{ acquired: true }] };
    };

    const lock = await acquireAdvisorySharedLock(sequelize, 'shared-mismatched-session');
    await assert.rejects(
        lock.release(),
        /was not held by its dedicated connection/,
    );

    assert.equal(sequelize.calls.filter(call => call.type === 'releaseConnection').length, 0);
    assert.equal(sequelize.calls.filter(call => call.type === 'destroyConnection').length, 1);
});

test('shared acquire destroys the session when the lock query outcome is uncertain', async () => {
    const sequelize = makePostgresSequelize(true);
    sequelize.connection.query = async (sql, values) => {
        sequelize.calls.push({
            type: 'connectionQuery',
            connection: sequelize.connection,
            sql,
            values,
        });
        if (/pg_advisory_lock_shared/.test(sql)) {
            throw new Error('shared connection reset during lock query');
        }
        return { rows: [{ acquired: true }] };
    };

    await assert.rejects(
        acquireAdvisorySharedLock(sequelize, 'shared-uncertain-acquire'),
        /shared connection reset during lock query/,
    );

    assert.equal(sequelize.calls.filter(call => call.type === 'releaseConnection').length, 0);
    assert.equal(sequelize.calls.filter(call => call.type === 'destroyConnection').length, 1);
});

test('acquire destroys the session when the lock query outcome is uncertain', async () => {
    const sequelize = makePostgresSequelize(true);
    sequelize.connection.query = async () => {
        throw new Error('connection reset during lock query');
    };

    await assert.rejects(
        acquireAdvisoryLock(sequelize, 'uncertain-acquire'),
        /connection reset during lock query/,
    );

    assert.equal(sequelize.calls.filter(call => call.type === 'releaseConnection').length, 0);
    assert.equal(sequelize.calls.filter(call => call.type === 'destroyConnection').length, 1);
});

test('release destroys an unlocked session when returning it to the pool fails', async () => {
    const sequelize = makePostgresSequelize(true);
    sequelize.connectionManager.releaseConnection = async connection => {
        sequelize.calls.push({ type: 'releaseConnection', connection });
        throw new Error('pool release failed');
    };

    const lock = await acquireAdvisoryLock(sequelize, 'release-failure');
    await assert.rejects(lock.release(), /pool release failed/);

    assert.equal(sequelize.calls.filter(call => call.type === 'releaseConnection').length, 1);
    assert.equal(sequelize.calls.filter(call => call.type === 'destroyConnection').length, 1);
});

test('tryAcquireAdvisoryLock becomes a no-op for non-Postgres dialects', async () => {
    const lock = await tryAcquireAdvisoryLock({ getDialect: () => 'sqlite' }, 'local-test');

    assert.equal(lock.acquired, true);
    await lock.release();
});

test('acquireAdvisorySharedLock is a no-op for non-Postgres dialects', async () => {
    const lock = await acquireAdvisorySharedLock({ getDialect: () => 'sqlite' }, 'local-shared-test');

    assert.equal(lock.acquired, true);
    await lock.release();
});

test('transaction advisory lock uses the supplied transaction connection', async () => {
    const calls = [];
    const transaction = { id: 'attachment-ingress-transaction' };
    const sequelize = {
        getDialect: () => 'postgres',
        async query(sql, options) {
            calls.push({ sql, options });
            return [[], {}];
        },
    };

    const lock = await acquireTransactionAdvisoryLock(
        sequelize,
        'imap-attachment-staging:test',
        transaction,
    );

    assert.equal(lock.acquired, true);
    assert.equal(lock.lockName, 'imap-attachment-staging:test');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].sql, 'SELECT pg_advisory_xact_lock($1, $2)');
    assert.equal(calls[0].options.transaction, transaction);
    assert.deepEqual(
        calls[0].options.bind,
        advisoryLockKeyParts('imap-attachment-staging:test'),
    );
});

function makeConcurrentAdvisoryLockSequelize() {
    const calls = [];
    const waiters = new Map();
    const states = new Map();
    let connectionNumber = 0;

    function getState(key) {
        if (!states.has(key)) {
            states.set(key, { exclusive: null, shared: new Set() });
        }
        return states.get(key);
    }

    function canAcquire(state, mode) {
        return mode === 'shared'
            ? state.exclusive === null
            : state.exclusive === null && state.shared.size === 0;
    }

    function addHeld(state, mode, connection) {
        if (mode === 'shared') state.shared.add(connection);
        else state.exclusive = connection;
    }

    function removeHeld(state, mode, connection) {
        if (mode === 'shared') state.shared.delete(connection);
        else if (state.exclusive === connection) state.exclusive = null;
    }

    function drain(key) {
        const state = getState(key);
        const pending = waiters.get(key) || [];
        while (pending.length > 0 && canAcquire(state, pending[0].mode)) {
            const waiter = pending.shift();
            addHeld(state, waiter.mode, waiter.connection);
            waiter.resolve();
            if (waiter.mode === 'exclusive') break;
        }
        if (pending.length === 0) waiters.delete(key);
    }

    async function queryForConnection(connection, sql, values) {
        calls.push({ type: 'connectionQuery', connection, sql, values });
        const key = values.join(':');
        const state = getState(key);
        const isShared = sql.includes('_shared');
        const mode = isShared ? 'shared' : 'exclusive';

        if (sql.includes('pg_advisory_unlock')) {
            const held = mode === 'shared' ? state.shared.has(connection) : state.exclusive === connection;
            if (!held) return { rows: [{ unlocked: false }] };
            removeHeld(state, mode, connection);
            drain(key);
            return { rows: [{ unlocked: true }] };
        }

        if (sql.includes('pg_try_advisory_lock')) {
            if (!canAcquire(state, mode)) return { rows: [{ acquired: false }] };
            addHeld(state, mode, connection);
            return { rows: [{ acquired: true }] };
        }

        if (canAcquire(state, mode)) {
            addHeld(state, mode, connection);
            return { rows: [] };
        }

        return new Promise(resolve => {
            const pending = waiters.get(key) || [];
            pending.push({ connection, mode, resolve: () => resolve({ rows: [] }) });
            waiters.set(key, pending);
        });
    }

    return {
        calls,
        waiters,
        getDialect: () => 'postgres',
        connectionManager: {
            async getConnection() {
                const connection = {
                    id: `conn-${++connectionNumber}`,
                    query(sql, values) {
                        return queryForConnection(this, sql, values);
                    },
                };
                calls.push({ type: 'getConnection', connection });
                return connection;
            },
            async releaseConnection(connection) {
                calls.push({ type: 'releaseConnection', connection });
            },
            async destroyConnection(connection) {
                calls.push({ type: 'destroyConnection', connection });
            },
        },
    };
}

test('shared locks can coexist while an exclusive lock waits for all shared holders', async () => {
    const sequelize = makeConcurrentAdvisoryLockSequelize();
    const lockName = 'shared-exclusive-contract';
    const lockKey = advisoryLockKeyParts(lockName).join(':');
    const sharedOne = await acquireAdvisorySharedLock(sequelize, lockName);
    const sharedTwo = await acquireAdvisorySharedLock(sequelize, lockName);

    assert.equal(sharedOne.acquired, true);
    assert.equal(sharedTwo.acquired, true);

    const exclusivePromise = acquireAdvisoryLock(sequelize, lockName);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((sequelize.waiters.get(lockKey) || []).length, 1);

    await sharedOne.release();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((sequelize.waiters.get(lockKey) || []).length, 1);

    await sharedTwo.release();
    const exclusive = await exclusivePromise;
    assert.equal(exclusive.acquired, true);
    await exclusive.release();

    assert.equal(
        sequelize.calls.filter(call => call.type === 'connectionQuery' && call.sql.includes('pg_advisory_lock_shared')).length,
        2,
    );
    assert.equal(
        sequelize.calls.filter(call => call.type === 'connectionQuery' && call.sql.includes('pg_advisory_lock($1, $2)')).length,
        1,
    );
});

test('tryAcquireAdvisoryLock forwards onLost and exposes isLost()', async () => {
    const sequelize = makePostgresSequelize(true);
    const losses = [];
    const lock = await tryAcquireAdvisoryLock(sequelize, 'data_retention_cleanup', {
        onLost: error => losses.push(error.message),
    });

    assert.equal(lock.acquired, true);
    assert.equal(lock.isLost(), false);

    sequelize.connection.emit('error', new Error('connection terminated unexpectedly'));
    assert.equal(lock.isLost(), true);
    assert.deepEqual(losses, ['connection terminated unexpectedly']);

    await lock.release();
    assert.equal(sequelize.calls.filter(call => call.type === 'destroyConnection').length, 1);

    // Intentional release keeps isLost() false
    const sequelize2 = makePostgresSequelize(true);
    const lock2 = await tryAcquireAdvisoryLock(sequelize2, 'data_retention_cleanup_2', {
        onLost: () => assert.fail('onLost must not fire after intentional release'),
    });
    assert.equal(lock2.isLost(), false);
    await lock2.release();
    sequelize2.connection.emit('end');
    assert.equal(lock2.isLost(), false);
});
