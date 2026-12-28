const { Op, Transaction } = require('sequelize');

const defaultModels = require('../../models');
const { plain } = require('./store');

const ANALYSIS_DEMAND_STATUSES = new Set([
    'waiting_analysis',
    'queued',
    'sending',
    'retrying_delivery',
    'sent',
]);

const BASE_DEMAND_STATUSES = new Set([
    'queued',
    'sending',
    'retrying_delivery',
    'sent',
]);

const TERMINAL_DELIVERY_STATUSES = new Set(['sent', 'failed', 'cancelled', 'unknown']);

function sameVersion(left, right) {
    return left != null && right != null && String(left) === String(right);
}

function isRobotValidForDemand(delivery) {
    const value = plain(delivery) || {};
    const robot = plain(value.robot || value.BotNotificationRobot || delivery?.robot || delivery?.BotNotificationRobot || null);
    if (!robot) return false;
    if (robot.deletedAt || robot.enabled === false || robot.aiEnabled === false) return false;
    if (!sameVersion(value.robotEpoch, robot.activationEpoch)) return false;
    if (!sameVersion(value.analysisEpoch, robot.analysisEpoch)) return false;
    if (!sameVersion(value.credentialVersion, robot.credentialVersion)) return false;
    return true;
}

function isGlobalValidForDemand(delivery, globalConfig) {
    if (!globalConfig) return true;
    if (globalConfig.enabled === false) return false;
    const value = plain(delivery) || {};
    return sameVersion(value.globalEpoch, globalConfig.activationEpoch);
}

function isAccountOperationalForDemand(delivery) {
    const value = plain(delivery) || {};
    const account = plain(value.batch?.account || value.account || value.BotNotificationBatch?.account || null);
    if (!account) return true;
    return !account.removedAt && account.isActive !== false;
}

function parentStatus(delivery) {
    const value = plain(delivery) || {};
    return value.parentDelivery?.status || value.parent?.status || delivery?.parentDelivery?.status || delivery?.parent?.status || null;
}

function isIndependentAnalysis(delivery) {
    const value = plain(delivery) || {};
    return value.requiresBaseDelivery === false
        && value.parentDeliveryId == null
        && value.parentMessageType == null
        && parentStatus(delivery) == null;
}

function isBaseDeliveryReady(delivery) {
    if (delivery.requiresBaseDelivery === false) return isIndependentAnalysis(delivery);
    return parentStatus(delivery) === 'sent';
}

function isDemandDelivery(delivery, { globalConfig } = {}) {
    if (!delivery || delivery.messageType && delivery.messageType !== 'analysis') return false;
    if (!ANALYSIS_DEMAND_STATUSES.has(String(delivery.status))) return false;
    if (delivery.cancelRequestedAt) return false;
    if (!isGlobalValidForDemand(delivery, globalConfig)) return false;
    if (!isRobotValidForDemand(delivery)) return false;
    if (!isAccountOperationalForDemand(delivery)) return false;
    if (delivery.requiresBaseDelivery === false) return isIndependentAnalysis(delivery);
    return BASE_DEMAND_STATUSES.has(String(parentStatus(delivery)));
}

function isRunnableDemandDelivery(delivery, options) {
    return isDemandDelivery(delivery, options) && isBaseDeliveryReady(delivery);
}

function classifyAnalysisDemand({ deliveries = [], globalConfig } = {}) {
    let demandCount = 0;
    let runnableCount = 0;
    let waitingForBaseCount = 0;
    for (const delivery of deliveries) {
        if (!isDemandDelivery(delivery, { globalConfig })) continue;
        demandCount += 1;
        if (isBaseDeliveryReady(delivery)) runnableCount += 1;
        else waitingForBaseCount += 1;
    }
    return {
        hasDemand: demandCount > 0,
        hasRunnableDemand: runnableCount > 0,
        shouldCancelJob: demandCount === 0,
        demandCount,
        runnableCount,
        waitingForBaseCount,
    };
}

async function loadAnalysisDemand({
    models = defaultModels,
    transaction,
    job,
    jobId = job?.id,
    lockLevel = transaction?.LOCK?.SHARE || Transaction.LOCK.SHARE,
    skipLocked = false,
} = {}) {
    if (!models.BotNotificationDelivery?.findAll || !jobId) return [];
    const ownerRows = await models.BotNotificationDelivery.findAll({
        purpose: 'demand-owner-lock',
        attributes: ['id'],
        where: {
            analysisJobId: jobId,
            messageType: 'analysis',
            status: { [Op.notIn]: [...TERMINAL_DELIVERY_STATUSES] },
        },
        order: [['id', 'ASC']],
        transaction,
        lock: { level: lockLevel, of: models.BotNotificationDelivery },
        skipLocked,
    });
    const ids = ownerRows.map(row => plain(row)?.id).filter(id => id != null);
    return hydrateAnalysisDemand({ models, transaction, ids });
}

async function hydrateAnalysisDemand({ models = defaultModels, transaction, ids = [] } = {}) {
    if (ids.length === 0) return [];
    const hydratedRows = await models.BotNotificationDelivery.findAll({
        purpose: 'demand-hydrate',
        where: { id: { [Op.in]: ids } },
        include: [
            models.BotNotificationRobot ? {
                model: models.BotNotificationRobot,
                as: 'robot',
                required: false,
            } : null,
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
            },
        ].filter(Boolean),
        order: [['id', 'ASC']],
        transaction,
    });
    const byId = new Map(hydratedRows.map(row => [String(plain(row)?.id), row]));
    return ids.map(id => byId.get(String(id))).filter(Boolean);
}

async function getAnalysisDemandState(options = {}) {
    const deliveries = options.deliveries || await loadAnalysisDemand(options);
    return classifyAnalysisDemand({ deliveries, globalConfig: options.globalConfig });
}

module.exports = {
    BASE_DEMAND_STATUSES,
    TERMINAL_DELIVERY_STATUSES,
    classifyAnalysisDemand,
    getAnalysisDemandState,
    hydrateAnalysisDemand,
    isAccountOperationalForDemand,
    isBaseDeliveryReady,
    isIndependentAnalysis,
    isDemandDelivery,
    isGlobalValidForDemand,
    isRobotValidForDemand,
    isRunnableDemandDelivery,
    loadAnalysisDemand,
    _internal: {
        parentStatus,
        sameVersion,
    },
};
