const crypto = require('crypto');
const { Op, Transaction, col, fn } = require('sequelize');
const defaultModels = require('../../models');
const { tryAcquireAdvisoryLock } = require('../dbLocks');
const {
    ANALYSIS_JOB_STATUS,
    ANALYSIS_WORKER_LOCK_NAME,
    CONFIG_ID,
} = require('./constants');
const { buildAnalysisInput } = require('./analysisInput');
const { enrichAnalysisResult } = require('./senderStatistics');
const {
    isBusyError,
    isRetryableProviderRuntimeError,
    isSchemaError,
    recordBotAnalysisUsage,
    runNextAnalysisUnit,
} = require('./analysisService');
const { clearLease, databaseNow, plain, safeErrorCode: storeSafeErrorCode } = require('./store');
const demandService = require('./analysisDemandService');
const deliveryRenderer = require('./deliveryRenderer');

const LEASE_MS = 120000;
const HEARTBEAT_MS = 20000;
const WORKER_INTERVAL_MS = 5000;
const MAX_DRAIN_JOBS = 20;
const MAX_DRAIN_WALL_CLOCK_MS = 8 * 60 * 1000;
const DEFER_MS = 30000;
const MAX_RECONCILE_JOBS = 100;
const CLAIM_SCAN_PAGE_SIZE = 100;
const MAX_CLAIM_SCAN_PAGES = 5;
const ANALYSIS_RETRY_DELAYS_MS = [60000, 300000, 900000];
const ANALYSIS_SUCCEEDED_STATUS = 'succeeded';
const ACTIVE_RECONCILE_STATUSES = [
    ANALYSIS_JOB_STATUS.QUEUED,
    ANALYSIS_JOB_STATUS.ANALYZING,
    ANALYSIS_JOB_STATUS.RETRYING_ANALYSIS,
];

let timer = null;
let running = null;
let stopRequested = false;
let reconcileCursor = null;
let analysisDeliveryReconcileCursor = null;

class AnalysisLeaseLostError extends Error {
    constructor() {
        super('BOT_NOTIFICATION_ANALYSIS_LEASE_LOST');
        this.code = 'BOT_NOTIFICATION_ANALYSIS_LEASE_LOST';
    }
}

function codedError(code) {
    const error = new Error(code);
    error.code = code;
    return error;
}

function addMs(value, milliseconds) {
    return new Date(new Date(value).getTime() + milliseconds);
}

function updateLock(transaction) {
    return transaction?.LOCK?.UPDATE || Transaction.LOCK.UPDATE;
}

function parseJson(value, fallback = null) {
    if (value == null) return fallback;
    if (typeof value !== 'string') return value;
    try {
        return JSON.parse(value);
    } catch {
        return fallback;
    }
}

function safeErrorCode(error, fallback = 'BOT_NOTIFICATION_ANALYSIS_FAILED') {
    return storeSafeErrorCode(error, fallback);
}

function resolveLockSequelize(deps = {}) {
    const models = deps.models || defaultModels;
    return deps.lockSequelize
        ?? models.notificationLockSequelize
        ?? defaultModels.notificationLockSequelize;
}

function isLeaseActive(job, now) {
    return Boolean(job?.leaseToken && job?.leaseExpiresAt && new Date(job.leaseExpiresAt) > now);
}

async function getDatabaseNow({ sequelize, transaction, now } = {}) {
    return databaseNow({ sequelize, transaction, now });
}

function analysisRetryPlan({ attempts, maxAttempts, now, permanent = false, errorCode }) {
    if (permanent || attempts >= maxAttempts) {
        return {
            status: ANALYSIS_JOB_STATUS.FAILED,
            nextRunAt: null,
            progressJson: null,
            lastErrorCode: errorCode,
        };
    }
    const delay = ANALYSIS_RETRY_DELAYS_MS[Math.min(Math.max(attempts - 1, 0), ANALYSIS_RETRY_DELAYS_MS.length - 1)];
    return {
        status: ANALYSIS_JOB_STATUS.RETRYING_ANALYSIS,
        nextRunAt: addMs(now, delay),
        lastErrorCode: errorCode,
    };
}

function shouldCancelJob(job, config) {
    if (job?.demandState) return job.demandState.shouldCancelJob;
    return !config?.enabled
        || String(job.activationEpoch) !== String(config.activationEpoch)
        || job.cancelRequestedAt
        || job.batch?.status === 'cancelled';
}

function captureReconcileCursor(jobs) {
    const last = jobs[jobs.length - 1];
    if (!last?.updatedAt || last?.id == null) return null;
    return { updatedAt: last.updatedAt, id: last.id };
}

