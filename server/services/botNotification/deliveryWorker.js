const crypto = require('crypto');
const { Op, Transaction, literal } = require('sequelize');

const defaultModels = require('../../models');
const { CONFIG_ID } = require('./constants');
const { decryptCredential } = require('./credentials');
const { acquireNotificationGate } = require('./notificationLocks');
const { clearLease, databaseNow, plain } = require('./store');
const { isBaseDeliveryReady } = require('./analysisDemandService');
const { sanitizeProviderInfo, sendTextWebhook, validateWebhookUrl } = require('./webhookClient');

const WORKER_INTERVAL_MS = 5000;
const LEASE_MS = 120000;
const MAX_DRAIN_DELIVERIES = 20;
const MAX_DRAIN_WALL_CLOCK_MS = 24000;
const LOCAL_DRAIN_CONCURRENCY = 4;
const DELIVERY_RETRY_DELAYS_MS = [60000, 300000, 900000, 3600000];
const SENDABLE_STATUSES = ['queued', 'retrying_delivery'];
const NON_TERMINAL_DELIVERY_STATUSES = ['waiting_analysis', 'queued', 'sending', 'retrying_delivery'];
const BASE_FAILURE_TERMINAL_STATUSES = ['failed', 'cancelled', 'unknown'];
const MAX_RECONCILE_DELIVERIES = 100;

let deliveryReconcileCursor = null;

class DeliveryLeaseLostError extends Error {
    constructor() {
        super('BOT_NOTIFICATION_DELIVERY_LEASE_LOST');
        this.code = 'BOT_NOTIFICATION_DELIVERY_LEASE_LOST';
    }
}

function addMs(value, milliseconds) {
    return new Date(new Date(value).getTime() + milliseconds);
}

function updateLock(transaction) {
    return transaction?.LOCK?.UPDATE || Transaction.LOCK.UPDATE;
}

function shareLock(transaction) {
    return transaction?.LOCK?.SHARE || Transaction.LOCK.SHARE;
}

function resolveLockSequelize(deps = {}) {
    const models = deps.models || defaultModels;
    return deps.lockSequelize
        ?? models.notificationLockSequelize
        ?? defaultModels.notificationLockSequelize;
}

