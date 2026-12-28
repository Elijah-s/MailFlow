'use strict';

function migrationRequired() {
    return Object.assign(new Error('BOT_NOTIFICATION_MIGRATION_REQUIRED: apply the explicit multi-robot migration before starting this version'),
        { code: 'BOT_NOTIFICATION_MIGRATION_REQUIRED' });
}

async function assertNotificationSchema(sequelize) {
    let rows;
    try {
        [rows] = await sequelize.query(`SELECT "dispatchVersion",
            (SELECT "baseEnabled" FROM "BotNotificationRobotVersions" LIMIT 1) AS "baseMode",
            (SELECT "requiresBaseDelivery" FROM "BotNotificationDeliveries" LIMIT 1) AS "baseDependency",
            (SELECT "senderStatsJson" FROM "BotNotificationBatches" LIMIT 1) AS "senderStatistics"
            FROM "BotNotificationConfigs" WHERE "id"=1`);
    } catch (error) {
        if (['42P01', '42703'].includes(error.original?.code || error.parent?.code)) throw migrationRequired();
        throw error;
    }
    if (rows[0]?.dispatchVersion !== 2) throw migrationRequired();
}

module.exports = { assertNotificationSchema };