function resetReconcileCursor() {
    reconcileCursor = null;
    analysisDeliveryReconcileCursor = null;
}

async function reconcileJobs({
    models = defaultModels,
    sequelize = defaultModels.sequelize,
    now,
    limit = MAX_RECONCILE_JOBS,
} = {}) {
    if (!models.BotNotificationAnalysisJob) return { checked: 0, cancelled: 0, recovered: 0 };
    return sequelize.transaction(async transaction => {
        const currentTime = await getDatabaseNow({ sequelize, transaction, now });
        const config = await models.BotNotificationConfig.findByPk(CONFIG_ID, {
            transaction,
            lock: Transaction.LOCK.SHARE,
        });
        const cursorWhere = reconcileCursor ? {
            [Op.or]: [
                { updatedAt: { [Op.gt]: reconcileCursor.updatedAt } },
                { updatedAt: reconcileCursor.updatedAt, id: { [Op.gt]: reconcileCursor.id } },
            ],
        } : {};
        let jobs = await models.BotNotificationAnalysisJob.findAll({
            where: {
                status: { [Op.in]: ACTIVE_RECONCILE_STATUSES },
                ...cursorWhere,
            },
            include: [{
                model: models.BotNotificationBatch,
                as: 'batch',
                attributes: ['status'],
                required: true,
            }],
            order: [['updatedAt', 'ASC'], ['id', 'ASC']],
            limit,
            transaction,
            lock: { level: updateLock(transaction), of: models.BotNotificationAnalysisJob },
            skipLocked: true,
        });
        if (jobs.length === 0 && reconcileCursor) {
            reconcileCursor = null;
            jobs = await models.BotNotificationAnalysisJob.findAll({
                where: { status: { [Op.in]: ACTIVE_RECONCILE_STATUSES } },
                include: [{
                    model: models.BotNotificationBatch,
                    as: 'batch',
                    attributes: ['status'],
                    required: true,
                }],
                order: [['updatedAt', 'ASC'], ['id', 'ASC']],
                limit,
                transaction,
                lock: { level: updateLock(transaction), of: models.BotNotificationAnalysisJob },
                skipLocked: true,
            });
        }
        const nextCursor = captureReconcileCursor(jobs);
        let cancelled = 0;
        let recovered = 0;
        for (const job of jobs) {
            const activeLease = isLeaseActive(job, currentTime);
            if (models.BotNotificationDelivery?.findAll) {
                job.demandState = await demandService.getAnalysisDemandState({ models, transaction, job, globalConfig: config });
            }
            if (shouldCancelJob(job, config)) {
                if (activeLease) {
                    if (!job.cancelRequestedAt) await job.update({ cancelRequestedAt: currentTime }, { transaction });
                    continue;
                }
                await job.update(clearLease({
                    status: ANALYSIS_JOB_STATUS.CANCELLED,
                    nextRunAt: null,
                    progressJson: null,
                    cancelRequestedAt: job.cancelRequestedAt || currentTime,
                    lastErrorCode: job.lastErrorCode || 'BOT_NOTIFICATION_ANALYSIS_CANCELLED',
                    updatedAt: currentTime,
                }), { transaction });
                cancelled += 1;
                continue;
            }
            if (!activeLease && job.status === ANALYSIS_JOB_STATUS.ANALYZING) {
                await job.update(clearLease({
                    status: ANALYSIS_JOB_STATUS.RETRYING_ANALYSIS,
                    nextRunAt: currentTime,
                    updatedAt: currentTime,
                }), { transaction });
                recovered += 1;
            }
        }
        reconcileCursor = nextCursor;
        return { checked: jobs.length, cancelled, recovered };
    });
}

function captureAnalysisDeliveryCursor(rows) {
    const last = rows[rows.length - 1];
    const value = plain(last);
    if (!value?.updatedAt || value.id == null) return null;
    return { updatedAt: value.updatedAt, id: value.id };
}

function analysisDeliveryCursorWhere() {
    if (!analysisDeliveryReconcileCursor) return {};
    return {
        [Op.or]: [
            { updatedAt: { [Op.gt]: analysisDeliveryReconcileCursor.updatedAt } },
            { updatedAt: analysisDeliveryReconcileCursor.updatedAt, id: { [Op.gt]: analysisDeliveryReconcileCursor.id } },
        ],
    };
}

