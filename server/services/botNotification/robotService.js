const { Op, Transaction } = require('sequelize');
const defaultModels = require('../../models');
const { assertBotNotificationPermissionActivated } = require('../../authorization/permissionKeysets');
const {
    decryptCredential,
    encryptCredential,
    fingerprintWebhookUrl,
    maskWebhookUrl,
    normalizeWebhookUrl,
} = require('./credentials');
const { sanitizeConfigInfo } = require('./configService');
const {
    serializeDelivery,
    _internal: { buildDeliveryInclude },
} = require('./deliveryQueryService');
const { acquireNotificationGate } = require('./notificationLocks');
const {
    codedError,
    nextWindow,
    normalizeRobotPayload,
    parseConfigVersion,
    parseRobotId,
} = require('./robotContract');
const { databaseNow } = require('./store');
const { assertWebhookFingerprintUnique } = require('./webhookDedupe');

const CREATE_KEY_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const CREATE_REQUEST_UNIQUE_ALIASES = ['createRequestId', 'create_request_id'];
const WEBHOOK_UNIQUE_ALIASES = ['webhookFingerprint', 'webhook_fingerprint'];
const SERVER_OWNED_INPUT_FIELDS = new Set(['userId', 'requestId', 'lockTimeoutMs']);

function toIso(value) {
    return value ? new Date(value).toISOString() : null;
}

function idString(value) {
    return value == null ? null : String(value);
}

function bigintString(value, fallback = '0') {
    return value == null ? fallback : String(value);
}

function stripServerOwnedFields(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(
        Object.entries(value).filter(([key]) => !SERVER_OWNED_INPUT_FIELDS.has(key)),
    );
}

function robotPayloadFromInput(input) {
    return stripServerOwnedFields(Object.prototype.hasOwnProperty.call(input, 'payload') ? input.payload : input);
}

function dataIntegrityError(field) {
    const error = codedError('BOT_NOTIFICATION_DATA_INTEGRITY_INVALID', 500);
    error.field = field;
    return error;
}

function requiredVersionString(value, field) {
    if (typeof value !== 'string' || value.length === 0) throw dataIntegrityError(field);
    return value;
}

function requiredVersionInteger(value, field) {
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < 1) throw dataIntegrityError(field);
    return number;
}

function updateLock(transaction) {
    return transaction?.LOCK?.UPDATE || Transaction.LOCK.UPDATE;
}

function shareLock(transaction) {
    return transaction?.LOCK?.SHARE || Transaction.LOCK.SHARE;
}

