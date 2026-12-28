const test = require('node:test');
const assert = require('node:assert/strict');

const { sequelize } = require('../models');
const { runNotificationSavepoint } = require('../services/botNotification/savepoint');

const shouldRun = process.env.BOT_NOTIFICATION_DB_INTEGRATION === '1';
const maybeTest = shouldRun ? test : test.skip;
const PROBE_TABLE = 'BotNotificationSavepointProbe';

if (shouldRun) {
    test.after(async () => {
        await sequelize.query(`DROP TABLE IF EXISTS "${PROBE_TABLE}"`).catch(() => {});
        await sequelize.close().catch(() => {});
    });
}

maybeTest('real PostgreSQL savepoint failure preserves and commits parent core writes', async () => {
    await sequelize.query(`DROP TABLE IF EXISTS "${PROBE_TABLE}"`);
    await sequelize.query(`
        CREATE TABLE "${PROBE_TABLE}" (
            "id" BIGSERIAL PRIMARY KEY,
            "kind" VARCHAR(40) NOT NULL
        )
    `);

    await sequelize.transaction(async transaction => {
        await sequelize.query(
            `INSERT INTO "${PROBE_TABLE}" ("kind") VALUES ('core_before')`,
            { transaction },
        );

        const result = await runNotificationSavepoint({
            transaction,
            operation: 'postgres_probe',
            emailId: 1,
            accountId: 1,
            sequelize,
            logger: { error() {} },
            callback: async notificationTransaction => {
                await sequelize.query(
                    `INSERT INTO "${PROBE_TABLE}" ("kind") VALUES ('notification')`,
                    { transaction: notificationTransaction },
                );
                throw Object.assign(new Error('injected notification failure'), {
                    code: 'BOT_NOTIFICATION_INJECTED_FAILURE',
                });
            },
        });
        assert.equal(result.status, 'persistence_failed');

        await sequelize.query(
            `INSERT INTO "${PROBE_TABLE}" ("kind") VALUES ('core_after')`,
            { transaction },
        );
    });

    const [rows] = await sequelize.query(`
        SELECT "kind"
        FROM "${PROBE_TABLE}"
        ORDER BY "id"
    `);
    assert.deepEqual(rows.map(row => row.kind), ['core_before', 'core_after']);
});
