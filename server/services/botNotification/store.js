function plain(instance) {
    if (!instance) return null;
    if (typeof instance.get === 'function') return instance.get({ plain: true });
    if (typeof instance.toJSON === 'function') return instance.toJSON();
    return instance;
}

async function databaseNow({ sequelize, transaction, now } = {}) {
    let dialect = null;
    try {
        dialect = typeof sequelize?.getDialect === 'function' ? sequelize.getDialect() : null;
    } catch {
        dialect = null;
    }
    if (dialect === 'postgres') {
        if (typeof sequelize.query !== 'function') {
            const error = new Error('BOT_NOTIFICATION_DB_CLOCK_UNAVAILABLE');
            error.code = 'BOT_NOTIFICATION_DB_CLOCK_UNAVAILABLE';
            error.status = 503;
            throw error;
        }
        const [rows] = await sequelize.query('SELECT clock_timestamp() AS "now"', { transaction });
        const value = rows?.[0]?.now;
        return value instanceof Date ? value : new Date(value);
    }
    if (typeof now === 'function') return now();
    return new Date();
}

function clearLease(values = {}) {
    return {
        ...values,
        leaseToken: null,
        lockedAt: null,
        leaseExpiresAt: null,
        lockedBy: null,
    };
}

function safeErrorCode(error, fallback = 'BOT_NOTIFICATION_ERROR') {
    const value = String(error?.code || error?.message || fallback || 'BOT_NOTIFICATION_ERROR');
    const code = value.split(':')[0].trim();
    return /^[A-Z0-9_]{3,80}$/.test(code) ? code : fallback;
}

module.exports = {
    clearLease,
    databaseNow,
    plain,
    safeErrorCode,
};
