const { Transaction } = require('sequelize');
const defaultModels = require('../../models');
const { assertBotNotificationPermissionActivated } = require('../../authorization/permissionKeysets');
const { CONFIG_ID, EVENT_STATUS } = require('./constants');
const { acquireNotificationGate } = require('./notificationLocks');
const { codedError, nextWindow, parseConfigVersion } = require('./robotContract');
const { databaseNow } = require('./store');
const {
    DEFAULT_ANALYSIS_MESSAGE_TEMPLATE,
    DEFAULT_MESSAGE_TEMPLATE,
    TEMPLATE_LIMITS,
    TEMPLATE_VARIABLES,
    renderPreviewMessage,
    validateMessageTemplate,
} = require('./messageTemplate');
const { sanitizeProviderInfo } = require('./webhookClient');

const MAX_POSTGRES_BIGINT = 9223372036854775807n;
const SETTINGS_CLIENT_FIELDS = new Set(['expectedConfigVersion', 'enabled']);
const SERVER_OWNED_FIELDS = new Set(['userId', 'requestId', 'lockTimeoutMs']);

function toIso(value) {
    return value ? new Date(value).toISOString() : null;
}

function codePointLength(value) {
    return Array.from(String(value || '')).length;
}

function configVersionString(value, code = 'BOT_NOTIFICATION_CONFIG_VERSION_INVALID') {
    if (value == null) throw codedError(code);
    return parseConfigVersion(String(value));
}

function incrementVersion(value, code = 'BOT_NOTIFICATION_CONFIG_VERSION_INVALID') {
    const current = BigInt(configVersionString(value, code));
    const nextValue = current + 1n;
    if (nextValue > MAX_POSTGRES_BIGINT) throw codedError(code);
    return nextValue.toString();
}

