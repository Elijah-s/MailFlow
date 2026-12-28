const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { acquireNotificationGate } = require('../services/botNotification/notificationLocks');
const defaultModels = require('../models');

const originalNotificationLockSequelize = defaultModels.notificationLockSequelize;

test.afterEach(() => {
    defaultModels.notificationLockSequelize = originalNotificationLockSequelize;
});

function createLockSequelize(acquireResults) {
    const connection = new EventEmitter();
    const calls = [];
    connection.query = async (sql, values) => {
        calls.push({ sql, values });
        if (sql.includes('pg_try_advisory')) {
            return { rows: [{ acquired: acquireResults.shift() ?? true }] };
        }
        if (sql.includes('pg_advisory_unlock')) {
            return { rows: [{ unlocked: true }] };
        }
        return { rows: [{ ok: 1 }] };
    };

    return {
        calls,
        connection,
        sequelize: {
            getDialect: () => 'postgres',
            connectionManager: {
                getConnection: async () => {
                    calls.push({ event: 'getConnection' });
                    return connection;
                },
                releaseConnection: async (conn) => {
                    assert.equal(conn, connection);
                    calls.push({ event: 'releaseConnection' });
                },
                destroyConnection: async (conn) => {
                    assert.equal(conn, connection);
                    calls.push({ event: 'destroyConnection' });
                },
            },
        },
    };
}

function sqlNames(calls) {
    return calls.filter(call => call.sql).map(call => call.sql);
}

test('notification gate uses one dedicated connection for global share, robot exclusive and one send slot', async () => {
    const fake = createLockSequelize([true, true, true]);
    const gate = await acquireNotificationGate({
        robotId: '42',
        send: true,
        lockSequelize: fake.sequelize,
    });

    assert.equal(gate.acquired, true);
    assert.equal(fake.calls.filter(call => call.event === 'getConnection').length, 1);
    assert.equal(sqlNames(fake.calls).filter(sql => sql.includes('pg_try_advisory_lock_shared')).length, 1);
    assert.equal(sqlNames(fake.calls).filter(sql => sql.includes('pg_try_advisory_lock(')).length, 2);

    await gate.release();

    const releaseSql = sqlNames(fake.calls).filter(sql => sql.includes('pg_advisory_unlock'));
    assert.deepEqual(releaseSql.map(sql => sql.includes('shared') ? 'shared' : 'exclusive'), [
        'exclusive',
        'exclusive',
        'shared',
    ]);
    assert.equal(fake.calls.at(-1).event, 'releaseConnection');
});

test('notification gate lazily uses the default notification lock pool when not explicitly provided', async () => {
    const fake = createLockSequelize([true, true]);
    defaultModels.notificationLockSequelize = fake.sequelize;

    const gate = await acquireNotificationGate({ robotId: '42' });

    assert.equal(gate.acquired, true);
    assert.equal(fake.calls.filter(call => call.event === 'getConnection').length, 1);
    assert.equal(sqlNames(fake.calls).filter(sql => sql.includes('pg_try_advisory_lock_shared')).length, 1);
    assert.equal(sqlNames(fake.calls).filter(sql => sql.includes('pg_try_advisory_lock(')).length, 1);
    await gate.release();
});

test('notification gate treats explicit undefined lock pool as omitted and uses default pool', async () => {
    const fake = createLockSequelize([true, true]);
    defaultModels.notificationLockSequelize = fake.sequelize;

    const gate = await acquireNotificationGate({ robotId: '42', lockSequelize: undefined });

    assert.equal(gate.acquired, true);
    assert.equal(fake.calls.filter(call => call.event === 'getConnection').length, 1);
    await gate.release();
});

