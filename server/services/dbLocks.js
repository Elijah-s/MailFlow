const crypto = require('crypto');
const { QueryTypes } = require('sequelize');

function advisoryLockKeyParts(name) {
    const hash = crypto.createHash('sha256').update(String(name)).digest();
    return [hash.readInt32BE(0), hash.readInt32BE(4)];
}

function isPostgres(sequelize) {
    return typeof sequelize?.getDialect === 'function' && sequelize.getDialect() === 'postgres';
}

async function releaseConnection(sequelize, connection) {
    if (!connection) return;
    await sequelize.connectionManager.releaseConnection(connection);
}

async function tryAcquireAdvisoryLock(sequelize, name) {
    if (!isPostgres(sequelize)) {
        return {
            acquired: true,
            lockName: name,
            release: async () => {},
        };
    }

    const [key1, key2] = advisoryLockKeyParts(name);
    const connection = await sequelize.connectionManager.getConnection({ type: 'WRITE' });
    let acquired = false;

    try {
        const rows = await sequelize.query(
            'SELECT pg_try_advisory_lock(:key1, :key2) AS "acquired"',
            {
                replacements: { key1, key2 },
                type: QueryTypes.SELECT,
                raw: true,
                connection,
            }
        );
        acquired = rows[0]?.acquired === true || rows[0]?.acquired === 't';

        if (!acquired) {
            await releaseConnection(sequelize, connection);
            return {
                acquired: false,
                lockName: name,
                release: async () => {},
            };
        }

        let released = false;
        return {
            acquired: true,
            lockName: name,
            release: async () => {
                if (released) return;
                released = true;
                try {
                    await sequelize.query(
                        'SELECT pg_advisory_unlock(:key1, :key2)',
                        {
                            replacements: { key1, key2 },
                            type: QueryTypes.SELECT,
                            raw: true,
                            connection,
                        }
                    );
                } finally {
                    await releaseConnection(sequelize, connection);
                }
            },
        };
    } catch (error) {
        await releaseConnection(sequelize, connection);
        throw error;
    }
}

async function withAdvisoryLock(sequelize, name, callback) {
    const lock = await tryAcquireAdvisoryLock(sequelize, name);
    if (!lock.acquired) {
        return { skipped: true, reason: 'lock_not_acquired', lockName: name };
    }

    try {
        return await callback();
    } finally {
        await lock.release();
    }
}

module.exports = {
    advisoryLockKeyParts,
    tryAcquireAdvisoryLock,
    withAdvisoryLock,
};