async function loadAnalysisDeliveryCandidates({ models, transaction, limit }) {
    return models.BotNotificationDelivery.findAll({
        purpose: 'analysis-delivery-candidate-scan',
        attributes: ['id', 'batchId', 'robotId', 'messageType', 'status', 'analysisJobId', 'requiresBaseDelivery', 'parentDeliveryId', 'updatedAt'],
        where: {
            messageType: 'analysis',
            status: 'waiting_analysis',
            ...analysisDeliveryCursorWhere(),
        },
        order: [['updatedAt', 'ASC'], ['id', 'ASC']],
        limit,
        transaction,
    });
}

async function loadJobsForAnalysisDeliveryReconcile({ models, transaction, jobIds }) {
    if (!models.BotNotificationAnalysisJob?.findAll || jobIds.length === 0) return new Map();
    const rows = await models.BotNotificationAnalysisJob.findAll({
        where: { id: { [Op.in]: jobIds } },
        include: models.BotNotificationBatch ? [{ model: models.BotNotificationBatch, as: 'batch', required: true }] : undefined,
        order: [['id', 'ASC']],
        transaction,
        lock: { level: transaction?.LOCK?.SHARE || Transaction.LOCK.SHARE, of: models.BotNotificationAnalysisJob },
    });
    return new Map(rows.map(row => [String(plain(row)?.id), row]));
}

async function lockDeliveriesForAnalysisDeliveryReconcile({ models, transaction, deliveryIds }) {
    if (!models.BotNotificationDelivery?.findAll || deliveryIds.length === 0) return new Map();
    const rows = await models.BotNotificationDelivery.findAll({
        purpose: 'analysis-delivery-lock',
        where: { id: { [Op.in]: deliveryIds } },
        order: [['id', 'ASC']],
        transaction,
        lock: { level: updateLock(transaction), of: models.BotNotificationDelivery },
        skipLocked: true,
    });
    return new Map(rows.map(row => [String(plain(row)?.id), row]));
}

async function loadParentDeliveryForReconcile({ models, transaction, parentId, lockedDeliveries }) {
    if (parentId == null) return null;
    const locked = lockedDeliveries.get(String(parentId));
    if (locked) return locked;
    if (models.BotNotificationDelivery?.findByPk) {
        return models.BotNotificationDelivery.findByPk(parentId, { transaction });
    }
    return null;
}

async function cancelAnalysisDeliveryForBase({ delivery, transaction, now }) {
    if (isLeaseActive(delivery, now)) {
        await delivery.update({ cancelRequestedAt: now, updatedAt: now }, { transaction });
        return 'cancel_requested';
    }
    await delivery.update(clearLease({
        status: 'cancelled',
        cancelRequestedAt: now,
        nextRunAt: null,
        lastErrorCode: 'BOT_NOTIFICATION_PARENT_DELIVERY_NOT_SENT',
        updatedAt: now,
    }), { transaction });
    return 'cancelled';
}

async function cancelAnalysisDeliveryForJob({ delivery, transaction, now }) {
    if (isLeaseActive(delivery, now)) {
        await delivery.update({ cancelRequestedAt: now, updatedAt: now }, { transaction });
        return 'cancel_requested';
    }
    await delivery.update(clearLease({
        status: 'cancelled',
        cancelRequestedAt: now,
        nextRunAt: null,
        lastErrorCode: 'BOT_NOTIFICATION_ANALYSIS_NOT_AVAILABLE',
        updatedAt: now,
    }), { transaction });
    return 'cancelled';
}

