const crypto = require('crypto');
const { Transaction } = require('sequelize');

const defaultModels = require('../../models');
const { decryptCredential } = require('./credentials');
const { renderTestMessage } = require('./messageTemplate');
const { acquireNotificationGate } = require('./notificationLocks');
const { codedError, parseConfigVersion, parseRobotId } = require('./robotContract');
const { databaseNow } = require('./store');
const { sanitizeConfigInfo } = require('./configService');
const { sanitizeProviderInfo, sendTextWebhook, validateWebhookUrl } = require('./webhookClient');

const TEST_COOLDOWN_MS = 30000;
const TEST_REQUEST_TIMEOUT_MS = 120000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function parseRequestId(value) {
    const text = String(value ?? '').trim();
    if (!UUID_PATTERN.test(text)) throw codedError('BOT_NOTIFICATION_TEST_REQUEST_INVALID');
    return text.toLowerCase();
}

function normalizeMessageType(value) {
    if (value === undefined) return 'base';
    if (value !== 'base' && value !== 'analysis') throw codedError('BOT_NOTIFICATION_TEST_MESSAGE_TYPE_INVALID');
    return value;
}

function resolveLockSequelize(deps = {}) {
    const models = deps.models || defaultModels;
    return deps.lockSequelize
        ?? models.notificationLockSequelize
        ?? defaultModels.notificationLockSequelize;
}

function buildTestRequestHash({ robotId, messageType, requestId, robotConfigVersion, credentialVersion }) {
    const tuple = [
        'bot-notification-test/v2',
        String(robotId),
        String(messageType),
        String(requestId),
        String(robotConfigVersion),
        String(credentialVersion),
    ];
    return crypto.createHash('sha256').update(JSON.stringify(tuple)).digest('hex');
}

function serializeTest(row) {
    if (!row) return null;
    const value = row.get ? row.get({ plain: true }) : row;
    return {
        id: String(value.id),
        requestId: value.requestId,
        robotId: String(value.robotId),
        messageType: value.messageType,
        status: value.status,
        requestStartedAt: value.requestStartedAt ? new Date(value.requestStartedAt).toISOString() : null,
        finishedAt: value.finishedAt ? new Date(value.finishedAt).toISOString() : null,
        lastHttpStatus: value.lastHttpStatus || null,
        lastProviderCode: value.lastProviderCode || null,
        lastErrorCode: value.lastErrorCode || null,
        lastProviderInfo: value.lastProviderInfo ? sanitizeConfigInfo(value.lastProviderInfo) : null,
    };
}

async function loadRobot(models, robotId, options) {
    const robot = await models.BotNotificationRobot?.findByPk?.(robotId, options);
    if (!robot || robot.deletedAt) throw codedError('ROBOT_NOT_FOUND', 404);
    return robot;
}

async function loadSavedVersion(models, robot, options) {
    const version = await models.BotNotificationRobotVersion?.findOne?.({
        where: {
            robotId: String(robot.id),
            configVersion: String(robot.configVersion),
            migrationOnly: false,
        },
        transaction: options?.transaction,
        lock: options?.lock,
    });
    if (!version) throw codedError('BOT_NOTIFICATION_UPGRADE_REQUIRED', 409);
    return version;
}

function normalizeOutcome(result = {}) {
    if (result.outcome) return result;
    if (result.success) return { ...result, outcome: 'success' };
    return { ...result, outcome: result.retryable ? 'retryable_rejection' : 'permanent_rejection' };
}

function testStatusFromOutcome(outcome) {
    if (outcome === 'success') return 'success';
    if (outcome === 'unknown') return 'unknown';
    return 'failed';
}

async function setCooldown(robot, value, transaction) {
    if (typeof robot.update === 'function') {
        await robot.update({ testCooldownUntil: value }, { transaction });
    } else {
        robot.testCooldownUntil = value;
    }
}

async function updateTestRow(testRow, values, transaction, models) {
    if (models?.BotNotificationTest?.update) {
        const [updated] = await models.BotNotificationTest.update(values, {
            where: {
                robotId: String(testRow.robotId),
                requestId: testRow.requestId,
                status: 'pending',
                credentialVersion: String(testRow.credentialVersion),
            },
            transaction,
        });
        if (updated !== 1) {
            const current = await models.BotNotificationTest.findOne?.({
                where: { robotId: String(testRow.robotId), requestId: testRow.requestId },
                transaction,
            });
            return current || testRow;
        }
        Object.assign(testRow, values);
        return testRow;
    }
    if (typeof testRow.update === 'function') return testRow.update(values, { transaction });
    Object.assign(testRow, values);
    return testRow;
}

function testRowHashMatches(testRow) {
    if (!testRow?.requestHash) return false;
    return testRow.requestHash === buildTestRequestHash({
        robotId: testRow.robotId,
        messageType: testRow.messageType,
        requestId: testRow.requestId,
        robotConfigVersion: testRow.robotConfigVersion,
        credentialVersion: testRow.credentialVersion,
    });
}

