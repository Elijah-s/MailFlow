const { Op, Transaction } = require('sequelize');

const defaultModels = require('../../models');
const { classifyAnalysisDemand, loadAnalysisDemand } = require('./analysisDemandService');
const { clearLease } = require('./store');

const NON_TERMINAL_DELIVERY_STATUSES = Object.freeze([
    'waiting_analysis',
    'queued',
    'sending',
    'retrying_delivery',
]);

const NON_TERMINAL_JOB_STATUSES = Object.freeze([
    'queued',
    'analyzing',
    'retrying_analysis',
]);

function isLeaseActive(row, now) {
    return Boolean(row?.leaseToken && row?.leaseExpiresAt && new Date(row.leaseExpiresAt) > now);
}

function updateLock(transaction) {
    return transaction?.LOCK?.UPDATE || Transaction.LOCK.UPDATE;
}

function buildDeliveryWhere({ robotId, analysisOnly }) {
    const where = {
        status: { [Op.in]: NON_TERMINAL_DELIVERY_STATUSES },
    };
    if (robotId != null) where.robotId = String(robotId);
    if (analysisOnly) where.messageType = 'analysis';
    return where;
}

async function lockCandidateJobs({ models, transaction }) {
    if (!models.BotNotificationAnalysisJob?.findAll) return [];
    return models.BotNotificationAnalysisJob.findAll({
        where: { status: { [Op.in]: NON_TERMINAL_JOB_STATUSES } },
        order: [['id', 'ASC']],
        transaction,
        lock: updateLock(transaction),
    });
}

async function lockCandidateDeliveries({ models, transaction, robotId, analysisOnly }) {
    if (!models.BotNotificationDelivery?.findAll) return [];
    return models.BotNotificationDelivery.findAll({
        where: buildDeliveryWhere({ robotId, analysisOnly }),
        order: [['id', 'ASC']],
        transaction,
        lock: updateLock(transaction),
    });
}

async function cancelDelivery({ delivery, transaction, now, reason }) {
    if (isLeaseActive(delivery, now)) {
        await delivery.update({
            cancelRequestedAt: now,
            updatedAt: now,
        }, { transaction });
        return;
    }
    await delivery.update(clearLease({
        status: 'cancelled',
        cancelRequestedAt: now,
        nextRunAt: null,
        lastErrorCode: reason || 'BOT_NOTIFICATION_DELIVERY_CANCELLED',
        updatedAt: now,
    }), { transaction });
}

async function cancelJobIfNoDemand({ models, transaction, job, now, reason }) {
    const deliveries = await loadAnalysisDemand({ models, transaction, job });
    const demand = classifyAnalysisDemand({ deliveries });
    if (!demand.shouldCancelJob) return false;
    if (isLeaseActive(job, now)) {
        await job.update({
            cancelRequestedAt: now,
            updatedAt: now,
        }, { transaction });
        return false;
    }
    await job.update(clearLease({
        status: 'cancelled',
        cancelRequestedAt: now,
        progressJson: null,
        nextRunAt: null,
        lastErrorCode: reason || 'BOT_NOTIFICATION_ANALYSIS_CANCELLED',
        updatedAt: now,
    }), { transaction });
    return true;
}

async function cancelDeliveries({
    models = defaultModels,
    transaction,
    robotId,
    analysisOnly = false,
    reason = 'BOT_NOTIFICATION_DELIVERY_CANCELLED',
    now = new Date(),
} = {}) {
    const currentTime = now instanceof Date ? now : new Date(now);
    const jobs = await lockCandidateJobs({ models, transaction });
    const deliveries = await lockCandidateDeliveries({ models, transaction, robotId, analysisOnly });
    let cancelledDeliveryCount = 0;
    for (const delivery of deliveries) {
        await cancelDelivery({ delivery, transaction, now: currentTime, reason });
        cancelledDeliveryCount += 1;
    }
    let cancelledJobCount = 0;
    for (const job of jobs) {
        if (await cancelJobIfNoDemand({ models, transaction, job, now: currentTime, reason })) {
            cancelledJobCount += 1;
        }
    }
    return { cancelledDeliveryCount, cancelledJobCount };
}

module.exports = {
    cancelDeliveries,
    _internal: {
        buildDeliveryWhere,
        cancelDelivery,
        cancelJobIfNoDemand,
        isLeaseActive,
        lockCandidateDeliveries,
        lockCandidateJobs,
    },
};
