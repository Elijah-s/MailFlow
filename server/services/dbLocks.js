const crypto = require('crypto');

function advisoryLockKeyParts(name) {
    const hash = crypto.createHash('sha256').update(String(name)).digest();
    return [hash.readInt32BE(0), hash.readInt32BE(4)];
}

function isPostgres(sequelize) {
    return typeof sequelize?.getDialect === 'function' && sequelize.getDialect() === 'postgres';
}

const ADVISORY_LOCK_MODES = Object.freeze({
    EXCLUSIVE: 'exclusive',
    SHARED: 'shared',
});

const ADVISORY_LOCK_SQL = Object.freeze({
    [ADVISORY_LOCK_MODES.EXCLUSIVE]: Object.freeze({
        acquire: 'SELECT pg_advisory_lock($1, $2) AS "acquired"',
        tryAcquire: 'SELECT pg_try_advisory_lock($1, $2) AS "acquired"',
        release: 'SELECT pg_advisory_unlock($1, $2) AS "unlocked"',
    }),
    [ADVISORY_LOCK_MODES.SHARED]: Object.freeze({
        acquire: 'SELECT pg_advisory_lock_shared($1, $2) AS "acquired"',
        tryAcquire: 'SELECT pg_try_advisory_lock_shared($1, $2) AS "acquired"',
        release: 'SELECT pg_advisory_unlock_shared($1, $2) AS "unlocked"',
    }),
});

const parsedWaitLogThresholdMs = Number.parseInt(
    String(process.env.ADVISORY_LOCK_WAIT_LOG_THRESHOLD_MS || '100'),
    10,
);
const ADVISORY_LOCK_WAIT_LOG_THRESHOLD_MS = Number.isFinite(parsedWaitLogThresholdMs)
    && parsedWaitLogThresholdMs >= 0
    ? parsedWaitLogThresholdMs
    : 100;

function getAdvisoryLockSql(mode) {
    const sql = ADVISORY_LOCK_SQL[mode];
    if (!sql) throw new Error(`Unsupported PostgreSQL advisory lock mode: ${mode}`);
    return sql;
}

function advisoryLockIdentifier(name) {
    return crypto.createHash('sha256').update(String(name)).digest('hex').slice(0, 16);
}

function recordBlockingLockWait(name, mode, startedAt) {
    const waitMs = Math.max(0, Date.now() - startedAt);
    if (mode === ADVISORY_LOCK_MODES.SHARED && waitMs < ADVISORY_LOCK_WAIT_LOG_THRESHOLD_MS) {
        return;
    }
    console.log(JSON.stringify({
        event: 'postgres_advisory_lock_acquired',
        lockId: advisoryLockIdentifier(name),
        mode,
        waitMs,
    }));
}

async function releaseConnection(sequelize, connection) {
    if (!connection) return;
    await sequelize.connectionManager.releaseConnection(connection);
}

async function destroyConnection(sequelize, connection) {
    if (!connection) return;
    await sequelize.connectionManager.destroyConnection(connection);
}

async function returnUnlockedConnection(sequelize, connection) {
    try {
        await releaseConnection(sequelize, connection);
    } catch (releaseError) {
        try {
            await destroyConnection(sequelize, connection);
        } catch (destroyError) {
            throw new AggregateError(
                [releaseError, destroyError],
                'Failed to return or destroy PostgreSQL advisory-lock connection',
            );
        }
        throw releaseError;
    }
}

async function queryConnection(connection, sql, values) {
    const result = await connection.query(sql, values);
    return Array.isArray(result?.rows) ? result.rows : [];
}

function isPostgresTrue(value) {
    return value === true || value === 't';
}