async function reconcileAnalysisDeliveries({
    models = defaultModels,
    sequelize = defaultModels.sequelize,
    now,
    limit = MAX_RECONCILE_JOBS,
} = {}) {
    if (!models.BotNotificationDelivery?.findAll || !sequelize?.transaction) {
        return { checked: 0, rendered: 0, failed: 0, cancelled: 0, cancelRequested: 0, skipped: 0 };
    }
    return sequelize.transaction(async transaction => {
        const currentTime = await getDatabaseNow({ sequelize, transaction, now });
        const config = await models.BotNotificationConfig.findByPk(CONFIG_ID, {
            transaction,
            lock: transaction?.LOCK?.SHARE || Transaction.LOCK.SHARE,
        });
        let candidates = await loadAnalysisDeliveryCandidates({ models, transaction, limit });
        if (candidates.length === 0 && analysisDeliveryReconcileCursor) {
            analysisDeliveryReconcileCursor = null;
            candidates = await loadAnalysisDeliveryCandidates({ models, transaction, limit });
        }
        const nextCursor = captureAnalysisDeliveryCursor(candidates);
        const candidateValues = candidates.map(row => plain(row)).filter(Boolean);
        const jobIds = [...new Set(candidateValues.map(row => row.analysisJobId).filter(id => id != null).map(String))].sort((a, b) => Number(a) - Number(b));
        const involvedDeliveryIds = [...new Set(candidateValues.flatMap(row => [row.id, row.parentDeliveryId]).filter(id => id != null).map(String))]
            .sort((a, b) => Number(a) - Number(b));
        const jobs = await loadJobsForAnalysisDeliveryReconcile({ models, transaction, jobIds });
        const lockedDeliveries = await lockDeliveriesForAnalysisDeliveryReconcile({ models, transaction, deliveryIds: involvedDeliveryIds });
        const demands = await demandService.hydrateAnalysisDemand({
            models,
            transaction,
            ids: candidateValues.map(row => row.id).filter(id => lockedDeliveries.has(String(id))),
        });
        const demandById = new Map(demands.map(demand => [String(demand.id), demand]));

        let rendered = 0;
        let failed = 0;
        let cancelled = 0;
        let cancelRequested = 0;
        let skipped = 0;

        for (const candidate of candidates) {
            const value = plain(candidate);
            const delivery = lockedDeliveries.get(String(value.id));
            if (!delivery) {
                skipped += 1;
                continue;
            }
            if (delivery.status !== 'waiting_analysis') {
                skipped += 1;
                continue;
            }
            const parent = await loadParentDeliveryForReconcile({
                models,
                transaction,
                parentId: delivery.parentDeliveryId,
                lockedDeliveries,
            });
            const job = jobs.get(String(delivery.analysisJobId));
            if (!job) {
                skipped += 1;
                continue;
            }
            delivery.parentDelivery = parent;
            const parentStatus = String(parent?.status || '');
            if (delivery.requiresBaseDelivery !== false && (!parent || ['failed', 'cancelled', 'unknown'].includes(parentStatus))) {
                const status = await cancelAnalysisDeliveryForBase({ delivery, transaction, now: currentTime });
                if (status === 'cancel_requested') cancelRequested += 1;
                else cancelled += 1;
                continue;
            }
            const demand = demandById.get(String(delivery.id));
            if (job.status === ANALYSIS_SUCCEEDED_STATUS && demand
                && config?.enabled
                && demandService.isRunnableDemandDelivery(demand, { globalConfig: config })
                && demandService.isBaseDeliveryReady(delivery)) {
                delivery.robot = demand.robot;
                delivery.batch = demand.batch;
                const renderResult = await deliveryRenderer.renderAnalysisDeliveries({
                    models,
                    sequelize,
                    transaction,
                    globalConfig: config,
                    job: {
                        ...(plain(job) || {}),
                        resultJson: parseJson(job.resultJson, job.resultJson),
                        batch: job.batch || plain(job)?.batch,
                    },
                    deliveries: [delivery],
                    now: currentTime,
                });
                rendered += Number(renderResult.rendered || 0);
                failed += Number(renderResult.failed || 0);
                skipped += Number(renderResult.skipped || 0);
                continue;
            }
            if ([ANALYSIS_JOB_STATUS.FAILED, ANALYSIS_JOB_STATUS.CANCELLED].includes(job.status)) {
                const status = await cancelAnalysisDeliveryForJob({ delivery, transaction, now: currentTime });
                if (status === 'cancel_requested') cancelRequested += 1;
                else cancelled += 1;
                continue;
            }
            skipped += 1;
        }

        analysisDeliveryReconcileCursor = nextCursor;
        return { checked: candidates.length, rendered, failed, cancelled, cancelRequested, skipped };
    });
}

