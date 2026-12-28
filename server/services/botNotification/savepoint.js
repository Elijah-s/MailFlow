const defaultModels = require('../../models');

function getPersistenceErrorCode(error) {
    const code = String(error?.code || '');
    return /^BOT_NOTIFICATION_[A-Z0-9_]+$/.test(code)
        ? code
        : 'BOT_NOTIFICATION_PERSISTENCE_FAILED';
}

function buildPersistenceErrorLog({ operation, emailId, accountId, error }) {
    return {
        operation,
        emailId,
        accountId,
        errorCode: getPersistenceErrorCode(error),
    };
}

async function runNotificationSavepoint({
    transaction,
    operation,
    emailId,
    accountId,
    callback,
    sequelize = defaultModels.sequelize,
    logger = console,
}) {
    if (!transaction) throw new Error('BOT_NOTIFICATION_PARENT_TRANSACTION_REQUIRED');
    if (typeof callback !== 'function') throw new Error('BOT_NOTIFICATION_CALLBACK_REQUIRED');

    const savepoint = await sequelize.transaction({ transaction });
    let result;
    try {
        result = await callback(savepoint);
    } catch (error) {
        try {
            await savepoint.rollback();
        } catch (rollbackError) {
            rollbackError.cause = rollbackError.cause || error;
            throw rollbackError;
        }

        logger.error?.(
            '[BotNotification] persistence failed; core transaction will continue',
            buildPersistenceErrorLog({ operation, emailId, accountId, error }),
        );
        return {
            status: 'persistence_failed',
            errorCode: getPersistenceErrorCode(error),
        };
    }

    await savepoint.commit();
    return result;
}

module.exports = {
    runNotificationSavepoint,
    _internal: {
        buildPersistenceErrorLog,
        getPersistenceErrorCode,
    },
};
