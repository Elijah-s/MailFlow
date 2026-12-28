'use strict';

const { Op } = require('sequelize');

module.exports = function defineBotNotificationModels(sequelize, DataTypes) {
    const big = (defaultValue = 0) => ({ type: DataTypes.BIGINT, allowNull: false, defaultValue });
    const text = (length, allowNull = true) => ({ type: DataTypes.STRING(length), allowNull });
    const date = (allowNull = true) => ({ type: DataTypes.DATE, allowNull });
    const id = () => ({ type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true });
    const fk = (model, type = DataTypes.BIGINT, allowNull = false) => ({
        type, allowNull, references: { model, key: 'id' }, onDelete: 'RESTRICT', onUpdate: 'CASCADE',
    });
    const lease = () => ({
        leaseToken: { type: DataTypes.UUID, allowNull: true }, lockedAt: date(), leaseExpiresAt: date(),
        lockedBy: text(120), requestStartedAt: date(), cancelRequestedAt: date(),
    });
    const receipt = () => ({
        lastHttpStatus: { type: DataTypes.INTEGER, allowNull: true },
        lastProviderCode: { type: DataTypes.INTEGER, allowNull: true },
        lastErrorCode: text(80), lastProviderInfo: text(500),
    });
    const routes = () => ({
        primaryProviderId: text(100), primaryModel: text(100),
        fallbackProviderId: text(100), fallbackModel: text(100),
    });
    const define = (name, attributes, indexes = [], options = {}) => sequelize.define(name, attributes, {
        tableName: `${name}s`, indexes, ...options,
    });

    const BotNotificationConfig = define('BotNotificationConfig', {
        id: { type: DataTypes.SMALLINT, primaryKey: true, defaultValue: 1 },
        enabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        configVersion: big(), activationEpoch: big(), eligibleFromWindow: date(false),
        dispatchVersion: { type: DataTypes.SMALLINT, allowNull: false, defaultValue: 2 },
        updatedBy: { ...fk('Users', DataTypes.INTEGER, true), onDelete: 'SET NULL' },
    });
    const BotNotificationRobot = define('BotNotificationRobot', {
        id: id(), name: text(60, false), note: text(160),
        enabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        aiEnabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        configVersion: big(1), activationEpoch: big(), analysisEpoch: big(), credentialVersion: big(),
        eligibleFromWindow: date(false), analysisEligibleFromWindow: date(false),
        webhookUrlEncrypted: { type: DataTypes.TEXT, allowNull: true },
        signingSecretEncrypted: { type: DataTypes.TEXT, allowNull: true },
        webhookFingerprint: text(64), deletedAt: date(),
        testCooldownUntil: date(), nextSendAllowedAt: date(), lastDispatchStartedAt: date(),
        createRequestId: { type: DataTypes.UUID, allowNull: false, unique: true },
        createRequestHash: text(64, false),
        updatedBy: { ...fk('Users', DataTypes.INTEGER, true), onDelete: 'SET NULL' },
    }, [
        { name: 'bot_notification_robot_webhook_unique', unique: true, fields: ['webhookFingerprint'],
            where: { deletedAt: null, webhookFingerprint: { [require('sequelize').Op.ne]: null } } },
        { name: 'bot_notification_robot_created_idx', fields: ['createdAt', 'id'] },
    ]);
    const BotNotificationRobotVersion = define('BotNotificationRobotVersion', {
        id: id(), robotId: fk('BotNotificationRobots'), configVersion: big(1), activationEpoch: big(),
        effectiveFromWindow: date(false), scopeMode: text(12, false),
        migrationOnly: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        baseTemplate: { type: DataTypes.TEXT, allowNull: true },
        baseEnabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
        analysisTemplate: { type: DataTypes.TEXT, allowNull: true },
        threshold: { type: DataTypes.INTEGER, allowNull: true }, ...routes(),
    }, [
        { name: 'bot_notification_robot_version_unique', unique: true, fields: ['robotId', 'configVersion'] },
        { name: 'bot_notification_robot_version_owner_unique', unique: true, fields: ['id', 'robotId'] },
        { name: 'bot_notification_robot_version_effective_idx', fields: ['robotId', 'activationEpoch', 'effectiveFromWindow', 'configVersion'] },
    ], { updatedAt: false });
    const BotNotificationRobotVersionAccount = define('BotNotificationRobotVersionAccount', {
        versionId: { ...fk('BotNotificationRobotVersions'), primaryKey: true },
        accountId: { ...fk('MailAccounts', DataTypes.INTEGER), primaryKey: true },
    }, [], { timestamps: false });
    const BotNotificationBatch = define('BotNotificationBatch', {
        id: id(), accountId: fk('MailAccounts', DataTypes.INTEGER), businessLine: text(32, false),
        activationEpoch: big(), eventCount: { type: DataTypes.INTEGER, allowNull: false },
        windowStartedAt: date(false), windowClosedAt: date(false), sealedAt: date(false),
        status: { ...text(20, false), defaultValue: 'sealed' },
        senderStatsJson: { type: DataTypes.JSONB, allowNull: true },
    }, [
        { name: 'bot_notification_batch_account_epoch_status_idx', fields: ['accountId', 'activationEpoch', 'status'] },
        { name: 'bot_notification_batch_business_line_idx', fields: ['businessLine'] },
    ], { tableName: 'BotNotificationBatches' });
    const BotNotificationAnalysisJob = define('BotNotificationAnalysisJob', {
        id: id(), batchId: fk('BotNotificationBatches'), activationEpoch: big(), configVersion: big(),
        analysisPolicyHash: text(64, false), status: { ...text(30, false), defaultValue: 'queued' },
        ...routes(), primaryProviderId: text(100, false), primaryModel: text(100, false),
        promptVersion: text(32, false), schemaVersion: text(32, false), inputHash: text(64),
        sourceEmailCount: { type: DataTypes.INTEGER, allowNull: false },
        analyzedEmailCount: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        lowConfidenceCount: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        progressPhase: { ...text(20, false), defaultValue: 'map' },
        nextWorkIndex: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        progressJson: { type: DataTypes.JSONB, allowNull: true },
        resultJson: { type: DataTypes.JSONB, allowNull: true },
        usageJson: { type: DataTypes.JSONB, allowNull: true }, progressUpdatedAt: date(),
        providerUsed: text(100), modelUsed: text(100),
        analysisAttempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        maxAnalysisAttempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 3 },
        nextRunAt: date(), analyzedAt: date(), ...lease(), lastErrorCode: text(80), lastProviderInfo: text(500),
    }, [
        { name: 'bot_notification_analysis_policy_unique', unique: true, fields: ['batchId', 'analysisPolicyHash'] },
        { name: 'bot_notification_analysis_owner_unique', unique: true, fields: ['id', 'batchId'] },
        { name: 'bot_notification_analysis_job_status_run_created_idx', fields: ['status', 'nextRunAt', 'createdAt'] },
        { name: 'bot_notification_analysis_job_lease_expires_idx', fields: ['leaseExpiresAt'] },
        { name: 'bot_notification_analysis_job_updated_id_idx', fields: [{ name: 'updatedAt', order: 'DESC' }, { name: 'id', order: 'DESC' }] },
        {
            name: 'bot_notification_analysis_active_updated_idx',
            fields: ['updatedAt', 'id'],
            where: { status: { [Op.in]: ['queued', 'analyzing', 'retrying_analysis'] } },
        },
    ]);
    const BotNotificationDelivery = define('BotNotificationDelivery', {
        id: id(), batchId: fk('BotNotificationBatches'), robotId: fk('BotNotificationRobots'),
        robotVersionId: fk('BotNotificationRobotVersions'), messageType: text(20, false),
        analysisJobId: fk('BotNotificationAnalysisJobs', DataTypes.BIGINT, true),
        parentDeliveryId: fk('BotNotificationDeliveries', DataTypes.BIGINT, true), parentMessageType: text(20),
        requiresBaseDelivery: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
        globalEpoch: big(), robotEpoch: big(), analysisEpoch: { type: DataTypes.BIGINT, allowNull: true },
        credentialVersion: big(), robotName: text(60, false), groupNote: text(160),
        legacyRenderedOnly: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        templateSnapshot: { type: DataTypes.TEXT, allowNull: true }, messageText: { type: DataTypes.TEXT, allowNull: true },
        thresholdSnapshot: { type: DataTypes.INTEGER, allowNull: true },
        status: { ...text(30, false), defaultValue: 'queued' },
        attempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        maxAttempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 5 },
        nextRunAt: date(), sentAt: date(), ...lease(), ...receipt(),
    }, [
        { name: 'bot_notification_delivery_identity_unique', unique: true, fields: ['batchId', 'robotId', 'messageType'] },
        { name: 'bot_notification_delivery_parent_unique', unique: true, fields: ['id', 'batchId', 'robotId', 'messageType'] },
        { name: 'bot_notification_delivery_robot_due_idx', fields: ['robotId', 'status', 'nextRunAt', 'id'] },
        { name: 'bot_notification_delivery_due_idx', fields: ['status', 'nextRunAt', 'id'] },
        { name: 'bot_notification_delivery_analysis_idx', fields: ['analysisJobId', 'status'] },
        { name: 'bot_notification_delivery_created_idx', fields: [{ name: 'createdAt', order: 'DESC' }, { name: 'id', order: 'DESC' }] },
        { name: 'bot_notification_delivery_batch_robot_idx', fields: ['batchId', 'robotId'] },
        {
            name: 'bot_notification_delivery_active_updated_idx',
            fields: ['updatedAt', 'id'],
            where: { status: { [Op.in]: ['waiting_analysis', 'queued', 'sending', 'retrying_delivery'] } },
        },
    ], { tableName: 'BotNotificationDeliveries' });
    const BotNotificationTest = define('BotNotificationTest', {
        id: id(), robotId: fk('BotNotificationRobots'), requestId: { type: DataTypes.UUID, allowNull: false },
        requestHash: text(64, false), messageType: text(20, false), robotConfigVersion: big(),
        credentialVersion: big(), robotName: text(60, false), status: { ...text(20, false), defaultValue: 'pending' },
        requestStartedAt: date(false), finishedAt: date(), ...receipt(),
    }, [
        { name: 'bot_notification_test_request_unique', unique: true, fields: ['robotId', 'requestId'] },
        { name: 'bot_notification_test_created_idx', fields: ['robotId', { name: 'createdAt', order: 'DESC' }, { name: 'id', order: 'DESC' }] },
    ]);
    return { BotNotificationConfig, BotNotificationRobot, BotNotificationRobotVersion,
        BotNotificationRobotVersionAccount, BotNotificationBatch, BotNotificationAnalysisJob,
        BotNotificationDelivery, BotNotificationTest };
};