async function claimNextAnalysisJob({
    models = defaultModels,
    sequelize = defaultModels.sequelize,
    now,
    workerId = `bot-analysis-${process.pid}`,
} = {}) {
    return sequelize.transaction(async transaction => {
        const claimTime = await getDatabaseNow({ sequelize, transaction, now });
        const config = await models.BotNotificationConfig.findByPk(CONFIG_ID, {
            transaction,
            lock: Transaction.LOCK.SHARE,
        });
        const hasDeliveryModel = Boolean(models.BotNotificationDelivery?.findAll);
        if (!config?.enabled || !hasDeliveryModel || !models.BotNotificationAnalysisJob?.findAll) return null;

        for (let page = 0; page < MAX_CLAIM_SCAN_PAGES; page += 1) {
            const jobs = await models.BotNotificationAnalysisJob.findAll({
                where: {
                    status: { [Op.in]: [ANALYSIS_JOB_STATUS.QUEUED, ANALYSIS_JOB_STATUS.RETRYING_ANALYSIS] },
                    cancelRequestedAt: null,
                    [Op.or]: [{ nextRunAt: null }, { nextRunAt: { [Op.lte]: claimTime } }],
                },
                include: [{
                    model: models.BotNotificationBatch,
                    as: 'batch',
                    required: true,
                }],
                order: [
                    [fn('COALESCE', col('BotNotificationAnalysisJob.nextRunAt'), new Date(0)), 'ASC'],
                    ['nextRunAt', 'ASC'],
                    ['createdAt', 'ASC'],
                    ['id', 'ASC'],
                ],
                limit: CLAIM_SCAN_PAGE_SIZE,
                transaction,
                lock: { level: updateLock(transaction), of: models.BotNotificationAnalysisJob },
                skipLocked: true,
            });
            if (jobs.length === 0) return null;

            for (const job of jobs) {
                const demandState = await demandService.getAnalysisDemandState({ models, transaction, job, globalConfig: config });
                if (!demandState.hasRunnableDemand) {
                    if (demandState.shouldCancelJob) {
                        await job.update(clearLease({
                            status: ANALYSIS_JOB_STATUS.CANCELLED,
                            nextRunAt: null,
                            progressJson: null,
                            cancelRequestedAt: claimTime,
                            lastErrorCode: 'BOT_NOTIFICATION_ANALYSIS_NO_DEMAND',
                            updatedAt: claimTime,
                        }), { transaction });
                        continue;
                    }
                    await job.update({
                        nextRunAt: addMs(claimTime, DEFER_MS),
                        lastErrorCode: 'BOT_NOTIFICATION_ANALYSIS_WAITING_FOR_BASE',
                        updatedAt: claimTime,
                    }, { transaction });
                    continue;
                }
                const leaseToken = crypto.randomUUID();
                await job.update({
                    status: ANALYSIS_JOB_STATUS.ANALYZING,
                    leaseToken,
                    lockedAt: claimTime,
                    leaseExpiresAt: addMs(claimTime, LEASE_MS),
                    lockedBy: workerId,
                    requestStartedAt: claimTime,
                    updatedAt: claimTime,
                }, { transaction });
                return {
                    ...plain(job),
                    status: ANALYSIS_JOB_STATUS.ANALYZING,
                    leaseToken,
                    lockedAt: claimTime,
                    leaseExpiresAt: addMs(claimTime, LEASE_MS),
                    batch: plain(job.batch),
                };
            }
        }
        return null;
    });
}

async function fencedUpdate({ models, transaction, job, expectedStatus, values }) {
    const [updated] = await models.BotNotificationAnalysisJob.update(values, {
        where: { id: job.id, status: expectedStatus, leaseToken: job.leaseToken },
        transaction,
    });
    if (updated !== 1) throw new AnalysisLeaseLostError();
    return updated;
}

async function fencedRefresh({ models, transaction, job, expectedStatus }) {
    const current = await models.BotNotificationAnalysisJob.findOne({
        where: { id: job.id, status: expectedStatus, leaseToken: job.leaseToken },
        transaction,
        lock: updateLock(transaction),
    });
    if (!current) throw new AnalysisLeaseLostError();
    if (current.cancelRequestedAt) throw codedError('BOT_NOTIFICATION_ANALYSIS_CANCELLED');
    return current;
}

async function heartbeatLease({
    models = defaultModels,
    sequelize = defaultModels.sequelize,
    job,
    expectedStatus,
    now,
}) {
    return sequelize.transaction(async transaction => {
        const heartbeatTime = await getDatabaseNow({ sequelize, transaction, now });
        const [updated] = await models.BotNotificationAnalysisJob.update({
            leaseExpiresAt: addMs(heartbeatTime, LEASE_MS),
            updatedAt: heartbeatTime,
        }, {
            where: {
                id: job.id,
                status: expectedStatus,
                leaseToken: job.leaseToken,
                cancelRequestedAt: null,
            },
            transaction,
        });
        if (updated === 1) return { ok: true, cancelled: false };
        const current = await models.BotNotificationAnalysisJob.findOne({
            attributes: ['cancelRequestedAt'],
            where: {
                id: job.id,
                status: expectedStatus,
                leaseToken: job.leaseToken,
            },
            transaction,
        });
        return { ok: false, cancelled: Boolean(current?.cancelRequestedAt) };
    });
}