function normalizeAfterGateLoss(result, error) {
    if (result?.outcome === 'unknown') return result;
    return {
        ...result,
        success: false,
        outcome: 'unknown',
        errorCode: 'BOT_NOTIFICATION_PROVIDER_UNKNOWN',
        providerInfo: error?.code || 'notification gate lost after provider response',
    };
}

function assertGateHeldForFinalize(gate) {
    if (gate.signal?.aborted) {
        const error = new Error('BOT_NOTIFICATION_GATE_LOST');
        error.code = 'BOT_NOTIFICATION_GATE_LOST';
        throw error;
    }
    gate.assertHeld?.();
}

async function prepareTest({ input, models, sequelize, transaction, now }) {
    const robotId = parseRobotId(input.robotId);
    const expectedConfigVersion = parseConfigVersion(input.expectedConfigVersion);
    const messageType = normalizeMessageType(input.messageType);
    const requestId = parseRequestId(input.requestId);
    const existing = await loadExistingTestRequest({
        input: { robotId, messageType, requestId },
        models,
        sequelize,
        transaction,
        now,
    });
    if (existing) return { existing };

    const currentTime = await databaseNow({ sequelize, transaction, now });
    const config = await models.BotNotificationConfig?.findByPk?.(1, { transaction, lock: transaction?.LOCK?.SHARE || Transaction.LOCK.SHARE });
    if (!config?.enabled) throw codedError('ROBOT_DISABLED_BY_GLOBAL', 409);

    const robot = await loadRobot(models, robotId, { transaction, lock: transaction?.LOCK?.UPDATE || Transaction.LOCK.UPDATE });
    if (String(robot.configVersion) !== expectedConfigVersion) throw codedError('ROBOT_CONFIG_CONFLICT', 409);
    const version = await loadSavedVersion(models, robot, { transaction, lock: transaction?.LOCK?.SHARE || Transaction.LOCK.SHARE });
    const requestHash = buildTestRequestHash({
        robotId,
        messageType,
        requestId,
        robotConfigVersion: robot.configVersion,
        credentialVersion: robot.credentialVersion,
    });
    if (robot.testCooldownUntil && new Date(robot.testCooldownUntil) > currentTime) {
        throw codedError('BOT_NOTIFICATION_TEST_COOLDOWN', 429);
    }
    if (!robot.webhookUrlEncrypted) {
        throw codedError('BOT_NOTIFICATION_NOT_CONFIGURED');
    }
    const webhookUrl = decryptCredential(robot.webhookUrlEncrypted, 'webhookUrl');
    const signingSecret = robot.signingSecretEncrypted
        ? decryptCredential(robot.signingSecretEncrypted, 'signingSecret')
        : '';
    validateWebhookUrl(webhookUrl);
    const template = messageType === 'analysis' ? version.analysisTemplate : version.baseTemplate;
    const text = renderTestMessage(messageType, template, currentTime);
    const testRow = await models.BotNotificationTest.create({
        robotId,
        requestId,
        requestHash,
        messageType,
        robotConfigVersion: String(robot.configVersion),
        credentialVersion: String(robot.credentialVersion),
        robotName: robot.name,
        status: 'pending',
        requestStartedAt: currentTime,
        createdAt: currentTime,
        updatedAt: currentTime,
    }, { transaction });
    await setCooldown(robot, new Date(currentTime.getTime() + TEST_COOLDOWN_MS), transaction);
    return {
        testRow,
        webhookUrl,
        signingSecret,
        text,
        credentialVersion: String(robot.credentialVersion),
    };
}

async function loadExistingTestRequest({ input, models, sequelize, transaction, now }) {
    const robotId = parseRobotId(input.robotId);
    const messageType = normalizeMessageType(input.messageType);
    const requestId = parseRequestId(input.requestId);
    const existing = await models.BotNotificationTest?.findOne?.({
        where: { robotId, requestId },
        transaction,
        lock: transaction?.LOCK?.UPDATE || Transaction.LOCK.UPDATE,
    });
    if (!existing) return null;
    if (existing.messageType !== messageType || !testRowHashMatches(existing)) {
        throw codedError('ROBOT_IDEMPOTENCY_CONFLICT', 409);
    }
    const currentTime = await databaseNow({ sequelize, transaction, now });
    return recoverStalePendingTest(existing, { models, now, currentTime, transaction });
}

async function finalizeTest({ models, sequelize, testRow, delivery, now, transaction }) {
    const normalized = normalizeOutcome(delivery);
    const status = testStatusFromOutcome(normalized.outcome);
    const finishedAt = await databaseNow({ sequelize, transaction, now });
    const updated = await updateTestRow(testRow, {
        status,
        finishedAt,
        lastHttpStatus: normalized.httpStatus || null,
        lastProviderCode: normalized.providerCode || null,
        lastErrorCode: normalized.errorCode || null,
        lastProviderInfo: sanitizeProviderInfo(normalized.providerInfo || ''),
        updatedAt: finishedAt,
    }, transaction, models);
    return serializeTest(updated);
}