test('notification gate fails closed for explicit missing, non-postgres or malformed lock pools', async () => {
    defaultModels.notificationLockSequelize = null;
    await assert.rejects(
        () => acquireNotificationGate({ robotId: '42' }),
        error => error.code === 'BOT_NOTIFICATION_LOCK_POOL_MISSING',
    );

    await assert.rejects(
        () => acquireNotificationGate({ lockSequelize: null }),
        error => error.code === 'BOT_NOTIFICATION_LOCK_POOL_MISSING',
    );
    await assert.rejects(
        () => acquireNotificationGate({ lockSequelize: { getDialect: () => 'sqlite', connectionManager: { getConnection: async () => ({}) } } }),
        error => error.code === 'BOT_NOTIFICATION_LOCK_POOL_MISSING',
    );
    await assert.rejects(
        () => acquireNotificationGate({ lockSequelize: { getDialect: () => { throw new Error('broken dialect'); }, connectionManager: { getConnection: async () => ({}) } } }),
        error => error.code === 'BOT_NOTIFICATION_LOCK_POOL_MISSING',
    );
    await assert.rejects(
        () => acquireNotificationGate({ lockSequelize: { getDialect: () => 'postgres', connectionManager: {} } }),
        error => error.code === 'BOT_NOTIFICATION_LOCK_POOL_MISSING',
    );
    await assert.rejects(
        () => acquireNotificationGate({ lockSequelize: { getDialect: () => 'postgres', connectionManager: { getConnection: async () => ({}) } } }),
        error => error.code === 'BOT_NOTIFICATION_LOCK_POOL_MISSING',
    );

    await assert.rejects(
        () => acquireNotificationGate({
            lockSequelize: {
                getDialect: () => 'postgres',
                connectionManager: {
                    getConnection: async () => { throw new Error('pool exhausted'); },
                    releaseConnection: async () => {},
                    destroyConnection: async () => {},
                },
            },
        }),
        error => error.code === 'BOT_NOTIFICATION_LOCK_POOL_MISSING'
            && error.cause?.message === 'pool exhausted',
    );

    const calls = [];
    const badConnection = new EventEmitter();
    await assert.rejects(
        () => acquireNotificationGate({
            lockSequelize: {
                getDialect: () => 'postgres',
                connectionManager: {
                    getConnection: async () => badConnection,
                    releaseConnection: async () => calls.push('release'),
                    destroyConnection: async (conn) => {
                        assert.equal(conn, badConnection);
                        calls.push('destroy');
                    },
                },
            },
        }),
        error => error.code === 'BOT_NOTIFICATION_LOCK_POOL_MISSING',
    );
    assert.deepEqual(calls, ['destroy']);
});

test('notification gate releases already-held locks when every send slot is busy', async () => {
    const fake = createLockSequelize([true, true, false, false, false, false]);
    const gate = await acquireNotificationGate({
        robotId: '42',
        send: true,
        lockSequelize: fake.sequelize,
    });

    assert.equal(gate.acquired, false);
    const releaseSql = sqlNames(fake.calls).filter(sql => sql.includes('pg_advisory_unlock'));
    assert.deepEqual(releaseSql.map(sql => sql.includes('shared') ? 'shared' : 'exclusive'), [
        'exclusive',
        'shared',
    ]);
    assert.equal(fake.calls.at(-1).event, 'releaseConnection');
});

test('notification gate aborts and fails assertHeld when the lock connection is lost', async () => {
    const fake = createLockSequelize([true, true]);
    const gate = await acquireNotificationGate({
        robotId: '42',
        lockSequelize: fake.sequelize,
    });

    assert.equal(gate.signal.aborted, false);
    fake.connection.emit('end');
    assert.equal(gate.signal.aborted, true);
    assert.throws(() => gate.assertHeld(), error => error.code === 'BOT_NOTIFICATION_GATE_LOST');

    await gate.release();
    assert.equal(fake.calls.some(call => call.event === 'destroyConnection'), true);
});

test('global exclusive gate does not require a robot id', async () => {
    const fake = createLockSequelize([true]);
    const gate = await acquireNotificationGate({
        globalExclusive: true,
        lockSequelize: fake.sequelize,
    });

    assert.equal(gate.acquired, true);
    assert.equal(sqlNames(fake.calls).filter(sql => sql.includes('pg_try_advisory_lock(')).length, 1);
    assert.equal(sqlNames(fake.calls).some(sql => sql.includes('pg_try_advisory_lock_shared')), false);
    await gate.release();
});