async function withHeartbeat({ job, expectedStatus, models, sequelize, now, heartbeatMs = HEARTBEAT_MS }, work) {
    const controller = new AbortController();
    let heartbeatError = null;
    let heartbeatRunning = false;
    let heartbeatPromise = Promise.resolve();
    const timerHandle = setInterval(() => {
        if (heartbeatRunning || heartbeatError) return;
        heartbeatRunning = true;
        heartbeatPromise = heartbeatLease({ models, sequelize, job, expectedStatus, now })
            .then(result => {
                if (!result.ok) {
                    heartbeatError = result.cancelled
                        ? codedError('BOT_NOTIFICATION_ANALYSIS_CANCELLED')
                        : new AnalysisLeaseLostError();
                    controller.abort();
                }
            })
            .catch(() => {
                heartbeatError = new AnalysisLeaseLostError();
                controller.abort();
            })
            .finally(() => { heartbeatRunning = false; });
    }, heartbeatMs);
    timerHandle.unref?.();
    try {
        const result = await work(controller.signal);
        await heartbeatPromise;
        if (heartbeatError) throw heartbeatError;
        return result;
    } catch (error) {
        await heartbeatPromise;
        if (heartbeatError) throw heartbeatError;
        throw error;
    } finally {
        clearInterval(timerHandle);
    }
}

function attachThreadHistory(input) {
    const threads = new Map((input.threads || []).map(thread => [thread.threadId, thread]));
    return (input.emails || []).map(email => {
        const thread = threads.get(email.threadId);
        return {
            ...email,
            historyContext: thread?.historyContext ? JSON.stringify(thread.historyContext) : '',
        };
    });
}

function checkpointValues(unitResult, currentTime) {
    const progress = unitResult.progress || {};
    if (unitResult.status === 'complete') {
        return clearLease({
            status: ANALYSIS_SUCCEEDED_STATUS,
            nextWorkIndex: 0,
            progressJson: null,
            resultJson: unitResult.result,
            analyzedEmailCount: Number(unitResult.result?.analyzedEmailCount || 0),
            lowConfidenceCount: Number(unitResult.result?.lowConfidenceCount || 0),
            analysisAttempts: 0,
            nextRunAt: currentTime,
            analyzedAt: currentTime,
            lastErrorCode: null,
            progressUpdatedAt: currentTime,
            updatedAt: currentTime,
        });
    }
    return clearLease({
        status: ANALYSIS_JOB_STATUS.RETRYING_ANALYSIS,
        progressPhase: progress.phase || unitResult.phase || 'map',
        nextWorkIndex: progress.phase === 'reduce' ? progress.nextReduceIndex : progress.nextMapIndex,
        progressJson: progress,
        analysisAttempts: 0,
        nextRunAt: currentTime,
        lastErrorCode: null,
        progressUpdatedAt: currentTime,
        updatedAt: currentTime,
    });
}

async function persistAnalysisCheckpoint({ models, transaction, job, values, usageEntries }) {
    if (Array.isArray(usageEntries) && usageEntries.length > 0) {
        const usageEntry = usageEntries[usageEntries.length - 1] || null;
        return recordBotAnalysisUsage({
            models,
            transaction,
            job: { id: job.id, usageJson: job.usageJson },
            jobId: job.id,
            expectedStatus: ANALYSIS_JOB_STATUS.ANALYZING,
            leaseToken: job.leaseToken,
            usageEntries,
            checkpoint: {
                ...values,
                providerUsed: usageEntry.providerId,
                modelUsed: usageEntry.model,
            },
        });
    }
    return fencedUpdate({ models, transaction, job, expectedStatus: ANALYSIS_JOB_STATUS.ANALYZING, values });
}

async function persistUnitResult({ models, sequelize, job, unitResult, now }) {
    return sequelize.transaction(async transaction => {
        const currentTime = await getDatabaseNow({ sequelize, transaction, now });
        await fencedRefresh({ models, transaction, job, expectedStatus: ANALYSIS_JOB_STATUS.ANALYZING });
        const values = checkpointValues(unitResult, currentTime);
        await persistAnalysisCheckpoint({ models, transaction, job, values, usageEntries: unitResult.usage });
        return values.status;
    });
}

async function deferAnalysisJob({ models, sequelize, job, now, error }) {
    return sequelize.transaction(async transaction => {
        const currentTime = await getDatabaseNow({ sequelize, transaction, now });
        await persistAnalysisCheckpoint({
            models,
            transaction,
            job,
            usageEntries: error?.usageEntries,
            values: clearLease({
                status: ANALYSIS_JOB_STATUS.RETRYING_ANALYSIS,
                nextRunAt: addMs(currentTime, DEFER_MS),
                lastErrorCode: error?.disabled ? 'BOT_NOTIFICATION_ANALYSIS_DISABLED_BY_FLAG' : 'AI_PROVIDER_BUSY',
                updatedAt: currentTime,
            }),
        });
        return { status: 'deferred' };
    });
}