function normalizeOutcome(result = {}) {
    if (result.outcome) return result;
    if (result.success) return { ...result, outcome: 'success' };
    if (result.retryable) return { ...result, outcome: 'retryable_rejection' };
    return { ...result, outcome: 'permanent_rejection' };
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

function deliveryRetryPlan({ attempts, maxAttempts, outcome, errorCode, now }) {
    if (outcome === 'success') {
        return { status: 'sent', sentAt: now, nextRunAt: null, lastErrorCode: null };
    }
    if (outcome === 'unknown') {
        return {
            status: 'unknown',
            sentAt: null,
            nextRunAt: null,
            lastErrorCode: errorCode || 'BOT_NOTIFICATION_PROVIDER_UNKNOWN',
        };
    }
    if (outcome === 'retryable_rejection' && Number(attempts) < Number(maxAttempts || 5)) {
        const delay = DELIVERY_RETRY_DELAYS_MS[Math.min(Math.max(Number(attempts) - 1, 0), DELIVERY_RETRY_DELAYS_MS.length - 1)];
        return {
            status: 'retrying_delivery',
            sentAt: null,
            nextRunAt: addMs(now, delay),
            lastErrorCode: errorCode || 'BOT_NOTIFICATION_PROVIDER_RATE_LIMITED',
        };
    }
    return {
        status: 'failed',
        sentAt: null,
        nextRunAt: null,
        lastErrorCode: errorCode || 'BOT_NOTIFICATION_PROVIDER_REJECTED',
    };
}

function isRobotCurrentForDelivery(delivery) {
    const robot = delivery.robot || null;
    if (!robot) return false;
    if (robot.deletedAt || robot.enabled === false) return false;
    if (String(delivery.robotEpoch) !== String(robot.activationEpoch)) return false;
    if (String(delivery.credentialVersion) !== String(robot.credentialVersion)) return false;
    if (delivery.messageType === 'analysis') {
        if (robot.aiEnabled === false) return false;
        if (String(delivery.analysisEpoch) !== String(robot.analysisEpoch)) return false;
    }
    return true;
}

function isAccountOperational(delivery) {
    const account = delivery.batch?.account || delivery.account || null;
    return Boolean(account && !account.removedAt && account.isActive !== false);
}

function dependencyReady(delivery) {
    if (delivery.messageType !== 'analysis') return true;
    return isBaseDeliveryReady(delivery) && delivery.analysisJob?.status === 'succeeded';
}

async function failClaimedDelivery({ delivery, transaction, now, code }) {
    await delivery.update(clearLease({
        status: 'failed',
        nextRunAt: null,
        lastErrorCode: code,
        updatedAt: now,
    }), { transaction });
    return { discarded: true, reason: code, deliveryId: delivery.id };
}

async function findDeliveryOwner({ models, transaction, claimTime, deliveryId, robotId, lock = null }) {
    if (!models.BotNotificationDelivery?.findOne) return null;
    const options = {
        where: buildDueWhere({ claimTime, deliveryId, robotId }),
        order: [['id', 'ASC']],
        transaction,
        skipLocked: Boolean(lock),
    };
    if (lock) options.lock = { level: lock, of: models.BotNotificationDelivery };
    return models.BotNotificationDelivery.findOne(options);
}

async function lockRobotForDelivery({ models, transaction, robotId }) {
    const options = { transaction, lock: updateLock(transaction) };
    if (models.BotNotificationRobot?.findByPk) return models.BotNotificationRobot.findByPk(robotId, options);
    return null;
}

async function lockAnalysisJobForDelivery({ models, transaction, delivery }) {
    if (delivery?.messageType !== 'analysis' || !delivery.analysisJobId || !models.BotNotificationAnalysisJob) return null;
    const options = { transaction, lock: shareLock(transaction) };
    if (models.BotNotificationAnalysisJob.findByPk) {
        return models.BotNotificationAnalysisJob.findByPk(delivery.analysisJobId, options);
    }
    if (models.BotNotificationAnalysisJob.findOne) {
        return models.BotNotificationAnalysisJob.findOne({ where: { id: delivery.analysisJobId }, ...options });
    }
    return null;
}

async function loadBatchForDelivery({ models, transaction, delivery }) {
    if (delivery.batch) return delivery.batch;
    if (!models.BotNotificationBatch?.findByPk || !delivery.batchId) return null;
    return models.BotNotificationBatch.findByPk(delivery.batchId, {
        transaction,
        include: models.MailAccount ? [{ model: models.MailAccount, as: 'account', required: true }] : undefined,
    });
}

async function loadParentForDelivery({ models, transaction, delivery }) {
    if (delivery.parentDelivery) return delivery.parentDelivery;
    if (delivery.messageType !== 'analysis' || !delivery.parentDeliveryId || !models.BotNotificationDelivery?.findByPk) return null;
    return models.BotNotificationDelivery.findByPk(delivery.parentDeliveryId, { transaction });
}

async function resolveClaimTarget({ models, sequelize, now, deliveryId, robotId }) {
    if (deliveryId != null && robotId != null) return { deliveryId, robotId: String(robotId) };
    if (deliveryId != null && robotId == null && models.BotNotificationDelivery?.findOne) {
        const delivery = await models.BotNotificationDelivery.findOne({ attributes: ['id', 'robotId'], where: { id: deliveryId } });
        if (!delivery) return null;
        const value = plain(delivery);
        return { deliveryId: value.id, robotId: String(value.robotId) };
    }
    const candidate = await peekNextDelivery({ models, sequelize, now });
    if (!candidate) return null;
    return { deliveryId: candidate.id, robotId: String(candidate.robotId) };
}

function buildDueWhere({ claimTime, deliveryId, robotId, skipRobotIds } = {}) {
    const where = {
        status: { [Op.in]: SENDABLE_STATUSES },
        cancelRequestedAt: null,
        [Op.or]: [{ nextRunAt: null }, { nextRunAt: { [Op.lte]: claimTime } }],
    };
    if (deliveryId != null) where.id = deliveryId;
    if (robotId != null) where.robotId = String(robotId);
    const skipped = [...(skipRobotIds || [])].map(value => String(value));
    if (skipped.length > 0) where.robotId = { [Op.notIn]: skipped };
    return where;
}

function deliveryIncludes(models) {
    return [
        models.BotNotificationRobot ? { model: models.BotNotificationRobot, as: 'robot', required: true } : null,
        models.BotNotificationBatch ? {
            model: models.BotNotificationBatch,
            as: 'batch',
            required: true,
            include: models.MailAccount ? [{ model: models.MailAccount, as: 'account', required: true }] : undefined,
        } : null,
        {
            model: models.BotNotificationDelivery,
            as: 'parentDelivery',
            required: false,
            where: { status: 'sent' },
        },
        models.BotNotificationAnalysisJob ? {
            model: models.BotNotificationAnalysisJob,
            as: 'analysisJob',
            required: false,
            where: { status: 'succeeded' },
        } : null,
    ].filter(Boolean);
}

function fairDeliveryOrder(sequelize) {
    const nullsFirst = typeof sequelize?.literal === 'function'
        ? sequelize.literal('"robot"."lastDispatchStartedAt" ASC NULLS FIRST')
        : ['robot', 'lastDispatchStartedAt', 'ASC NULLS FIRST'];
    return [
        nullsFirst,
        ['nextRunAt', 'ASC'],
        ['id', 'ASC'],
    ];
}

async function peekNextDelivery({
    models = defaultModels,
    sequelize = defaultModels.sequelize,
    now,
    skipRobotIds = new Set(),
} = {}) {
    if (!models.BotNotificationDelivery?.findOne) return null;
    return sequelize.transaction(async transaction => {
        const claimTime = await databaseNow({ sequelize, transaction, now });
        const delivery = await models.BotNotificationDelivery.findOne({
            attributes: ['id', 'robotId'],
            where: buildDueWhere({ claimTime, skipRobotIds }),
            include: models.BotNotificationRobot ? [{
                model: models.BotNotificationRobot,
                as: 'robot',
                required: true,
                where: {
                    [Op.or]: [{ nextSendAllowedAt: null }, { nextSendAllowedAt: { [Op.lte]: claimTime } }],
                },
            }] : undefined,
            order: fairDeliveryOrder(sequelize),
            transaction,
            lock: shareLock(transaction),
            skipLocked: true,
        });
        return delivery ? plain(delivery) : null;
    });
}

async function claimNextDelivery({
    models = defaultModels,
    sequelize = defaultModels.sequelize,
    now,
    workerId = `bot-notification-delivery-${process.pid}`,
    deliveryId,
    robotId,
} = {}) {
    if (!models.BotNotificationDelivery?.findOne) return null;
    const target = await resolveClaimTarget({ models, sequelize, now, deliveryId, robotId });
    if (!target) return null;
    return sequelize.transaction(async transaction => {
        const claimTime = await databaseNow({ sequelize, transaction, now });
        const config = await models.BotNotificationConfig?.findByPk?.(CONFIG_ID, {
            transaction,
            lock: shareLock(transaction),
        });
        if (!config?.enabled) return null;

        const robot = await lockRobotForDelivery({ models, transaction, robotId: target.robotId });
        if (!robot) return null;

        const snapshot = await findDeliveryOwner({
            models,
            transaction,
            claimTime,
            deliveryId: target.deliveryId,
            robotId: target.robotId,
        });
        if (!snapshot) return null;
        const analysisJob = await lockAnalysisJobForDelivery({ models, transaction, delivery: snapshot });

        const delivery = await findDeliveryOwner({
            models,
            transaction,
            claimTime,
            deliveryId: target.deliveryId,
            robotId: target.robotId,
            lock: updateLock(transaction),
        });
        if (!delivery) return null;

        delivery.robot = robot;
        delivery.analysisJob = analysisJob || null;
        delivery.parentDelivery = await loadParentForDelivery({ models, transaction, delivery });
        delivery.batch = await loadBatchForDelivery({ models, transaction, delivery });

        if (String(delivery.globalEpoch) !== String(config.activationEpoch)) {
            return failClaimedDelivery({ delivery, transaction, now: claimTime, code: 'BOT_NOTIFICATION_GLOBAL_NOT_CURRENT' });
        }
        if (!isRobotCurrentForDelivery(delivery)) {
            return failClaimedDelivery({ delivery, transaction, now: claimTime, code: 'BOT_NOTIFICATION_ROBOT_NOT_CURRENT' });
        }
        if (!isAccountOperational(delivery)) {
            return failClaimedDelivery({ delivery, transaction, now: claimTime, code: 'BOT_NOTIFICATION_PARENT_ACCOUNT_INACTIVE' });
        }
        if (!dependencyReady(delivery)) return null;
        if (!delivery.messageText) {
            return failClaimedDelivery({ delivery, transaction, now: claimTime, code: 'BOT_NOTIFICATION_MESSAGE_MISSING' });
        }

        if (robot?.nextSendAllowedAt && new Date(robot.nextSendAllowedAt) > claimTime) return null;
        let webhookUrl;
        let signingSecret;
        try {
            webhookUrl = decryptCredential(robot.webhookUrlEncrypted, 'webhookUrl');
            signingSecret = robot.signingSecretEncrypted
                ? decryptCredential(robot.signingSecretEncrypted, 'signingSecret')
                : '';
            validateWebhookUrl(webhookUrl);
        } catch (error) {
            return failClaimedDelivery({
                delivery,
                transaction,
                now: claimTime,
                code: error?.code || 'BOT_NOTIFICATION_SECRET_DECRYPT_FAILED',
            });
        }

        const leaseToken = crypto.randomUUID();
        const attempts = Number(delivery.attempts || 0) + 1;
        await robot?.update?.({
            lastDispatchStartedAt: claimTime,
            nextSendAllowedAt: addMs(claimTime, 1000),
            updatedAt: claimTime,
        }, { transaction });
        await delivery.update({
            status: 'sending',
            attempts,
            leaseToken,
            lockedAt: claimTime,
            leaseExpiresAt: addMs(claimTime, LEASE_MS),
            lockedBy: workerId,
            requestStartedAt: claimTime,
            updatedAt: claimTime,
        }, { transaction });
        return {
            delivery: {
                ...(delivery.get ? delivery.get({ plain: true }) : delivery),
                status: 'sending',
                attempts,
                leaseToken,
            },
            credentials: { webhookUrl, signingSecret },
        };
    });
}

async function finalizeDelivery({
    models = defaultModels,
    sequelize = defaultModels.sequelize,
    delivery,
    result,
    now,
} = {}) {
    const normalized = normalizeOutcome(result);
    return sequelize.transaction(async transaction => {
        const currentTime = await databaseNow({ sequelize, transaction, now });
        const plan = deliveryRetryPlan({
            attempts: Number(delivery.attempts || 0),
            maxAttempts: Number(delivery.maxAttempts || 5),
            outcome: normalized.outcome,
            errorCode: normalized.errorCode,
            now: currentTime,
        });
        const [updated] = await models.BotNotificationDelivery.update(clearLease({
            status: plan.status,
            sentAt: plan.sentAt || null,
            nextRunAt: plan.nextRunAt,
            lastHttpStatus: normalized.httpStatus || null,
            lastProviderCode: normalized.providerCode || null,
            lastProviderInfo: sanitizeProviderInfo(normalized.providerInfo || ''),
            lastErrorCode: plan.lastErrorCode,
            updatedAt: currentTime,
        }), {
            where: {
                id: delivery.id,
                status: 'sending',
                leaseToken: delivery.leaseToken,
            },
            transaction,
        });
        if (updated !== 1) throw new DeliveryLeaseLostError();
        return plan;
    });
}

function isDeliveryLeaseActive(row, now) {
    return Boolean(row?.leaseToken && row?.leaseExpiresAt && new Date(row.leaseExpiresAt) > now);
}

function captureDeliveryReconcileCursor(rows) {
    const last = rows[rows.length - 1];
    const value = plain(last);
    if (!value?.updatedAt || value.id == null) return null;
    return { updatedAt: value.updatedAt, id: value.id };
}

function deliveryReconcileCursorWhere() {
    if (!deliveryReconcileCursor) return {};
    return {
        [Op.or]: [
            { updatedAt: { [Op.gt]: deliveryReconcileCursor.updatedAt } },
            { updatedAt: deliveryReconcileCursor.updatedAt, id: { [Op.gt]: deliveryReconcileCursor.id } },
        ],
    };
}

function resetDeliveryReconcileCursor() {
    deliveryReconcileCursor = null;
}

const HAS_ACTIVE_ANALYSIS_CHILD_LITERAL = literal(
    'EXISTS (SELECT 1 FROM "BotNotificationDeliveries" AS child '
    + 'WHERE child."parentDeliveryId" = "BotNotificationDelivery"."id" '
    + 'AND child."messageType" = \'analysis\' '
    + 'AND child."requiresBaseDelivery" = true '
    + 'AND child."status" IN (\'waiting_analysis\', \'queued\', \'sending\', \'retrying_delivery\'))',
);

function deliveryReconcileWhere(currentTime) {
    return {
        [Op.and]: [
            deliveryReconcileCursorWhere(),
            {
                [Op.or]: [
                    { status: 'sending', leaseExpiresAt: { [Op.lte]: currentTime } },
                    {
                        messageType: 'base',
                        status: { [Op.in]: BASE_FAILURE_TERMINAL_STATUSES },
                        [Op.and]: [HAS_ACTIVE_ANALYSIS_CHILD_LITERAL],
                    },
                ],
            },
        ],
    };
}

async function loadDeliveryReconcileCandidates({ models, transaction, currentTime, limit }) {
    return models.BotNotificationDelivery.findAll({
        purpose: 'delivery-reconcile-candidates',
        where: deliveryReconcileWhere(currentTime),
        order: [['updatedAt', 'ASC'], ['id', 'ASC']],
        limit,
        transaction,
        lock: { level: updateLock(transaction), of: models.BotNotificationDelivery },
        skipLocked: true,
    });
}

async function cancelAnalysisChildrenForBase({ models, transaction, baseDelivery, now }) {
    if (!models.BotNotificationDelivery?.findAll || baseDelivery?.messageType !== 'base') return { cancelled: 0, cancelRequested: 0 };
    const children = await models.BotNotificationDelivery.findAll({
        purpose: 'delivery-reconcile-analysis-children',
        where: {
            parentDeliveryId: baseDelivery.id,
            batchId: baseDelivery.batchId,
            robotId: String(baseDelivery.robotId),
            messageType: 'analysis',
            requiresBaseDelivery: true,
            status: { [Op.in]: NON_TERMINAL_DELIVERY_STATUSES },
        },
        order: [['id', 'ASC']],
        transaction,
        lock: { level: updateLock(transaction), of: models.BotNotificationDelivery },
        skipLocked: true,
    });
    let cancelled = 0;
    let cancelRequested = 0;
    for (const child of children) {
        if (child.requiresBaseDelivery === false) continue;
        if (isDeliveryLeaseActive(child, now)) {
            await child.update({ cancelRequestedAt: now, updatedAt: now }, { transaction });
            cancelRequested += 1;
            continue;
        }
        await child.update(clearLease({
            status: 'cancelled',
            cancelRequestedAt: now,
            nextRunAt: null,
            lastErrorCode: 'BOT_NOTIFICATION_PARENT_DELIVERY_NOT_SENT',
            updatedAt: now,
        }), { transaction });
        cancelled += 1;
    }
    return { cancelled, cancelRequested };
}

async function reconcileDeliveries({
    models = defaultModels,
    sequelize = defaultModels.sequelize,
    now,
    limit = MAX_RECONCILE_DELIVERIES,
} = {}) {
    if (!models.BotNotificationDelivery?.findAll || !sequelize?.transaction) {
        return { checked: 0, recoveredUnknown: 0, cancelledAnalysisDeliveries: 0, cancelRequestedAnalysisDeliveries: 0 };
    }
    return sequelize.transaction(async transaction => {
        const currentTime = await databaseNow({ sequelize, transaction, now });
        let rows = await loadDeliveryReconcileCandidates({ models, transaction, currentTime, limit });
        if (rows.length === 0 && deliveryReconcileCursor) {
            deliveryReconcileCursor = null;
            rows = await loadDeliveryReconcileCandidates({ models, transaction, currentTime, limit });
        }
        const nextCursor = captureDeliveryReconcileCursor(rows);
        let recoveredUnknown = 0;
        let cancelledAnalysisDeliveries = 0;
        let cancelRequestedAnalysisDeliveries = 0;

        for (const row of rows) {
            let finalStatus = row.status;
            if (row.status === 'sending' && row.leaseExpiresAt && new Date(row.leaseExpiresAt) <= currentTime) {
                await row.update(clearLease({
                    status: 'unknown',
                    nextRunAt: null,
                    sentAt: null,
                    lastErrorCode: row.lastErrorCode || 'BOT_NOTIFICATION_PROVIDER_UNKNOWN',
                    lastProviderInfo: row.lastProviderInfo || 'delivery lease expired before provider receipt was confirmed',
                    updatedAt: currentTime,
                }), { transaction });
                finalStatus = 'unknown';
                recoveredUnknown += 1;
            }
            if (row.messageType === 'base' && BASE_FAILURE_TERMINAL_STATUSES.includes(finalStatus)) {
                const cancelled = await cancelAnalysisChildrenForBase({
                    models,
                    transaction,
                    baseDelivery: row,
                    now: currentTime,
                });
                cancelledAnalysisDeliveries += cancelled.cancelled;
                cancelRequestedAnalysisDeliveries += cancelled.cancelRequested;
            }
        }
        deliveryReconcileCursor = nextCursor;
        return {
            checked: rows.length,
            recoveredUnknown,
            cancelledAnalysisDeliveries,
            cancelRequestedAnalysisDeliveries,
        };
    });
}

async function processOneDelivery(deps = {}) {
    const {
        peekDelivery = peekNextDelivery,
        claimDelivery = claimNextDelivery,
        acquireGate = acquireNotificationGate,
        sendWebhook = sendTextWebhook,
        finalizeDelivery: finalize = finalizeDelivery,
        now: suppliedNow,
    } = deps;
    const currentNow = suppliedNow || (() => new Date());
    const skipRobotIds = deps.skipRobotIds || new Set();
    const candidate = await peekDelivery({ ...deps, skipRobotIds });
    if (!candidate) return { status: 'idle' };
    const robotId = String(candidate.robotId);
    const gate = await acquireGate({ robotId, send: true, waitMs: 0, lockSequelize: resolveLockSequelize(deps) });
    if (!gate.acquired) return { status: 'sender_busy', deliveryId: candidate.id, robotId };
    let claimed = null;
    try {
        gate.assertHeld?.();
        claimed = await claimDelivery({ ...deps, deliveryId: candidate.id, robotId });
        if (!claimed) return { status: 'claim_missed', deliveryId: candidate.id, robotId };
        if (claimed.discarded) return { status: 'discarded', reason: claimed.reason, deliveryId: claimed.deliveryId, robotId };
        let result = normalizeOutcome(await sendWebhook({
            webhookUrl: claimed.credentials.webhookUrl,
            signingSecret: claimed.credentials.signingSecret,
            text: claimed.delivery.messageText,
            transport: deps.transport,
            timeoutMs: 10000,
            signal: gate.signal,
            now: currentNow(),
        }));
        try {
            assertGateHeldForFinalize(gate);
        } catch (error) {
            result = normalizeAfterGateLoss(result, error);
        }
        const plan = await finalize({ ...deps, delivery: claimed.delivery, result });
        return { status: plan.status, deliveryId: claimed.delivery.id, result, plan };
    } catch (error) {
        if (error instanceof DeliveryLeaseLostError || error?.code === 'BOT_NOTIFICATION_DELIVERY_LEASE_LOST') {
            return { status: 'lease_lost', deliveryId: claimed?.delivery?.id };
        }
        throw error;
    } finally {
        await gate.release?.();
    }
}

async function drainDeliveries(deps = {}) {
    const clock = deps.clock || Date.now;
    const startedAt = clock();
    const maxDeliveries = Math.max(0, Number(deps.maxDeliveries || MAX_DRAIN_DELIVERIES));
    const maxWallClockMs = deps.maxWallClockMs || MAX_DRAIN_WALL_CLOCK_MS;
    const processDelivery = deps.processDelivery || processOneDelivery;
    const localConcurrency = Math.max(1, Math.min(
        Number(deps.localConcurrency || LOCAL_DRAIN_CONCURRENCY),
        Math.max(maxDeliveries, 1),
    ));
    const results = new Array(maxDeliveries);
    const skipRobotIds = new Set();
    let nextIndex = 0;
    let stop = maxDeliveries === 0;

    const reserveIndex = () => {
        if (stop || nextIndex >= maxDeliveries || clock() - startedAt >= maxWallClockMs) return null;
        const index = nextIndex;
        nextIndex += 1;
        return index;
    };
    const runOneSlot = async () => {
        while (true) {
            const index = reserveIndex();
            if (index == null) return;
            const result = await processDelivery({ ...deps, skipRobotIds });
            results[index] = result;
            if (result.status === 'idle') {
                stop = true;
                return;
            }
            if (['sender_busy', 'claim_missed'].includes(result.status) && result.robotId != null) {
                skipRobotIds.add(String(result.robotId));
            }
        }
    };

    const settled = await Promise.allSettled(Array.from({ length: localConcurrency }, () => runOneSlot()));
    const failed = settled.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    return results.filter(Boolean);
}

function createDeliveryWorker({ intervalMs = WORKER_INTERVAL_MS, deps = {} } = {}) {
    let timer = null;
    let running = null;
    let stopRequested = false;
    let currentDeps = deps;
    let currentIntervalMs = intervalMs;
    const mergeRuntimeDeps = (runtimeOptions = {}) => {
        if (!runtimeOptions || Object.keys(runtimeOptions).length === 0) return currentDeps;
        if (runtimeOptions.deps && typeof runtimeOptions.deps === 'object') {
            const { deps: nestedDeps, intervalMs: ignoredIntervalMs, ...directDeps } = runtimeOptions;
            void ignoredIntervalMs;
            return { ...currentDeps, ...nestedDeps, ...directDeps };
        }
        return { ...currentDeps, ...runtimeOptions };
    };
    const tick = async (tickOptions = {}) => {
        const tickDeps = mergeRuntimeDeps(tickOptions);
        if (running) return { status: 'already_running' };
        if (stopRequested) return { status: 'stopped' };
        running = (async () => {
            const reconciler = tickDeps.reconcileDeliveries || reconcileDeliveries;
            const reconciliation = await reconciler(tickDeps);
            const runner = tickDeps.drainDeliveries || drainDeliveries;
            const results = await runner(tickDeps);
            return { status: 'ok', reconciliation, results };
        })();
        try {
            return await running;
        } finally {
            running = null;
        }
    };
    const start = (options = {}) => {
        if (timer) return;
        if (options.deps && typeof options.deps === 'object') currentDeps = { ...currentDeps, ...options.deps };
        currentIntervalMs = options.intervalMs || currentIntervalMs;
        stopRequested = false;
        timer = setInterval(() => {
            tick().catch(error => {
                console.error('[BotNotificationDeliveryWorker] tick failed:', error?.code || error?.message || error);
            });
        }, currentIntervalMs);
        timer.unref?.();
        console.log('[BotNotificationDeliveryWorker] started');
    };
    const stop = async () => {
        stopRequested = true;
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
        if (running) await running;
        console.log('[BotNotificationDeliveryWorker] stopped');
    };
    return { start, stop, tick };
}

const defaultWorker = createDeliveryWorker();

module.exports = {
    DeliveryLeaseLostError,
    claimNextDelivery,
    createDeliveryWorker,
    drainDeliveries,
    finalizeDelivery,
    peekNextDelivery,
    processOneDelivery,
    reconcileDeliveries,
    start: defaultWorker.start,
    stop: defaultWorker.stop,
    tick: defaultWorker.tick,
    _internal: {
        addMs,
        buildDueWhere,
        cancelAnalysisChildrenForBase,
        deliveryReconcileWhere,
        deliveryRetryPlan,
        deliveryIncludes,
        dependencyReady,
        fairDeliveryOrder,
        isAccountOperational,
        isDeliveryLeaseActive,
        isRobotCurrentForDelivery,
        LOCAL_DRAIN_CONCURRENCY,
        normalizeOutcome,
        resetDeliveryReconcileCursor,
        resolveLockSequelize,
    },
};
