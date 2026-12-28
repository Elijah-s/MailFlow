const { advisoryLockKeyParts } = require('../dbLocks');
const { AGGREGATION_LOCK_NAME, WINDOW_LOCK_NAMESPACE } = require('./constants');

function isPostgres(sequelize) {
    return typeof sequelize?.getDialect === 'function' && sequelize.getDialect() === 'postgres';
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function normalizeAccountId(accountId) {
    const value = Number(accountId);
    if (!Number.isSafeInteger(value) || value <= 0) {
        throw new Error('BOT_NOTIFICATION_INVALID_ACCOUNT_ID');
    }
    return value;
}

async function tryWindowLock({ sequelize, transaction, accountId, mode }) {
    const lockFn = mode === 'exclusive'
        ? 'pg_try_advisory_xact_lock'
        : 'pg_try_advisory_xact_lock_shared';
    const [rows] = await sequelize.query(
        `SELECT ${lockFn}(:namespace, :accountId) AS "acquired"`,
        {
            transaction,
            replacements: {
                namespace: WINDOW_LOCK_NAMESPACE,
                accountId: normalizeAccountId(accountId),
            },
        },
    );
    const acquired = rows?.[0]?.acquired;
    return acquired === true || acquired === 't';
}

async function acquireWindowLock({
    sequelize,
    transaction,
    accountId,
    mode,
    timeoutMs = 1000,
    sleepMs = 20,
    sleepFn = sleep,
}) {
    if (!isPostgres(sequelize)) {
        return { acquired: true, dialect: sequelize?.getDialect?.() || 'unknown' };
    }

    const startedAt = Date.now();
    do {
        if (await tryWindowLock({ sequelize, transaction, accountId, mode })) {
            return { acquired: true };
        }
        if (Date.now() - startedAt >= timeoutMs) break;
        await sleepFn(Math.min(sleepMs, Math.max(1, timeoutMs - (Date.now() - startedAt))));
    } while (Date.now() - startedAt < timeoutMs);

    return { acquired: false, errorCode: 'BOT_NOTIFICATION_WINDOW_LOCK_TIMEOUT' };
}

function acquireSharedWindowLock(input) {
    return acquireWindowLock({ ...input, mode: 'shared' });
}

function acquireExclusiveWindowLock(input) {
    return acquireWindowLock({ ...input, mode: 'exclusive' });
}

async function acquireAggregationLock({ sequelize, transaction }) {
    if (!isPostgres(sequelize)) {
        return { acquired: true, dialect: sequelize?.getDialect?.() || 'unknown' };
    }

    const [key1, key2] = advisoryLockKeyParts(AGGREGATION_LOCK_NAME);
    const [rows] = await sequelize.query(
        'SELECT pg_try_advisory_xact_lock(:key1, :key2) AS "acquired"',
        {
            transaction,
            replacements: { key1, key2 },
        },
    );
    const acquired = rows?.[0]?.acquired;
    return { acquired: acquired === true || acquired === 't' };
}

module.exports = {
    acquireAggregationLock,
    acquireExclusiveWindowLock,
    acquireSharedWindowLock,
    _internal: {
        normalizeAccountId,
        tryWindowLock,
    },
};