async function failOrRetryAnalysis({ models, sequelize, job, now, error }) {
    return sequelize.transaction(async transaction => {
        const currentTime = await getDatabaseNow({ sequelize, transaction, now });
        const attempts = Number(job.analysisAttempts || 0) + 1;
        const permanent = !isSchemaError(error) && !isRetryableProviderRuntimeError(error);
        const plan = analysisRetryPlan({
            attempts,
            maxAttempts: Number(job.maxAnalysisAttempts || 3),
            now: currentTime,
            permanent,
            errorCode: safeErrorCode(error),
        });
        const values = clearLease({
            ...plan,
            analysisAttempts: attempts,
            lastProviderInfo: safeErrorCode(error),
            updatedAt: currentTime,
        });
        await persistAnalysisCheckpoint({ models, transaction, job, values, usageEntries: error?.usageEntries });
        return { status: plan.status, attempts };
    });
}

async function processOneAnalysisJob(deps = {}) {
    const {
        models = defaultModels,
        sequelize = defaultModels.sequelize,
        now,
        claimJob = claimNextAnalysisJob,
        buildInput = buildAnalysisInput,
        runUnit = runNextAnalysisUnit,
        getAiConfig = () => require('../aiConfigStore').getAiConfig(),
    } = deps;
    const job = await claimJob({ ...deps, models, sequelize, now });
    if (!job) return { status: 'idle' };

    try {
        const input = await buildInput({
            job,
            batch: job.batch,
            models,
            accountId: job.batch?.accountId,
            windowStartedAt: job.batch?.windowStartedAt,
        });
        if (input.emails?.length !== Number(job.sourceEmailCount)) {
            throw codedError('BOT_NOTIFICATION_ANALYSIS_SOURCE_COUNT_MISMATCH');
        }
        const hashStatus = await sequelize.transaction(async transaction => {
            const currentTime = await getDatabaseNow({ sequelize, transaction, now });
            const current = await fencedRefresh({
                models,
                transaction,
                job,
                expectedStatus: ANALYSIS_JOB_STATUS.ANALYZING,
            });
            if (current.inputHash && current.inputHash !== input.inputHash) {
                await fencedUpdate({
                    models,
                    transaction,
                    job,
                    expectedStatus: ANALYSIS_JOB_STATUS.ANALYZING,
                    values: clearLease({
                        status: ANALYSIS_JOB_STATUS.FAILED,
                        progressJson: null,
                        nextRunAt: null,
                        lastErrorCode: 'ANALYSIS_INPUT_CHANGED',
                        updatedAt: currentTime,
                    }),
                });
                return 'changed';
            }
            if (!current.inputHash) {
                await fencedUpdate({
                    models,
                    transaction,
                    job,
                    expectedStatus: ANALYSIS_JOB_STATUS.ANALYZING,
                    values: { inputHash: input.inputHash, updatedAt: currentTime },
                });
                job.inputHash = input.inputHash;
            }
            job.progressJson = current.progressJson;
            job.usageJson = current.usageJson;
            return 'ready';
        });
        if (hashStatus === 'changed') return { status: 'failed', errorCode: 'ANALYSIS_INPUT_CHANGED' };

        const aiConfig = await getAiConfig();
        const unitResult = await withHeartbeat({
            job,
            expectedStatus: ANALYSIS_JOB_STATUS.ANALYZING,
            models,
            sequelize,
            now,
            heartbeatMs: deps.heartbeatMs,
        }, signal => runUnit({
            inputs: attachThreadHistory(input),
            progress: parseJson(job.progressJson, {}),
            jobSnapshot: job,
            aiConfig,
            adapter: deps.adapter,
            scheduler: deps.scheduler,
            maxAttempts: 1,
            signal,
            businessLine: job.batch?.businessLine,
            windowStart: job.batch?.windowStartedAt,
            windowEnd: job.batch?.windowClosedAt,
        }));
        if (unitResult.status === 'complete') {
            unitResult.result = enrichAnalysisResult(unitResult.result, job.batch?.senderStatsJson, input.senderMembership);
        }
        const persistedStatus = await persistUnitResult({ models, sequelize, job, unitResult, now });
        let renderedDeliveries = null;
        if (persistedStatus === ANALYSIS_SUCCEEDED_STATUS && models.BotNotificationDelivery?.findAll) {
            renderedDeliveries = await (deps.renderAnalysisDeliveries || deliveryRenderer.renderAnalysisDeliveries)({
                models,
                sequelize,
                job: {
                    ...job,
                    status: ANALYSIS_SUCCEEDED_STATUS,
                    resultJson: unitResult.result,
                    batch: job.batch,
                },
                now,
            });
        }
        return { status: persistedStatus, unit: unitResult.unit || null, renderedDeliveries };
    } catch (error) {
        if (error instanceof AnalysisLeaseLostError || error?.code === 'BOT_NOTIFICATION_ANALYSIS_LEASE_LOST') {
            return { status: 'lease_lost' };
        }
        if (error?.code === 'BOT_NOTIFICATION_ANALYSIS_CANCELLED') {
            try {
                await sequelize.transaction(async transaction => {
                    const currentTime = await getDatabaseNow({ sequelize, transaction, now });
                    return fencedUpdate({
                        models,
                        transaction,
                        job,
                        expectedStatus: ANALYSIS_JOB_STATUS.ANALYZING,
                        values: clearLease({
                            status: ANALYSIS_JOB_STATUS.CANCELLED,
                            progressJson: null,
                            nextRunAt: null,
                            lastErrorCode: error.code,
                            updatedAt: currentTime,
                        }),
                    });
                });
                return { status: 'cancelled' };
            } catch (leaseError) {
                if (leaseError instanceof AnalysisLeaseLostError) return { status: 'lease_lost' };
                throw leaseError;
            }
        }
        try {
            if (isBusyError(error)) return await deferAnalysisJob({ models, sequelize, job, now, error });
            return await failOrRetryAnalysis({ models, sequelize, job, now, error });
        } catch (leaseError) {
            if (leaseError instanceof AnalysisLeaseLostError) return { status: 'lease_lost' };
            throw leaseError;
        }
    }
}