function sanitizeConfigInfo(info) {
    return sanitizeProviderInfo(info)
        .replace(/\bhttps?:\/\/[^\s"'<>]+/gi, '[url redacted]')
        .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[email redacted]')
        .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
        .replace(/\b(api[-_ ]?key|token|secret|password|authorization)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]');
}

function getVariables(kind) {
    if (Array.isArray(TEMPLATE_VARIABLES?.[kind])) return TEMPLATE_VARIABLES[kind];
    if (Array.isArray(TEMPLATE_VARIABLES)) {
        return TEMPLATE_VARIABLES.filter(item => !item.kind || item.kind === kind);
    }
    return [];
}

function getLimits() {
    return {
        templateCharacters: Number(TEMPLATE_LIMITS?.templateCharacters || TEMPLATE_LIMITS?.template || 2000),
        renderedCharacters: Number(TEMPLATE_LIMITS?.renderedCharacters || TEMPLATE_LIMITS?.rendered || 4096),
    };
}

function deliveryPolicy() {
    return {
        schedule: 'hourly',
        timezone: 'Asia/Shanghai',
        splitBy: 'business_line',
        historicalIncluded: false,
        retryMode: 'bounded',
    };
}

function templateMetadata(kind) {
    return {
        defaultTemplate: kind === 'analysis' ? DEFAULT_ANALYSIS_MESSAGE_TEMPLATE : DEFAULT_MESSAGE_TEMPLATE,
        variables: getVariables(kind),
        limits: getLimits(),
    };
}

function serializeSettings(config) {
    if (!config) throw codedError('BOT_NOTIFICATION_CONFIG_MISSING', 503);
    return {
        enabled: Boolean(config.enabled),
        configVersion: configVersionString(config.configVersion),
        activationEpoch: configVersionString(config.activationEpoch),
        eligibleFromWindow: toIso(config.eligibleFromWindow),
        dispatchVersion: 2,
        deliveryPolicy: deliveryPolicy(),
        templates: {
            base: templateMetadata('base'),
            analysis: templateMetadata('analysis'),
        },
    };
}

function assertV2ConfigModel(models) {
    if (!models?.BotNotificationConfig?.findByPk) throw codedError('BOT_NOTIFICATION_UPGRADE_REQUIRED', 409);
    return models.BotNotificationConfig;
}

function assertAuditModel(models) {
    const AuditLog = models && models.AuditLog;
    if (!AuditLog || typeof AuditLog.create !== 'function') {
        throw codedError('BOT_NOTIFICATION_AUDIT_UNAVAILABLE', 503);
    }
    return AuditLog;
}

function getSettingsPayload(input = {}) {
    const payload = input.clientPayload && typeof input.clientPayload === 'object' && !Array.isArray(input.clientPayload)
        ? { ...input.clientPayload }
        : { ...input };
    for (const key of SERVER_OWNED_FIELDS) delete payload[key];
    return payload;
}

function validateSettingsPayload(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    }
    if (Object.keys(payload).some(key => !SETTINGS_CLIENT_FIELDS.has(key))) {
        throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    }
    if (!Object.prototype.hasOwnProperty.call(payload, 'expectedConfigVersion')) {
        throw codedError('BOT_NOTIFICATION_CONFIG_VERSION_REQUIRED');
    }
    const expectedConfigVersion = parseConfigVersion(payload.expectedConfigVersion);
    if (typeof payload.enabled !== 'boolean') throw codedError('BOT_NOTIFICATION_ENABLED_REQUIRED');
    return { expectedConfigVersion, enabled: payload.enabled };
}

function loadCancellationService(deps = {}) {
    if (deps.cancellationService) return deps.cancellationService;
    try {
        return require('./cancellationService');
    } catch {
        throw codedError('BOT_NOTIFICATION_CANCELLATION_SERVICE_UNAVAILABLE', 503);
    }
}

function affectedRowCount(result) {
    if (Array.isArray(result)) return Number(result[0] || 0);
    return Number(result || 0);
}

async function cancelPendingEvents({ models, transaction, now }) {
    const Event = models && models.BotNotificationEvent;
    if (typeof Event?.update !== 'function') throw codedError('BOT_NOTIFICATION_UPGRADE_REQUIRED', 409);
    const result = await Event.update({
        status: EVENT_STATUS.CANCELLED,
        cancelReason: 'global_disabled',
        updatedAt: now,
    }, {
        transaction,
        where: { status: EVENT_STATUS.PENDING },
    });
    return affectedRowCount(result);
}

function makeNotificationGate(deps, models) {
    if (typeof deps.acquireGate === 'function') return deps.acquireGate;
    return (options) => {
        if (Object.prototype.hasOwnProperty.call(deps, 'lockSequelize')) {
            return acquireNotificationGate({ ...options, lockSequelize: deps.lockSequelize });
        }
        if (models.notificationLockSequelize) {
            return acquireNotificationGate({ ...options, lockSequelize: models.notificationLockSequelize });
        }
        return acquireNotificationGate(options);
    };
}

async function getSettings({ models = defaultModels } = {}) {
    const Config = assertV2ConfigModel(models);
    const config = await Config.findByPk(CONFIG_ID);
    if (!config) throw codedError('BOT_NOTIFICATION_CONFIG_MISSING', 503);
    if (config.dispatchVersion != null && Number(config.dispatchVersion) !== 2) {
        throw codedError('BOT_NOTIFICATION_UPGRADE_REQUIRED', 409);
    }
    return serializeSettings(config);
}

async function updateSettings(input = {}, deps = {}) {
    const {
        models = defaultModels,
        sequelize = defaultModels.sequelize,
        now = () => new Date(),
        activationGuard = assertBotNotificationPermissionActivated,
        lockTimeoutMs = 12000,
    } = deps;
    const Config = assertV2ConfigModel(models);
    const AuditLog = assertAuditModel(models);
    const { expectedConfigVersion, enabled } = validateSettingsPayload(getSettingsPayload(input));
    const acquireGate = makeNotificationGate(deps, models);
    const gate = await acquireGate({
        globalExclusive: true,
        waitMs: input.lockTimeoutMs ?? lockTimeoutMs,
    });
    if (!gate.acquired) throw codedError('ROBOT_BUSY', 409);

    try {
        return await sequelize.transaction(async (transaction) => {
            if (enabled) await activationGuard({ models, transaction });
            const config = await Config.findByPk(CONFIG_ID, {
                transaction,
                lock: transaction?.LOCK?.UPDATE || Transaction.LOCK.UPDATE,
            });
            if (!config) throw codedError('BOT_NOTIFICATION_CONFIG_MISSING', 503);
            if (config.dispatchVersion != null && Number(config.dispatchVersion) !== 2) {
                throw codedError('BOT_NOTIFICATION_UPGRADE_REQUIRED', 409);
            }
            if (BigInt(configVersionString(config.configVersion)) !== BigInt(expectedConfigVersion)) {
                throw codedError('BOT_NOTIFICATION_CONFIG_CONFLICT', 409);
            }

            const currentTime = await databaseNow({ sequelize, transaction, now });
            const wasEnabled = Boolean(config.enabled);
            const nextConfigVersion = incrementVersion(config.configVersion);
            const nextActivationEpoch = !wasEnabled && enabled
                ? incrementVersion(config.activationEpoch)
                : configVersionString(config.activationEpoch);
            const nextEligibleFromWindow = !wasEnabled && enabled
                ? nextWindow(currentTime)
                : config.eligibleFromWindow;
            let cancelledDeliveryCount = 0;
            let cancelledEventCount = 0;

            if (wasEnabled && !enabled) {
                cancelledEventCount = await cancelPendingEvents({
                    models,
                    transaction,
                    now: currentTime,
                });
                const cancellationService = loadCancellationService(deps);
                const cancellation = await cancellationService.cancelDeliveries({
                    models,
                    transaction,
                    analysisOnly: false,
                    reason: 'global_disabled',
                    now: currentTime,
                });
                cancelledDeliveryCount = Number(cancellation.cancelledDeliveryCount || 0);
            }

            await AuditLog.create({
                action: 'bot_notification.settings.update',
                userId: input.userId || null,
                resource: 'bot_notification_settings',
                resourceId: CONFIG_ID,
                success: true,
                details: {
                    requestId: input.requestId || null,
                    beforeEnabled: wasEnabled,
                    afterEnabled: enabled,
                    configVersion: nextConfigVersion,
                    activationEpoch: nextActivationEpoch,
                    cancelledDeliveryCount,
                    cancelledEventCount,
                },
            }, { transaction });

            await config.update({
                enabled,
                configVersion: nextConfigVersion,
                activationEpoch: nextActivationEpoch,
                eligibleFromWindow: nextEligibleFromWindow,
                dispatchVersion: 2,
                updatedBy: input.userId || null,
                updatedAt: currentTime,
            }, { transaction });

            return serializeSettings(config);
        });
    } finally {
        await gate.release();
    }
}

function previewNotification({ kind, template } = {}) {
    if (!['base', 'analysis'].includes(kind)) throw codedError('BOT_NOTIFICATION_TEMPLATE_KIND_INVALID');
    validateMessageTemplate(kind, template);
    const rendered = renderPreviewMessage(kind, template);
    const text = typeof rendered === 'string' ? rendered : rendered.text;
    return {
        text,
        characterCount: codePointLength(text),
        sample: typeof rendered === 'string' ? null : rendered.sample,
    };
}

module.exports = {
    getSettings,
    previewNotification,
    sanitizeConfigInfo,
    updateSettings,
};