function normalizeUniqueToken(value) {
    return String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function collectUniqueErrorTokens(error) {
    const tokens = [];
    const push = value => {
        if (value != null && value !== '') tokens.push(normalizeUniqueToken(value));
    };
    const collectFields = fields => {
        if (Array.isArray(fields)) {
            fields.forEach(push);
            return;
        }
        if (fields && typeof fields === 'object') {
            Object.keys(fields).forEach(push);
            Object.values(fields).forEach(push);
        }
    };
    const collectSource = source => {
        if (!source || typeof source !== 'object') return;
        collectFields(source.fields);
        ['index', 'constraint', 'message', 'detail'].forEach(key => push(source[key]));
    };

    collectSource(error);
    collectSource(error?.parent);
    collectSource(error?.original);
    for (const item of error?.errors || []) {
        collectSource(item);
        push(item?.path);
        push(item?.validatorKey);
        push(item?.type);
    }
    return tokens.filter(Boolean);
}

function isUniqueConstraintError(error) {
    return error?.name === 'SequelizeUniqueConstraintError'
        || error?.parent?.code === '23505'
        || error?.original?.code === '23505';
}

function uniqueConstraintMatches(error, aliases) {
    if (!isUniqueConstraintError(error)) return false;
    const needles = aliases.map(normalizeUniqueToken);
    return collectUniqueErrorTokens(error)
        .some(token => needles.some(needle => token === needle || token.includes(needle)));
}

function parseLimit(value) {
    if (value == null || value === '') return DEFAULT_LIMIT;
    if (typeof value !== 'string' && typeof value !== 'number') throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    const text = String(value);
    if (!/^[1-9]\d*$/.test(text)) throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    return Math.min(Number(text), MAX_LIMIT);
}

function parseBusinessLineId(value) {
    if (value == null || value === '') return null;
    if (typeof value !== 'string' && typeof value !== 'number') throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    const text = String(value);
    if (!/^[1-9]\d*$/.test(text)) throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    const parsed = Number(text);
    if (!Number.isSafeInteger(parsed)) throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    return parsed;
}

function parseDate(value) {
    if (typeof value !== 'string') throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    const date = new Date(value);
    if (!Number.isFinite(date.getTime()) || date.toISOString() !== value) {
        throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    }
    return date;
}

function encodeCursor(row) {
    if (!row) return null;
    return Buffer.from(JSON.stringify({
        updatedAt: toIso(row.updatedAt),
        id: idString(row.id),
    })).toString('base64url');
}

function decodeCursor(value) {
    if (value == null || value === '') return null;
    if (typeof value !== 'string' || value.length > 300) throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    let parsed;
    try {
        parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    } catch {
        throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    }
    return {
        updatedAt: parseDate(parsed.updatedAt),
        id: parseRobotId(String(parsed.id)),
    };
}

function validateCreateKey(value) {
    if (typeof value !== 'string' || !CREATE_KEY_PATTERN.test(value)) {
        throw codedError('ROBOT_IDEMPOTENCY_KEY_REQUIRED');
    }
    return value.toLowerCase();
}

function assertModelAvailable(models, name) {
    if (!models?.[name]) throw codedError('BOT_NOTIFICATION_UPGRADE_REQUIRED', 409);
    return models[name];
}

function assertAuditModel(models) {
    const AuditLog = models && models.AuditLog;
    if (!AuditLog || typeof AuditLog.create !== 'function') {
        throw codedError('BOT_NOTIFICATION_AUDIT_UNAVAILABLE', 503);
    }
    return AuditLog;
}

function readCredentialState(robot) {
    if (!robot?.webhookUrlEncrypted) {
        return {
            webhook: { configured: false, masked: null },
            signingSecretConfigured: Boolean(robot?.signingSecretEncrypted),
            credentialState: 'missing',
        };
    }
    try {
        const webhookUrl = decryptCredential(robot.webhookUrlEncrypted, 'webhookUrl');
        const hasSigningSecret = Boolean(robot.signingSecretEncrypted);
        if (hasSigningSecret) {
            decryptCredential(robot.signingSecretEncrypted, 'signingSecret');
        }
        return {
            webhook: { configured: true, masked: maskWebhookUrl(webhookUrl) },
            signingSecretConfigured: hasSigningSecret,
            credentialState: 'configured',
        };
    } catch {
        return {
            webhook: { configured: false, masked: null },
            signingSecretConfigured: false,
            credentialState: 'invalid',
        };
    }
}

function versionAccounts(version) {
    const accounts = version?.accounts
        || version?.accountIds
        || version?.BotNotificationRobotVersionAccounts
        || version?.versionAccounts
        || [];
    return accounts.map(item => Number(item.accountId ?? item.id ?? item)).filter(Number.isSafeInteger);
}

function nullableString(...values) {
    const value = values.find(item => item != null);
    return value == null ? null : String(value);
}

function nullableInteger(value) {
    if (value == null) return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

function serializeVersion(version) {
    if (!version) return null;
    const migrationOnly = version.migrationOnly === true;
    return {
        id: idString(version.id),
        configVersion: bigintString(version.configVersion),
        effectiveFromWindow: toIso(version.effectiveFromWindow),
        baseEnabled: version.baseEnabled !== false,
        scope: {
            mode: version.scopeMode || 'selected',
            accountIds: version.scopeMode === 'all' ? [] : versionAccounts(version),
        },
        message: {
            bodyTemplate: migrationOnly
                ? nullableString(version.baseTemplate)
                : requiredVersionString(version.baseTemplate, 'version.baseTemplate'),
        },
        analysis: {
            threshold: migrationOnly
                ? nullableInteger(version.threshold)
                : requiredVersionInteger(version.threshold, 'version.threshold'),
            primary: {
                providerId: version.primaryProviderId || null,
                model: version.primaryModel || null,
            },
            fallback: {
                providerId: version.fallbackProviderId || null,
                model: version.fallbackModel || null,
            },
            messageTemplate: migrationOnly
                ? nullableString(version.analysisTemplate)
                : requiredVersionString(version.analysisTemplate, 'version.analysisTemplate'),
        },
    };
}

function serializeTest(row) {
    if (!row) return null;
    return {
        id: idString(row.id),
        requestId: row.requestId || null,
        robotId: idString(row.robotId),
        messageType: row.messageType || null,
        status: row.status || null,
        requestStartedAt: toIso(row.requestStartedAt),
        finishedAt: toIso(row.finishedAt),
        lastHttpStatus: row.lastHttpStatus || null,
        lastProviderCode: row.lastProviderCode || null,
        lastErrorCode: row.lastErrorCode || null,
        lastProviderInfo: row.lastProviderInfo == null ? null : sanitizeConfigInfo(row.lastProviderInfo),
    };
}

function serializeRobot(robot, { savedVersion = null, activeVersion = null, lastDelivery = null, lastTest = null, effectiveAt = null } = {}) {
    const credential = readCredentialState(robot);
    return {
        id: idString(robot.id),
        name: robot.name || null,
        note: robot.note || null,
        enabled: Boolean(robot.enabled),
        aiEnabled: Boolean(robot.aiEnabled),
        configVersion: bigintString(robot.configVersion, '0'),
        activationEpoch: bigintString(robot.activationEpoch, '0'),
        analysisEpoch: bigintString(robot.analysisEpoch, '0'),
        credentialVersion: bigintString(robot.credentialVersion, '0'),
        eligibleFromWindow: toIso(robot.eligibleFromWindow),
        analysisEligibleFromWindow: toIso(robot.analysisEligibleFromWindow),
        testCooldownUntil: toIso(robot.testCooldownUntil),
        updatedAt: toIso(robot.updatedAt),
        deletedAt: toIso(robot.deletedAt),
        webhook: credential.webhook,
        signingSecretConfigured: credential.signingSecretConfigured,
        credentialState: credential.credentialState,
        savedVersion: serializeVersion(savedVersion),
        activeVersion: serializeVersion(activeVersion),
        effectiveAt: toIso(effectiveAt || savedVersion?.effectiveFromWindow || null),
        lastDelivery: lastDelivery ? serializeDelivery(lastDelivery) : null,
        lastTest: serializeTest(lastTest),
    };
}

async function findVersion(models, where, transaction) {
    if (!models.BotNotificationRobotVersion?.findOne) return null;
    const include = models.BotNotificationRobotVersionAccount
        ? [{ model: models.BotNotificationRobotVersionAccount, as: 'accounts', attributes: ['accountId'], required: false }]
        : undefined;
    return models.BotNotificationRobotVersion.findOne({
        where: { migrationOnly: false, ...where },
        include,
        transaction,
        order: [['effectiveFromWindow', 'DESC'], ['configVersion', 'DESC']],
    });
}

async function loadRobotView(robot, { models, transaction, at = new Date() } = {}) {
    const savedVersion = await findVersion(models, {
        robotId: robot.id,
        configVersion: robot.configVersion,
    }, transaction);
    const activeVersion = await findVersion(models, {
        robotId: robot.id,
        activationEpoch: robot.activationEpoch,
        migrationOnly: false,
        effectiveFromWindow: { [Op.lte]: at },
    }, transaction);
    const lastDeliveryQuery = models.BotNotificationDelivery?.findOne ? {
        where: { robotId: robot.id },
        transaction,
        include: buildDeliveryInclude(models),
        order: [['updatedAt', 'DESC'], ['id', 'DESC']],
    } : null;
    const [lastDelivery, lastTest] = await Promise.all([
        lastDeliveryQuery ? models.BotNotificationDelivery.findOne(lastDeliveryQuery) : null,
        models.BotNotificationTest?.findOne ? models.BotNotificationTest.findOne({
            where: { robotId: robot.id },
            transaction,
            order: [['createdAt', 'DESC'], ['id', 'DESC']],
        }) : null,
    ]);
    return serializeRobot(robot, {
        savedVersion,
        activeVersion,
        lastDelivery,
        lastTest,
        effectiveAt: savedVersion?.effectiveFromWindow,
    });
}

async function validateScopeAccounts(scope, { models, transaction, enabled, existingAccountIds = [] }) {
    if (scope.mode === 'all') return [];
    if (scope.accountIds.length === 0) {
        if (enabled) throw codedError('ROBOT_SCOPE_INVALID');
        return [];
    }
    const MailAccount = assertModelAvailable(models, 'MailAccount');
    const rows = await MailAccount.findAll({
        where: { id: { [Op.in]: scope.accountIds } },
        transaction,
        lock: shareLock(transaction),
    });
    const existing = new Set(existingAccountIds.map(Number).filter(Number.isSafeInteger));
    const found = new Set(rows.map(account => Number(account?.id)).filter(Number.isSafeInteger));
    const operational = new Set(rows
        .filter(account => account && account.removedAt == null && account.isActive !== false)
        .map(account => Number(account.id)));
    if (scope.accountIds.some(id => !found.has(id))) throw codedError('ROBOT_SCOPE_INVALID');
    if (enabled) {
        if (scope.accountIds.some(id => !operational.has(id))) throw codedError('ROBOT_SCOPE_INVALID');
        return rows;
    }
    if (scope.accountIds.some(id => !existing.has(id) && !operational.has(id))) {
        throw codedError('ROBOT_SCOPE_INVALID');
    }
    return rows;
}

function validateAnalysisRoutes(aiConfig, analysis) {
    if (!analysis.enabled) return;
    const primary = analysis.primary;
    if (!primary.providerId || !primary.model) throw codedError('BOT_NOTIFICATION_ANALYSIS_MODEL_REQUIRED');
    const provider = (aiConfig?.providers || []).find(item => item?.id === primary.providerId);
    if (!provider || provider.isActive === false || !provider.apiKey || !Array.isArray(provider.models) || !provider.models.includes(primary.model)) {
        throw codedError('BOT_NOTIFICATION_ANALYSIS_MODEL_INVALID');
    }
    const fallback = analysis.fallback;
    if (fallback.providerId || fallback.model) {
        const fallbackProvider = (aiConfig?.providers || []).find(item => item?.id === fallback.providerId);
        if (!fallbackProvider || fallbackProvider.isActive === false || !fallbackProvider.apiKey
            || !Array.isArray(fallbackProvider.models) || !fallbackProvider.models.includes(fallback.model)
            || (fallback.providerId === primary.providerId && fallback.model === primary.model)) {
            throw codedError('BOT_NOTIFICATION_ANALYSIS_FALLBACK_INVALID');
        }
    }
}

function makeAcquireGate(deps, models) {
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

function loadCancellationService(deps = {}) {
    if (deps.cancellationService) return deps.cancellationService;
    try {
        return require('./cancellationService');
    } catch {
        throw codedError('BOT_NOTIFICATION_CANCELLATION_SERVICE_UNAVAILABLE', 503);
    }
}

async function loadAiConfig(deps = {}) {
    if (typeof deps.getAiConfig === 'function') return deps.getAiConfig();
    return require('../aiConfigStore').getAiConfig();
}

function incrementBigInt(value) {
    return (BigInt(String(value ?? '0')) + 1n).toString();
}

async function createVersion({ models, robot, normalized, version, activationEpoch, effectiveFromWindow, transaction }) {
    const versionRow = await models.BotNotificationRobotVersion.create({
        robotId: robot.id,
        configVersion: version,
        activationEpoch,
        effectiveFromWindow,
        scopeMode: normalized.scope.mode,
        baseEnabled: normalized.baseEnabled,
        baseTemplate: normalized.message.bodyTemplate,
        analysisTemplate: normalized.analysis.messageTemplate,
        threshold: normalized.analysis.threshold,
        primaryProviderId: normalized.analysis.primary.providerId,
        primaryModel: normalized.analysis.primary.model,
        fallbackProviderId: normalized.analysis.fallback.providerId,
        fallbackModel: normalized.analysis.fallback.model,
        migrationOnly: false,
        createdAt: effectiveFromWindow,
    }, { transaction });
    if (normalized.scope.mode === 'selected' && normalized.scope.accountIds.length > 0) {
        await models.BotNotificationRobotVersionAccount.bulkCreate(
            normalized.scope.accountIds.map(accountId => ({ versionId: versionRow.id, accountId })),
            { transaction },
        );
    }
    versionRow.accountIds = normalized.scope.accountIds;
    return versionRow;
}

async function ensureWebhookIsUnique({ models, sequelize, fingerprint, robotId, transaction }) {
    await assertWebhookFingerprintUnique({
        models,
        sequelize,
        transaction,
        fingerprint,
        excludeMailRobotId: robotId,
        duplicateErrorFactory: () => codedError('ROBOT_WEBHOOK_DUPLICATE', 409),
    });
}

async function loadCreateReplay({ models, idempotencyKey, requestHash, transaction, at }) {
    const existing = await models.BotNotificationRobot.findOne({
        where: { createRequestId: idempotencyKey },
        transaction,
        lock: transaction ? updateLock(transaction) : undefined,
    });
    if (!existing) return null;
    if (existing.createRequestHash !== requestHash) {
        throw codedError('ROBOT_IDEMPOTENCY_CONFLICT', 409);
    }
    return {
        replayed: true,
        robot: await loadRobotView(existing, { models, transaction, at }),
    };
}

async function createRobot(input = {}, deps = {}) {
    const models = deps.models || defaultModels;
    assertModelAvailable(models, 'BotNotificationRobot');
    assertModelAvailable(models, 'BotNotificationRobotVersion');
    assertModelAvailable(models, 'BotNotificationRobotVersionAccount');
    const AuditLog = assertAuditModel(models);
    const sequelize = deps.sequelize || defaultModels.sequelize;
    const now = deps.now || (() => new Date());
    const activationGuard = deps.activationGuard || assertBotNotificationPermissionActivated;
    const acquireGate = makeAcquireGate(deps, models);
    const idempotencyKey = validateCreateKey(input.idempotencyKey);
    const normalized = normalizeRobotPayload(robotPayloadFromInput(input), { creating: true });
    const gate = await acquireGate({ globalExclusive: false, waitMs: input.lockTimeoutMs || 12000 });
    if (!gate.acquired) throw codedError('ROBOT_BUSY', 409);

    try {
        try {
            return await sequelize.transaction(async (transaction) => {
                const currentTime = await databaseNow({ sequelize, transaction, now });
                const existingReplay = await loadCreateReplay({
                    models,
                    idempotencyKey,
                    requestHash: normalized.requestHash,
                    transaction,
                    at: currentTime,
                });
                if (existingReplay) return existingReplay;

                await validateScopeAccounts(normalized.scope, { models, transaction, enabled: normalized.enabled });
                if (normalized.analysis.enabled) validateAnalysisRoutes(await loadAiConfig(deps), normalized.analysis);
                if (normalized.enabled) await activationGuard({ models, transaction });

                const hasWebhook = Boolean(normalized.credentials.webhookUrl);
                const hasSecret = Boolean(normalized.credentials.signingSecret);
                if (normalized.enabled && !hasWebhook) throw codedError('BOT_NOTIFICATION_NOT_CONFIGURED');
                const webhookUrl = hasWebhook ? normalizeWebhookUrl(normalized.credentials.webhookUrl) : null;
                const fingerprint = webhookUrl ? fingerprintWebhookUrl(webhookUrl) : null;
                await ensureWebhookIsUnique({ models, sequelize, fingerprint, transaction });

                const effectiveFromWindow = nextWindow(currentTime);
                const configVersion = '1';
                const activationEpoch = normalized.enabled ? '1' : '0';
                const analysisEpoch = normalized.analysis.enabled ? '1' : '0';
                const credentialVersion = hasWebhook || hasSecret ? '1' : '0';
                const robot = await models.BotNotificationRobot.create({
                    name: normalized.name,
                    note: normalized.note,
                    enabled: normalized.enabled,
                    aiEnabled: normalized.analysis.enabled,
                    configVersion,
                    activationEpoch,
                    analysisEpoch,
                    credentialVersion,
                    eligibleFromWindow: effectiveFromWindow,
                    analysisEligibleFromWindow: effectiveFromWindow,
                    webhookUrlEncrypted: webhookUrl ? encryptCredential(webhookUrl, 'webhookUrl') : null,
                    signingSecretEncrypted: hasSecret ? encryptCredential(normalized.credentials.signingSecret, 'signingSecret') : null,
                    webhookFingerprint: fingerprint,
                    createRequestId: idempotencyKey,
                    createRequestHash: normalized.requestHash,
                    updatedBy: input.userId || null,
                    createdAt: currentTime,
                    updatedAt: currentTime,
                }, { transaction });
                const savedVersion = await createVersion({
                    models,
                    robot,
                    normalized,
                    version: configVersion,
                    activationEpoch,
                    effectiveFromWindow,
                    transaction,
                });
                await AuditLog.create({
                    action: 'bot_notification.robot.create',
                    userId: input.userId || null,
                    resource: 'bot_notification_robot',
                    resourceId: robot.id,
                    success: true,
                    details: {
                        requestId: input.requestId || null,
                        createRequestId: idempotencyKey,
                        enabled: normalized.enabled,
                        aiEnabled: normalized.analysis.enabled,
                        webhookConfigured: Boolean(fingerprint),
                        configVersion,
                    },
                }, { transaction });
                return {
                    replayed: false,
                    robot: serializeRobot(robot, { savedVersion, effectiveAt: effectiveFromWindow }),
                };
            });
        } catch (error) {
            if (uniqueConstraintMatches(error, CREATE_REQUEST_UNIQUE_ALIASES)) {
                const replayAt = await databaseNow({ sequelize, now });
                const replay = await loadCreateReplay({
                    models,
                    idempotencyKey,
                    requestHash: normalized.requestHash,
                    at: replayAt,
                });
                if (replay) return replay;
                throw codedError('ROBOT_IDEMPOTENCY_CONFLICT', 409);
            }
            if (uniqueConstraintMatches(error, WEBHOOK_UNIQUE_ALIASES)) {
                throw codedError('ROBOT_WEBHOOK_DUPLICATE', 409);
            }
            throw error;
        }
    } finally {
        await gate.release();
    }
}

async function getRobot(robotId, deps = {}) {
    const models = deps.models || defaultModels;
    const sequelize = deps.sequelize || defaultModels.sequelize;
    const id = parseRobotId(robotId);
    const robot = await assertModelAvailable(models, 'BotNotificationRobot').findByPk(id);
    if (!robot) throw codedError('ROBOT_NOT_FOUND', 404);
    const at = await databaseNow({ sequelize, now: deps.now });
    return loadRobotView(robot, { models, at });
}

async function updateRobot(robotId, input = {}, deps = {}) {
    const models = deps.models || defaultModels;
    assertModelAvailable(models, 'BotNotificationRobot');
    assertModelAvailable(models, 'BotNotificationRobotVersion');
    assertModelAvailable(models, 'BotNotificationRobotVersionAccount');
    const AuditLog = assertAuditModel(models);
    const id = parseRobotId(robotId);
    const clientPayload = robotPayloadFromInput(input);
    const expectedVersion = parseConfigVersion(clientPayload.expectedConfigVersion);
    const normalized = normalizeRobotPayload(clientPayload, { creating: false });
    const sequelize = deps.sequelize || defaultModels.sequelize;
    const now = deps.now || (() => new Date());
    const activationGuard = deps.activationGuard || assertBotNotificationPermissionActivated;
    const cancellationService = loadCancellationService(deps);
    const acquireGate = makeAcquireGate(deps, models);
    const gate = await acquireGate({ robotId: id, waitMs: input.lockTimeoutMs || 12000 });
    if (!gate.acquired) throw codedError('ROBOT_BUSY', 409);

    try {
        try {
            return await sequelize.transaction(async (transaction) => {
                const robot = await models.BotNotificationRobot.findByPk(id, {
                    transaction,
                    lock: updateLock(transaction),
                });
                if (!robot || robot.deletedAt) throw codedError('ROBOT_NOT_FOUND', 404);
                if (BigInt(String(robot.configVersion)) !== BigInt(expectedVersion)) {
                    throw codedError('ROBOT_CONFIG_CONFLICT', 409);
                }
                const currentSavedVersion = await findVersion(models, {
                    robotId: robot.id,
                    configVersion: robot.configVersion,
                }, transaction);
                // An old browser omitting the new field must not re-enable base notifications.
                if (normalized.baseEnabled === undefined) {
                    if (!currentSavedVersion) throw codedError('BOT_NOTIFICATION_DATA_INTEGRITY_INVALID', 500);
                    normalized.baseEnabled = currentSavedVersion.baseEnabled !== false;
                }
                await validateScopeAccounts(normalized.scope, {
                    models,
                    transaction,
                    enabled: normalized.enabled,
                    existingAccountIds: versionAccounts(currentSavedVersion),
                });

                const replacingWebhook = Boolean(normalized.credentials.webhookUrl);
                const replacingSecret = Boolean(normalized.credentials.signingSecret);
                const clearingSecret = Boolean(normalized.credentials.clearSigningSecret) && Boolean(robot.signingSecretEncrypted);
                const nextWebhookUrl = replacingWebhook ? normalizeWebhookUrl(normalized.credentials.webhookUrl) : null;
                const nextWebhookEncrypted = replacingWebhook
                    ? encryptCredential(nextWebhookUrl, 'webhookUrl')
                    : robot.webhookUrlEncrypted;
                const nextSecretEncrypted = replacingSecret
                    ? encryptCredential(normalized.credentials.signingSecret, 'signingSecret')
                    : (normalized.credentials.clearSigningSecret ? null : robot.signingSecretEncrypted);
                const nextFingerprint = replacingWebhook ? fingerprintWebhookUrl(nextWebhookUrl) : robot.webhookFingerprint;
                if (normalized.enabled) {
                    if (!nextWebhookEncrypted) throw codedError('BOT_NOTIFICATION_NOT_CONFIGURED');
                    if (!replacingWebhook) normalizeWebhookUrl(decryptCredential(nextWebhookEncrypted, 'webhookUrl'));
                    if (!replacingSecret && nextSecretEncrypted) decryptCredential(nextSecretEncrypted, 'signingSecret');
                }
                if (replacingWebhook) await ensureWebhookIsUnique({ models, sequelize, fingerprint: nextFingerprint, robotId: id, transaction });
                if (normalized.enabled) await activationGuard({ models, transaction });
                if (normalized.enabled && normalized.analysis.enabled) validateAnalysisRoutes(await loadAiConfig(deps), normalized.analysis);

                const currentTime = await databaseNow({ sequelize, transaction, now });
                const effectiveFromWindow = nextWindow(currentTime);
                let activationEpoch = bigintString(robot.activationEpoch, '0');
                let analysisEpoch = bigintString(robot.analysisEpoch, '0');
                let credentialVersion = bigintString(robot.credentialVersion, '0');
                const wasEnabled = Boolean(robot.enabled);
                const wasAiEnabled = Boolean(robot.aiEnabled);
                const credentialChanged = replacingWebhook || replacingSecret || clearingSecret;
                const shouldAdvanceBaseLowerBound = credentialChanged || (!wasEnabled && normalized.enabled);
                const shouldAdvanceAnalysisLowerBound = !wasAiEnabled && normalized.analysis.enabled;
                if (credentialChanged || wasEnabled !== normalized.enabled) activationEpoch = incrementBigInt(activationEpoch);
                if (wasAiEnabled !== normalized.analysis.enabled) analysisEpoch = incrementBigInt(analysisEpoch);
                if (credentialChanged) credentialVersion = incrementBigInt(credentialVersion);

                if ((wasEnabled && !normalized.enabled) || credentialChanged) {
                    await cancellationService.cancelDeliveries({
                        models,
                        transaction,
                        robotId: id,
                        analysisOnly: false,
                        reason: credentialChanged ? 'credential_changed' : 'robot_disabled',
                        now: currentTime,
                    });
                } else if (wasAiEnabled && !normalized.analysis.enabled) {
                    await cancellationService.cancelDeliveries({
                        models,
                        transaction,
                        robotId: id,
                        analysisOnly: true,
                        reason: 'analysis_disabled',
                        now: currentTime,
                    });
                }

                const configVersion = incrementBigInt(robot.configVersion);
                await robot.update({
                    name: normalized.name,
                    note: normalized.note,
                    enabled: normalized.enabled,
                    aiEnabled: normalized.analysis.enabled,
                    configVersion,
                    activationEpoch,
                    analysisEpoch,
                    credentialVersion,
                    eligibleFromWindow: shouldAdvanceBaseLowerBound ? effectiveFromWindow : robot.eligibleFromWindow,
                    analysisEligibleFromWindow: shouldAdvanceAnalysisLowerBound ? effectiveFromWindow : robot.analysisEligibleFromWindow,
                    webhookUrlEncrypted: nextWebhookEncrypted,
                    signingSecretEncrypted: nextSecretEncrypted,
                    webhookFingerprint: nextFingerprint,
                    updatedBy: input.userId || null,
                    updatedAt: currentTime,
                }, { transaction });
                const savedVersion = await createVersion({
                    models,
                    robot,
                    normalized,
                    version: configVersion,
                    activationEpoch,
                    effectiveFromWindow,
                    transaction,
                });
                await AuditLog.create({
                    action: 'bot_notification.robot.update',
                    userId: input.userId || null,
                    resource: 'bot_notification_robot',
                    resourceId: id,
                    success: true,
                    details: {
                        requestId: input.requestId || null,
                        enabledBefore: wasEnabled,
                        enabledAfter: normalized.enabled,
                        aiEnabledBefore: wasAiEnabled,
                        aiEnabledAfter: normalized.analysis.enabled,
                        credentialChanged,
                        configVersion,
                    },
                }, { transaction });
                return serializeRobot(robot, { savedVersion, effectiveAt: effectiveFromWindow });
            });
        } catch (error) {
            if (uniqueConstraintMatches(error, WEBHOOK_UNIQUE_ALIASES)) {
                throw codedError('ROBOT_WEBHOOK_DUPLICATE', 409);
            }
            throw error;
        }
    } finally {
        await gate.release();
    }
}

async function deleteRobot(robotId, input = {}, deps = {}) {
    const models = deps.models || defaultModels;
    assertModelAvailable(models, 'BotNotificationRobot');
    const AuditLog = assertAuditModel(models);
    const id = parseRobotId(robotId);
    const expectedVersion = parseConfigVersion(input.expectedConfigVersion);
    const sequelize = deps.sequelize || defaultModels.sequelize;
    const now = deps.now || (() => new Date());
    const cancellationService = loadCancellationService(deps);
    const acquireGate = makeAcquireGate(deps, models);
    const gate = await acquireGate({ robotId: id, waitMs: input.lockTimeoutMs || 12000 });
    if (!gate.acquired) throw codedError('ROBOT_BUSY', 409);

    try {
        return await sequelize.transaction(async (transaction) => {
            const robot = await models.BotNotificationRobot.findByPk(id, {
                transaction,
                lock: updateLock(transaction),
            });
            if (!robot) throw codedError('ROBOT_NOT_FOUND', 404);
            if (robot.deletedAt) {
                return { id, deletedAt: toIso(robot.deletedAt), cancelledDeliveryCount: 0 };
            }
            if (BigInt(String(robot.configVersion)) !== BigInt(expectedVersion)) {
                throw codedError('ROBOT_CONFIG_CONFLICT', 409);
            }
            const currentTime = await databaseNow({ sequelize, transaction, now });
            const result = await cancellationService.cancelDeliveries({
                models,
                transaction,
                robotId: id,
                analysisOnly: false,
                reason: 'robot_deleted',
                now: currentTime,
            });
            await robot.update({
                enabled: false,
                aiEnabled: false,
                configVersion: incrementBigInt(robot.configVersion),
                activationEpoch: incrementBigInt(robot.activationEpoch),
                analysisEpoch: incrementBigInt(robot.analysisEpoch),
                credentialVersion: incrementBigInt(robot.credentialVersion),
                webhookUrlEncrypted: null,
                signingSecretEncrypted: null,
                webhookFingerprint: null,
                deletedAt: currentTime,
                updatedBy: input.userId || null,
                updatedAt: currentTime,
            }, { transaction });
            await AuditLog.create({
                action: 'bot_notification.robot.delete',
                userId: input.userId || null,
                resource: 'bot_notification_robot',
                resourceId: id,
                success: true,
                details: {
                    requestId: input.requestId || null,
                    cancelledDeliveryCount: result.cancelledDeliveryCount || 0,
                },
            }, { transaction });
            return {
                id,
                deletedAt: toIso(currentTime),
                cancelledDeliveryCount: result.cancelledDeliveryCount || 0,
            };
        });
    } finally {
        await gate.release();
    }
}

async function listRobots(params = {}, deps = {}) {
    const models = deps.models || defaultModels;
    const Robot = assertModelAvailable(models, 'BotNotificationRobot');
    if (!Robot.findAll || !Robot.count) throw codedError('BOT_NOTIFICATION_UPGRADE_REQUIRED', 409);
    const limit = parseLimit(params.limit);
    const businessLineId = parseBusinessLineId(params.businessLineId);
    const cursor = decodeCursor(params.cursor);
    const where = {};
    if (params.q) {
        const q = String(params.q).trim();
        if (q.length > 60) throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
        where[Op.or] = [{ name: { [Op.iLike]: `%${q}%` } }, { note: { [Op.iLike]: `%${q}%` } }];
    }
    if (params.status === 'enabled') {
        where.enabled = true;
        where.deletedAt = null;
    } else if (params.status === 'disabled') {
        where.enabled = false;
        where.deletedAt = null;
    }
    else if (params.status === 'deleted') where.deletedAt = { [Op.ne]: null };
    else if (params.status == null || params.status === '') where.deletedAt = null;
    else throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    if (cursor) {
        where[Op.and] = [
            ...(where[Op.and] || []),
            {
                [Op.or]: [
                    { updatedAt: { [Op.lt]: cursor.updatedAt } },
                    { updatedAt: cursor.updatedAt, id: { [Op.lt]: cursor.id } },
                ],
            },
        ];
    }

    const rows = await Robot.findAll({
        where,
        order: [['updatedAt', 'DESC'], ['id', 'DESC']],
        ...(businessLineId == null ? { limit: limit + 1 } : {}),
    });
    let total = await Robot.count({ where });
    const at = await databaseNow({ sequelize: deps.sequelize || defaultModels.sequelize, now: deps.now });
    let pairs = await Promise.all(rows.map(async row => ({
        row,
        view: await loadRobotView(row, { models, at }),
    })));
    if (businessLineId != null) {
        pairs = pairs.filter(({ view }) => {
            const scope = view.savedVersion?.scope;
            return scope?.mode === 'all' || scope?.accountIds?.includes(businessLineId);
        });
        total = pairs.length;
    }
    const pagePairs = pairs.slice(0, limit);
    return {
        items: pagePairs.map(pair => pair.view),
        nextCursor: pairs.length > limit ? encodeCursor(pagePairs.at(-1).row) : null,
        total,
    };
}

async function listBusinessLines(deps = {}) {
    const models = deps.models || defaultModels;
    const MailAccount = assertModelAvailable(models, 'MailAccount');
    const accounts = await MailAccount.findAll({
        attributes: ['id', 'externalCode', 'email', 'isActive', 'removedAt'],
        where: { externalCode: { [Op.ne]: null } },
        order: [['externalCode', 'ASC'], ['id', 'ASC']],
    });
    return accounts.map(account => ({
        id: Number(account.id),
        externalCode: account.externalCode || null,
        displayName: account.externalCode || `Account ${account.id}`,
        operational: account.removedAt == null && account.isActive !== false,
    }));
}

module.exports = {
    createRobot,
    deleteRobot,
    getRobot,
    listBusinessLines,
    listRobots,
    serializeRobot,
    serializeTest,
    serializeVersion,
    updateRobot,
    _internal: {
        loadRobotView,
        validateAnalysisRoutes,
        validateCreateKey,
        validateScopeAccounts,
    },
};