async function releaseAdvisoryLock(sequelize, connection, key1, key2, mode) {
    let unlocked = false;
    try {
        const rows = await queryConnection(
            connection,
            getAdvisoryLockSql(mode).release,
            [key1, key2],
        );
        unlocked = isPostgresTrue(rows[0]?.unlocked);
        if (!unlocked) {
            throw new Error('PostgreSQL advisory lock was not held by its dedicated connection');
        }
    } finally {
        if (unlocked) {
            await returnUnlockedConnection(sequelize, connection);
        } else {
            await destroyConnection(sequelize, connection);
        }
    }
}

function createAcquiredLock(sequelize, connection, name, key1, key2, mode, options = {}) {
    let releasePromise = null;
    let state = 'held';
    let heartbeatInProgress = false;
    let heartbeatTimer = null;
    let lossReported = false;
    let lossCleanupPromise = null;

    const detachConnectionListeners = () => {
        if (typeof connection?.removeListener !== 'function') return;
        connection.removeListener('error', handleConnectionError);
        connection.removeListener('end', handleConnectionEnd);
    };

    const reportLoss = (error) => {
        if (state !== 'held' || lossReported) return;
        lossReported = true;
        state = 'lost';
        if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
        }
        detachConnectionListeners();
        lossCleanupPromise = destroyConnection(sequelize, connection).catch(cleanupError => {
            console.error('[DatabaseLock] Lost lease connection cleanup failed:', cleanupError?.message || cleanupError);
        });
        try {
            const callbackResult = options.onLost?.(error);
            Promise.resolve(callbackResult).catch(callbackError => {
                console.error('[DatabaseLock] Lease-loss callback failed:', callbackError?.message || callbackError);
            });
        } catch (callbackError) {
            console.error('[DatabaseLock] Lease-loss callback failed:', callbackError?.message || callbackError);
        }
    };
    const handleConnectionError = error => reportLoss(
        error instanceof Error ? error : new Error('PostgreSQL advisory-lock connection failed'),
    );
    const handleConnectionEnd = () => reportLoss(
        new Error('PostgreSQL advisory-lock connection ended unexpectedly'),
    );

    if (typeof options.onLost === 'function' && typeof connection?.once === 'function') {
        connection.once('error', handleConnectionError);
        connection.once('end', handleConnectionEnd);
    }

    const heartbeatIntervalMs = Number.parseInt(String(options.heartbeatIntervalMs || ''), 10);
    const heartbeatTimeoutMs = Number.parseInt(String(options.heartbeatTimeoutMs || ''), 10);
    if (typeof options.onLost === 'function' && Number.isFinite(heartbeatIntervalMs) && heartbeatIntervalMs > 0) {
        heartbeatTimer = setInterval(async () => {
            if (state !== 'held' || heartbeatInProgress) return;
            heartbeatInProgress = true;
            let timeoutId = null;
            try {
                const heartbeatQuery = queryConnection(connection, 'SELECT 1', []);
                if (Number.isFinite(heartbeatTimeoutMs) && heartbeatTimeoutMs > 0) {
                    await Promise.race([
                        heartbeatQuery,
                        new Promise((_, reject) => {
                            timeoutId = setTimeout(() => {
                                reject(new Error('PostgreSQL advisory-lock heartbeat timed out'));
                            }, heartbeatTimeoutMs);
                        }),
                    ]);
                } else {
                    await heartbeatQuery;
                }
            } catch (error) {
                reportLoss(error);
            } finally {
                if (timeoutId) clearTimeout(timeoutId);
                heartbeatInProgress = false;
            }
        }, heartbeatIntervalMs);
        heartbeatTimer.unref?.();
    }

    return {
        acquired: true,
        lockName: name,
        isLost: () => state === 'lost',
        async onSession(sql, values = []) {
            if (state !== 'held') throw new Error('LOCK_LOST');
            return (await connection.query(sql, values)).rows;
        },
        release: () => {
            if (state === 'lost') {
                return lossCleanupPromise || Promise.resolve();
            }
            if (!releasePromise) {
                state = 'releasing';
                if (heartbeatTimer) {
                    clearInterval(heartbeatTimer);
                    heartbeatTimer = null;
                }
                releasePromise = releaseAdvisoryLock(sequelize, connection, key1, key2, mode)
                    .finally(() => {
                        state = 'released';
                        detachConnectionListeners();
                    });
            }
            return releasePromise;
        },
    };
}

