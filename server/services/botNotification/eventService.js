const { Transaction } = require('sequelize');
const defaultModels = require('../../models');
const {
    ENTRY_TYPE_VALUES,
    EVENT_STATUS,
    NOTIFICATION_ELIGIBILITY_VALUES,
    SOURCE_VALUES,
    WINDOW_KIND_VALUES,
} = require('./constants');
const defaultWindowBarrier = require('./windowBarrier');
const { normalizeExternalCode, isValidExternalCodeFormat } = require('../../utils/externalAccounts');

function assertTransaction(transaction) {
    if (!transaction) {
        throw new Error('BOT_NOTIFICATION_TRANSACTION_REQUIRED');
    }
}

function assertOneOf(name, value, allowedValues) {
    if (!allowedValues.includes(value)) {
        throw new Error(`BOT_NOTIFICATION_INVALID_${name}`);
    }
}

function lockShareOption(transaction) {
    return transaction?.LOCK?.SHARE || Transaction.LOCK.SHARE;
}

async function insertOnceByEmailId({ sequelize, tableName, values, transaction }) {
    const generator = sequelize.getQueryInterface().queryGenerator;
    const timestamp = new Date();
    const row = { ...values, createdAt: timestamp, updatedAt: timestamp };
    const fields = Object.keys(row);
    // Catching 23505 leaves PostgreSQL's transaction aborted, even inside a savepoint.
    // Only the email identity conflict is expected; other constraints must still fail.
    const [rows] = await sequelize.query(`
        INSERT INTO ${generator.quoteTable(tableName)} (${fields.map(field => generator.quoteIdentifier(field)).join(', ')})
        VALUES (${fields.map((_, index) => `$${index + 1}`).join(', ')})
        ON CONFLICT (${generator.quoteIdentifier('emailId')}) DO NOTHING
        RETURNING *
    `, { bind: Object.values(row), transaction });
    return rows[0] || null;
}

async function getClockTimestamp({ sequelize, transaction, now = () => new Date() }) {
    if (typeof sequelize?.getDialect === 'function' && sequelize.getDialect() === 'postgres') {
        const [rows] = await sequelize.query('SELECT clock_timestamp() AS "now"', { transaction });
        return rows?.[0]?.now instanceof Date ? rows[0].now : new Date(rows?.[0]?.now);
    }
    return now();
}

async function recordIngressFact(input, deps = {}) {
    const { sequelize = defaultModels.sequelize } = deps;
    const { emailId, accountId, source, windowKind, notificationEligibility, transaction } = input;
    assertTransaction(transaction);
    assertOneOf('SOURCE', source, SOURCE_VALUES);
    assertOneOf('WINDOW_KIND', windowKind, WINDOW_KIND_VALUES);
    assertOneOf('ELIGIBILITY', notificationEligibility, NOTIFICATION_ELIGIBILITY_VALUES);

    const fact = await insertOnceByEmailId({
        sequelize,
        tableName: 'BotNotificationIngressFacts',
        values: {
            emailId,
            accountId,
            source,
            windowKind,
            notificationEligibility,
        },
        transaction,
    });
    return { status: fact ? 'created' : 'duplicate' };
}

function getStrictBusinessLine(account) {
    const raw = String(account?.externalCode || '').trim();
    const canonical = normalizeExternalCode(raw);
    if (!raw || raw !== canonical || !isValidExternalCodeFormat(raw)) {
        return null;
    }
    return raw;
}

async function createEventOnce(sequelize, values, transaction) {
    const event = await insertOnceByEmailId({ sequelize, tableName: 'BotNotificationEvents', values, transaction });
    return { created: event !== null, event };
}

async function recordInboxEntry(input, deps = {}) {
    const {
        models = defaultModels,
        sequelize = defaultModels.sequelize,
        windowBarrier = defaultWindowBarrier,
        logger = console,
        now,
    } = deps;
    const { emailId, accountId, entryType, transaction } = input;
    assertTransaction(transaction);
    assertOneOf('ENTRY_TYPE', entryType, ENTRY_TYPE_VALUES);

    const fact = await models.BotNotificationIngressFact.findByPk(emailId, { transaction });
    if (!fact || fact.notificationEligibility !== 'live_new') {
        return { status: 'historical' };
    }

    const lock = await windowBarrier.acquireSharedWindowLock({ sequelize, transaction, accountId });
    if (!lock.acquired) {
        logger.error?.('[BotNotification] window shared lock unavailable', { emailId, accountId, errorCode: lock.errorCode });
        return { status: 'unavailable', errorCode: lock.errorCode };
    }

    const occurredAt = await getClockTimestamp({ sequelize, transaction, now });
    const config = await models.BotNotificationConfig.findByPk(1, {
        transaction,
        lock: lockShareOption(transaction),
    });
    if (!config) {
        logger.error?.('[BotNotification] config singleton missing', { emailId, accountId, errorCode: 'BOT_NOTIFICATION_CONFIG_MISSING' });
        return { status: 'unavailable', errorCode: 'BOT_NOTIFICATION_CONFIG_MISSING' };
    }
    if (!config.enabled) {
        return { status: 'disabled' };
    }

    const account = await models.MailAccount.findByPk(accountId, {
        transaction,
        lock: lockShareOption(transaction),
    });
    const businessLine = getStrictBusinessLine(account);
    if (!businessLine) {
        const inserted = await createEventOnce(sequelize, {
            emailId,
            accountId,
            businessLine: null,
            entryType,
            activationEpoch: config.activationEpoch,
            status: EVENT_STATUS.FAILED,
            occurredAt,
            errorCode: 'INVALID_BUSINESS_LINE',
        }, transaction);
        return {
            status: inserted.created ? 'invalid_business_line' : 'duplicate',
            errorCode: 'INVALID_BUSINESS_LINE',
        };
    }

    const inserted = await createEventOnce(sequelize, {
        emailId,
        accountId,
        businessLine,
        entryType,
        activationEpoch: config.activationEpoch,
        status: EVENT_STATUS.PENDING,
        occurredAt,
    }, transaction);
    return inserted.created ? { status: 'created', event: inserted.event } : { status: 'duplicate' };
}

module.exports = {
    recordIngressFact,
    recordInboxEntry,
    _internal: {
        getClockTimestamp,
        getStrictBusinessLine,
    },
};