async function recoverStalePendingTest(testRow, { models, now, currentTime, transaction } = {}) {
    if (testRow?.status !== 'pending' || !testRow.requestStartedAt) return testRow;
    const clock = now || (() => new Date());
    const effectiveTime = currentTime || clock();
    if (new Date(testRow.requestStartedAt).getTime() + TEST_REQUEST_TIMEOUT_MS > effectiveTime.getTime()) {
        return testRow;
    }
    return updateTestRow(testRow, {
        status: 'unknown',
        finishedAt: effectiveTime,
        lastErrorCode: 'BOT_NOTIFICATION_PROVIDER_UNKNOWN',
        lastProviderInfo: 'test request timed out',
        updatedAt: effectiveTime,
    }, transaction, models);
}

async function sendTestNotification(input = {}, deps = {}) {
    const models = deps.models || defaultModels;
    const sequelize = deps.sequelize || defaultModels.sequelize;
    const now = deps.now || (() => new Date());
    const acquireGate = deps.acquireGate || acquireNotificationGate;
    const robotId = parseRobotId(input.robotId);
    const normalizedInput = {
        ...input,
        robotId,
        expectedConfigVersion: parseConfigVersion(input.expectedConfigVersion),
        messageType: normalizeMessageType(input.messageType),
        requestId: parseRequestId(input.requestId),
    };
    const lockSequelize = resolveLockSequelize({ ...deps, models });
    const replayGate = await acquireGate({
        robotId,
        send: false,
        waitMs: input.lockTimeoutMs ?? 12000,
        lockSequelize,
    });
    if (!replayGate.acquired) throw codedError('ROBOT_BUSY', 409);
    try {
        const existing = await sequelize.transaction(async transaction => loadExistingTestRequest({
            input: normalizedInput,
            models,
            sequelize,
            transaction,
            now,
        }));
        if (existing) return serializeTest(existing);
    } finally {
        await replayGate.release?.();
    }

    const gate = await acquireGate({
        robotId,
        send: true,
        waitMs: input.lockTimeoutMs ?? 12000,
        lockSequelize,
    });
    if (!gate.acquired) throw codedError('ROBOT_BUSY', 409);
    try {
        const prepared = await sequelize.transaction(async transaction => prepareTest({
            input: normalizedInput,
            models,
            sequelize,
            transaction,
            now,
        }));
        if (prepared.existing) return serializeTest(prepared.existing);

        gate.assertHeld?.();
        let delivery = normalizeOutcome(await (deps.sendWebhook || sendTextWebhook)({
            webhookUrl: prepared.webhookUrl,
            signingSecret: prepared.signingSecret,
            text: prepared.text,
            transport: deps.transport,
            timeoutMs: 10000,
            signal: gate.signal,
            now: now(),
        }));
        try {
            assertGateHeldForFinalize(gate);
        } catch (error) {
            delivery = normalizeAfterGateLoss(delivery, error);
        }
        return sequelize.transaction(async transaction => finalizeTest({
            models,
            sequelize,
            testRow: prepared.testRow,
            delivery,
            now,
            transaction,
        }));
    } finally {
        await gate.release?.();
    }
}

async function getTest(robotId, requestId, deps = {}) {
    const models = deps.models || defaultModels;
    const sequelize = deps.sequelize || models.sequelize || (models === defaultModels ? defaultModels.sequelize : null);
    const now = deps.now || (() => new Date());
    const acquireGate = deps.acquireGate || acquireNotificationGate;
    const parsedRobotId = parseRobotId(robotId);
    const parsedRequestId = parseRequestId(requestId);
    const row = await models.BotNotificationTest?.findOne?.({
        where: { robotId: parsedRobotId, requestId: parsedRequestId },
    });
    if (!row) throw codedError('ROBOT_NOT_FOUND', 404);
    if (row.status === 'pending' && row.requestStartedAt) {
        const gate = await acquireGate({
            robotId: parsedRobotId,
            send: false,
            waitMs: 0,
            lockSequelize: resolveLockSequelize({ ...deps, models }),
        });
        if (gate.acquired) {
            try {
                gate.assertHeld?.();
                if (sequelize?.transaction) {
                    const recovered = await sequelize.transaction(async transaction => {
                        const lockedRow = await models.BotNotificationTest.findOne({
                            where: { robotId: parsedRobotId, requestId: parsedRequestId },
                            transaction,
                            lock: transaction?.LOCK?.UPDATE || Transaction.LOCK.UPDATE,
                        });
                        if (!lockedRow) throw codedError('ROBOT_NOT_FOUND', 404);
                        const currentTime = await databaseNow({ sequelize, transaction, now });
                        return recoverStalePendingTest(lockedRow, { models, now, currentTime, transaction });
                    });
                    return serializeTest(recovered);
                }
                await recoverStalePendingTest(row, { models, now });
            } finally {
                await gate.release?.();
            }
        }
    }
    return serializeTest(row);
}

module.exports = {
    getTest,
    sendTestNotification,
    _internal: {
        buildTestRequestHash,
        codedError,
        normalizeOutcome,
        parseConfigVersion,
        parseRequestId,
        parseRobotId,
        prepareTest,
        recoverStalePendingTest,
        serializeTest,
        testStatusFromOutcome,
    },
};