function createNoopLock(name) {
    return {
        acquired: true,
        lockName: name,
        isLost: () => false,
        release: async () => {},
    };
}

async function tryAcquireAdvisoryLockWithMode(sequelize, name, mode, options = {}) {
    if (!isPostgres(sequelize)) {
        return createNoopLock(name);
    }

    const [key1, key2] = advisoryLockKeyParts(name);
    const connection = await sequelize.connectionManager.getConnection({ type: 'WRITE' });

    try {
        const rows = await queryConnection(
            connection,
            getAdvisoryLockSql(mode).tryAcquire,
            [key1, key2],
        );
        const acquired = isPostgresTrue(rows[0]?.acquired);

        if (!acquired) {
            await releaseConnection(sequelize, connection);
            return {
                acquired: false,
                lockName: name,
                isLost: () => false,
                release: async () => {},
            };
        }

        return createAcquiredLock(sequelize, connection, name, key1, key2, mode, options);
    } catch (error) {
        await destroyConnection(sequelize, connection);
        throw error;
    }
}

async function acquireAdvisoryLockWithMode(sequelize, name, mode, options = {}) {
    if (!isPostgres(sequelize)) {
        return createNoopLock(name);
    }

    const [key1, key2] = advisoryLockKeyParts(name);
    const connection = await sequelize.connectionManager.getConnection({ type: 'WRITE' });

    try {
        const waitStartedAt = Date.now();
        await queryConnection(
            connection,
            getAdvisoryLockSql(mode).acquire,
            [key1, key2],
        );
        recordBlockingLockWait(name, mode, waitStartedAt);

        return createAcquiredLock(sequelize, connection, name, key1, key2, mode, options);
    } catch (error) {
        await destroyConnection(sequelize, connection);
        throw error;
    }
}

async function tryAcquireAdvisoryLock(sequelize, name, options) {
    return tryAcquireAdvisoryLockWithMode(sequelize, name, ADVISORY_LOCK_MODES.EXCLUSIVE, options);
}

async function acquireAdvisoryLock(sequelize, name, options) {
    return acquireAdvisoryLockWithMode(sequelize, name, ADVISORY_LOCK_MODES.EXCLUSIVE, options);
}

async function acquireAdvisorySharedLock(sequelize, name, options) {
    return acquireAdvisoryLockWithMode(sequelize, name, ADVISORY_LOCK_MODES.SHARED, options);
}

async function acquireTransactionAdvisoryLock(sequelize, name, transaction) {
    if (!transaction) throw new Error('Transaction is required for a transaction advisory lock');
    if (!isPostgres(sequelize)) return { acquired: true, lockName: name };

    const [key1, key2] = advisoryLockKeyParts(name);
    await sequelize.query('SELECT pg_advisory_xact_lock($1, $2)', {
        bind: [key1, key2],
        transaction,
    });
    return { acquired: true, lockName: name };
}

async function tryAcquireTransactionAdvisoryLock(sequelize, name, transaction) {
    if (!transaction) throw new Error('Transaction is required for a transaction advisory lock');
    if (!isPostgres(sequelize)) return { acquired: true, lockName: name };

    const [key1, key2] = advisoryLockKeyParts(name);
    const [rows] = await sequelize.query('SELECT pg_try_advisory_xact_lock($1, $2) AS "acquired"', {
        bind: [key1, key2],
        transaction,
    });
    return {
        acquired: isPostgresTrue(rows?.[0]?.acquired),
        lockName: name,
    };
}

module.exports = {
    acquireAdvisoryLock,
    acquireAdvisorySharedLock,
    acquireTransactionAdvisoryLock,
    advisoryLockKeyParts,
    tryAcquireAdvisoryLock,
    tryAcquireTransactionAdvisoryLock,
};
