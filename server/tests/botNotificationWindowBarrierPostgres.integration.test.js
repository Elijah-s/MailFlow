const test = require('node:test');
const assert = require('node:assert/strict');

const { sequelize } = require('../models');
const windowBarrier = require('../services/botNotification/windowBarrier');

const shouldRun = process.env.BOT_NOTIFICATION_DB_INTEGRATION === '1';
const maybeTest = shouldRun ? test : test.skip;

if (shouldRun) {
    test.after(async () => {
        await sequelize.close().catch(() => {});
    });
}

maybeTest('shared producer transaction prevents an exclusive window freeze until commit', async () => {
    const producer = await sequelize.transaction();
    const aggregator = await sequelize.transaction();
    try {
        const shared = await windowBarrier.acquireSharedWindowLock({
            sequelize,
            transaction: producer,
            accountId: 2000000001,
        });
        assert.equal(shared.acquired, true);

        const blocked = await windowBarrier.acquireExclusiveWindowLock({
            sequelize,
            transaction: aggregator,
            accountId: 2000000001,
            timeoutMs: 50,
            sleepMs: 5,
        });
        assert.equal(blocked.acquired, false);

        await producer.commit();
        const acquiredAfterCommit = await windowBarrier.acquireExclusiveWindowLock({
            sequelize,
            transaction: aggregator,
            accountId: 2000000001,
            timeoutMs: 500,
            sleepMs: 5,
        });
        assert.equal(acquiredAfterCommit.acquired, true);
    } finally {
        if (!producer.finished) await producer.rollback();
        if (!aggregator.finished) await aggregator.rollback();
    }
});

maybeTest('exclusive window freeze makes a later producer wait before taking its timestamp', async () => {
    const aggregator = await sequelize.transaction();
    const producer = await sequelize.transaction();
    try {
        const exclusive = await windowBarrier.acquireExclusiveWindowLock({
            sequelize,
            transaction: aggregator,
            accountId: 2000000002,
        });
        assert.equal(exclusive.acquired, true);

        const blocked = await windowBarrier.acquireSharedWindowLock({
            sequelize,
            transaction: producer,
            accountId: 2000000002,
            timeoutMs: 50,
            sleepMs: 5,
        });
        assert.equal(blocked.acquired, false);

        await aggregator.commit();
        const acquiredAfterFreeze = await windowBarrier.acquireSharedWindowLock({
            sequelize,
            transaction: producer,
            accountId: 2000000002,
            timeoutMs: 500,
            sleepMs: 5,
        });
        assert.equal(acquiredAfterFreeze.acquired, true);

        const [rows] = await sequelize.query('SELECT clock_timestamp() AS "now"', {
            transaction: producer,
        });
        assert.ok(new Date(rows[0].now).getTime() <= Date.now() + 1000);
    } finally {
        if (!aggregator.finished) await aggregator.rollback();
        if (!producer.finished) await producer.rollback();
    }
});
