const test = require('node:test');
const assert = require('node:assert/strict');

const {
    advisoryLockKeyParts,
    tryAcquireAdvisoryLock,
} = require('../services/dbLocks');

function makePostgresSequelize(acquired = true) {
    const calls = [];
    const connection = { id: 'conn-1' };
    return {
        calls,
        getDialect: () => 'postgres',
        connectionManager: {
            async getConnection(options) {
                calls.push({ type: 'getConnection', options });
                return connection;
            },
            async releaseConnection(conn) {
                calls.push({ type: 'releaseConnection', connection: conn });
            },
        },
        async query(sql, options) {
            calls.push({ type: 'query', sql, options });
            if (/pg_try_advisory_lock/.test(sql)) {
                return [{ acquired }];
            }
            return [{}];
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

test('tryAcquireAdvisoryLock uses one dedicated connection until release', async () => {
    const sequelize = makePostgresSequelize(true);
    const lock = await tryAcquireAdvisoryLock(sequelize, 'test-lock');

    assert.equal(lock.acquired, true);
    assert.equal(sequelize.calls.filter(call => call.type === 'getConnection').length, 1);

    await lock.release();
    await lock.release();

    assert.equal(sequelize.calls.filter(call => /pg_advisory_unlock/.test(call.sql || '')).length, 1);
    assert.equal(sequelize.calls.filter(call => call.type === 'releaseConnection').length, 1);
});

test('tryAcquireAdvisoryLock releases connection immediately when lock is unavailable', async () => {
    const sequelize = makePostgresSequelize(false);
    const lock = await tryAcquireAdvisoryLock(sequelize, 'busy-lock');

    assert.equal(lock.acquired, false);
    assert.equal(sequelize.calls.filter(call => /pg_advisory_unlock/.test(call.sql || '')).length, 0);
    assert.equal(sequelize.calls.filter(call => call.type === 'releaseConnection').length, 1);
});

test('tryAcquireAdvisoryLock becomes a no-op for non-Postgres dialects', async () => {
    const lock = await tryAcquireAdvisoryLock({ getDialect: () => 'sqlite' }, 'local-test');

    assert.equal(lock.acquired, true);
    await lock.release();
});