async function drainJobs(deps = {}) {
    const clock = deps.clock || Date.now;
    const startedAt = clock();
    const maxJobs = deps.maxJobs || MAX_DRAIN_JOBS;
    const maxWallClockMs = deps.maxWallClockMs || MAX_DRAIN_WALL_CLOCK_MS;
    const processAnalysis = deps.processAnalysis || processOneAnalysisJob;
    const results = [];
    for (let index = 0; index < maxJobs && clock() - startedAt < maxWallClockMs; index += 1) {
        const analysis = await processAnalysis(deps);
        results.push({ kind: 'analysis', ...analysis });
        if (analysis.status === 'idle') break;
    }
    return results;
}

async function tick(deps = {}) {
    if (running || stopRequested) return { status: running ? 'already_running' : 'stopped' };
    running = (async () => {
        const lockHelper = deps.lockHelper || tryAcquireAdvisoryLock;
        let workerLock;
        try {
            workerLock = await lockHelper(resolveLockSequelize(deps), ANALYSIS_WORKER_LOCK_NAME);
            if (!workerLock.acquired) return { status: 'worker_busy' };
            const reconcileJobsRunner = deps.reconcileJobs || reconcileJobs;
            const reconcileAnalysisDeliveriesRunner = deps.reconcileAnalysisDeliveries || reconcileAnalysisDeliveries;
            const drainJobsRunner = deps.drainJobs || drainJobs;
            const reconciliation = await reconcileJobsRunner(deps);
            const analysisDeliveryReconciliation = await reconcileAnalysisDeliveriesRunner(deps);
            const results = await drainJobsRunner(deps);
            return { status: 'ok', reconciliation, analysisDeliveryReconciliation, results };
        } finally {
            await workerLock?.release?.();
        }
    })();
    try {
        return await running;
    } finally {
        running = null;
    }
}

let startedDeps = {};

function start({ intervalMs = WORKER_INTERVAL_MS, deps = {} } = {}) {
    if (timer) return;
    startedDeps = { ...startedDeps, ...deps };
    stopRequested = false;
    timer = setInterval(() => {
        tick(startedDeps).catch(error => {
            console.error('[BotNotificationAnalysisWorker] tick failed:', safeErrorCode(error));
        });
    }, intervalMs);
    timer.unref?.();
    console.log('[BotNotificationAnalysisWorker] started');
}

async function stop() {
    stopRequested = true;
    if (timer) {
        clearInterval(timer);
        timer = null;
    }
    if (running) await running;
    stopRequested = false;
    console.log('[BotNotificationAnalysisWorker] stopped');
}

module.exports = {
    claimNextAnalysisJob,
    drainJobs,
    processOneAnalysisJob,
    reconcileAnalysisDeliveries,
    reconcileJobs,
    start,
    stop,
    tick,
    _internal: {
        AnalysisLeaseLostError,
        addMs,
        analysisRetryPlan,
        attachThreadHistory,
        checkpointValues,
        fencedRefresh,
        fencedUpdate,
        getDatabaseNow,
        heartbeatLease,
        isLeaseActive,
        resetReconcileCursor,
        resolveLockSequelize,
        safeErrorCode,
        shouldCancelJob,
        withHeartbeat,
    },
};
