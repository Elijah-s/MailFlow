const test = require('node:test');
const assert = require('node:assert/strict');

const { databaseNow } = require('../services/botNotification/store');

test('databaseNow uses Postgres clock_timestamp before the injected app clock', async () => {
    const dbNow = new Date('2026-09-07T09:30:00.000Z');
    const appNow = new Date('2026-09-07T10:30:00.000Z');
    const transaction = { id: 'tx' };
    const queries = [];

    const value = await databaseNow({
        sequelize: {
            getDialect: () => 'postgres',
            query: async (sql, options) => {
                queries.push({ sql, options });
                return [[{ now: dbNow }]];
            },
        },
        transaction,
        now: () => appNow,
    });

    assert.equal(value, dbNow);
    assert.deepEqual(queries, [{ sql: 'SELECT clock_timestamp() AS "now"', options: { transaction } }]);
});

test('databaseNow falls back to injected clock only for non-Postgres or mock sequelize', async () => {
    const appNow = new Date('2026-09-07T10:30:00.000Z');

    assert.equal(
        await databaseNow({ sequelize: { getDialect: () => 'sqlite' }, now: () => appNow }),
        appNow,
    );
    assert.equal(
        await databaseNow({ sequelize: {}, now: () => appNow }),
        appNow,
    );
});

test('databaseNow fails closed for malformed Postgres sequelize without query', async () => {
    await assert.rejects(
        () => databaseNow({ sequelize: { getDialect: () => 'postgres' }, now: () => new Date('2026-09-07T10:30:00.000Z') }),
        error => error.code === 'BOT_NOTIFICATION_DB_CLOCK_UNAVAILABLE',
    );
});
