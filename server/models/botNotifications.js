'use strict';

const { Op } = require('sequelize');

module.exports = function defineBotNotificationsModels({ sequelize, DataTypes }) {
    const BotNotificationIngressFact = sequelize.define('BotNotificationIngressFact', {
        emailId: {
            type: DataTypes.INTEGER,
            primaryKey: true,
            references: {
                model: 'Emails',
                key: 'id',
            },
        },
        accountId: {
            type: DataTypes.INTEGER,
            allowNull: false,
            references: {
                model: 'MailAccounts',
                key: 'id',
            },
        },
        source: {
            type: DataTypes.STRING(30),
            allowNull: false,
        },
        windowKind: {
            type: DataTypes.STRING(30),
            allowNull: false,
        },
        notificationEligibility: {
            type: DataTypes.STRING(20),
            allowNull: false,
        },
    }, {
        tableName: 'BotNotificationIngressFacts',
        indexes: [
            { fields: ['notificationEligibility', 'createdAt'], name: 'bot_notification_ingress_eligibility_created_idx' },
            { fields: ['accountId'], name: 'bot_notification_ingress_account_idx' },
        ],
    });

    const {
        BotNotificationConfig, BotNotificationRobot, BotNotificationRobotVersion,
        BotNotificationRobotVersionAccount, BotNotificationBatch, BotNotificationAnalysisJob,
        BotNotificationDelivery, BotNotificationTest,
    } = require('./botNotification')(sequelize, DataTypes);

    const BotNotificationEvent = sequelize.define('BotNotificationEvent', {
        id: {
            type: DataTypes.BIGINT,
            primaryKey: true,
            autoIncrement: true,
        },
        emailId: {
            type: DataTypes.INTEGER,
            allowNull: false,
            unique: true,
            references: {
                model: 'Emails',
                key: 'id',
            },
        },
        accountId: {
            type: DataTypes.INTEGER,
            allowNull: false,
            references: {
                model: 'MailAccounts',
                key: 'id',
            },
        },
        businessLine: {
            type: DataTypes.STRING(32),
            allowNull: true,
        },
        entryType: {
            type: DataTypes.STRING(30),
            allowNull: false,
        },
        activationEpoch: {
            type: DataTypes.BIGINT,
            allowNull: false,
        },
        status: {
            type: DataTypes.STRING(20),
            allowNull: false,
            defaultValue: 'pending',
        },
        occurredAt: {
            type: DataTypes.DATE,
            allowNull: false,
        },
        batchId: {
            type: DataTypes.BIGINT,
            allowNull: true,
            references: {
                model: 'BotNotificationBatches',
                key: 'id',
            },
        },
        errorCode: {
            type: DataTypes.STRING(80),
            allowNull: true,
        },
        cancelReason: {
            type: DataTypes.STRING(80),
            allowNull: true,
        },
    }, {
        tableName: 'BotNotificationEvents',
        indexes: [
            { fields: ['emailId'], unique: true, name: 'bot_notification_event_email_unique' },
            { fields: ['activationEpoch', 'status', 'createdAt'], name: 'bot_notification_event_epoch_status_created_idx' },
            { fields: ['activationEpoch', 'businessLine', 'status', 'createdAt'], name: 'bot_notification_event_epoch_line_status_created_idx' },
            { fields: ['batchId'], name: 'bot_notification_event_batch_idx' },
            {
                fields: ['occurredAt', 'id'],
                where: { status: 'pending', businessLine: { [Op.ne]: null } },
                name: 'bot_notification_event_pending_occurred_idx',
            },
            {
                fields: ['accountId', 'activationEpoch', 'occurredAt', 'id'],
                where: { status: 'pending' },
                name: 'bot_notification_event_pending_account_idx',
            },
        ],
    });

    return {
        BotNotificationIngressFact,
        BotNotificationConfig,
        BotNotificationRobot,
        BotNotificationRobotVersion,
        BotNotificationRobotVersionAccount,
        BotNotificationBatch,
        BotNotificationAnalysisJob,
        BotNotificationDelivery,
        BotNotificationTest,
        BotNotificationEvent,
    };
};
