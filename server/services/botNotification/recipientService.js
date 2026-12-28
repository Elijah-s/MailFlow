const { Op, Transaction } = require('sequelize');

const defaultModels = require('../../models');
const { renderMessageTemplate } = require('./messageTemplate');
const { buildAnalysisPolicy: contractBuildAnalysisPolicy } = require('./analysisPolicy');
const { plain, safeErrorCode } = require('./store');

const DELIVERY_STATUS = Object.freeze({
    WAITING_ANALYSIS: 'waiting_analysis',
    QUEUED: 'queued',
    SENDING: 'sending',
    RETRYING_DELIVERY: 'retrying_delivery',
    SENT: 'sent',
    FAILED: 'failed',
    CANCELLED: 'cancelled',
    UNKNOWN: 'unknown',
});

const BATCH_STATUS = Object.freeze({
    SEALED: 'sealed',
    CANCELLED: 'cancelled',
});

const ANALYSIS_JOB_STATUS = Object.freeze({
    QUEUED: 'queued',
    ANALYZING: 'analyzing',
    RETRYING_ANALYSIS: 'retrying_analysis',
    SUCCEEDED: 'succeeded',
    FAILED: 'failed',
    CANCELLED: 'cancelled',
});

function addMs(value, milliseconds) {
    return new Date(new Date(value).getTime() + milliseconds);
}

function toDate(value) {
    const date = value instanceof Date ? value : new Date(value);
    return Number.isFinite(date.getTime()) ? date : null;
}

function toComparableDate(value) {
    return toDate(value)?.getTime() ?? Number.POSITIVE_INFINITY;
}

function shareLock(transaction) {
    return transaction?.LOCK?.SHARE || Transaction.LOCK.SHARE;
}

function positiveAccountId(value) {
    const number = Number(value);
    return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function normalizeVersion(recipient) {
    return recipient?.version || null;
}

function normalizeRobot(recipient) {
    return recipient?.robot || null;
}

function scopeCoversAccount(version, accountId) {
    const id = positiveAccountId(accountId);
    if (!id) return false;
    if (version?.scopeMode === 'all') return true;
    if (version?.scopeMode !== 'selected') return false;
    const accounts = Array.isArray(version.accounts) ? version.accounts : [];
    return accounts.some(account => positiveAccountId(account?.accountId) === id);
}

function isWindowAtOrAfter(windowStartedAt, lowerBound) {
    return toComparableDate(windowStartedAt) >= toComparableDate(lowerBound);
}

function isEligibleRecipient({ recipient, accountId, windowStartedAt, globalConfig = {} }) {
    const robot = normalizeRobot(recipient);
    const version = normalizeVersion(recipient);
    if (!robot || !version) return false;
    if (robot.deletedAt || robot.enabled === false) return false;
    if (robot.activationEpoch == null || version.activationEpoch == null || robot.credentialVersion == null || version.id == null) return false;
    if (version.migrationOnly === true) return false;
    if (!scopeCoversAccount(version, accountId)) return false;
    if (globalConfig.eligibleFromWindow && !isWindowAtOrAfter(windowStartedAt, globalConfig.eligibleFromWindow)) return false;
    if (robot.eligibleFromWindow && !isWindowAtOrAfter(windowStartedAt, robot.eligibleFromWindow)) return false;
    if (String(robot.activationEpoch) !== String(version.activationEpoch)) return false;
    return true;
}

function filterEligibleRecipients({ recipients = [], accountId, windowStartedAt, globalConfig }) {
    return recipients.filter(recipient => isEligibleRecipient({
        recipient,
        accountId,
        windowStartedAt,
        globalConfig,
    }));
}

function shouldCreateAnalysisDelivery({ robot, version, count, windowStartedAt }) {
    if (robot.aiEnabled !== true) return false;
    if (robot.analysisEpoch == null) return false;
    if (robot.analysisEligibleFromWindow && !isWindowAtOrAfter(windowStartedAt, robot.analysisEligibleFromWindow)) return false;
    const threshold = Number(version.threshold);
    return Number.isSafeInteger(threshold) && count > threshold;
}

async function loadEffectiveRecipients({
    models = defaultModels,
    transaction,
    accountId,
    windowStartedAt,
    globalConfig,
} = {}) {
    if (!models.BotNotificationRobot?.findAll) return [];
    const robots = await models.BotNotificationRobot.findAll({
        where: {
            enabled: true,
            deletedAt: null,
            [Op.or]: [
                { eligibleFromWindow: null },
                { eligibleFromWindow: { [Op.lte]: windowStartedAt } },
            ],
        },
        order: [['id', 'ASC']],
        transaction,
        lock: { level: shareLock(transaction), of: models.BotNotificationRobot },
    });
    const recipients = [];
    for (const robotRow of robots) {
        const robot = plain(robotRow);
        const versionRow = await models.BotNotificationRobotVersion.findOne({
            where: {
                robotId: robot.id,
                activationEpoch: robot.activationEpoch,
                migrationOnly: false,
                effectiveFromWindow: { [Op.lte]: windowStartedAt },
            },
            order: [['effectiveFromWindow', 'DESC'], ['configVersion', 'DESC']],
            transaction,
            lock: { level: shareLock(transaction), of: models.BotNotificationRobotVersion },
        });
        if (versionRow) {
            const version = plain(versionRow);
            if (version?.scopeMode === 'selected' && models.BotNotificationRobotVersionAccount?.findAll) {
                const accounts = await models.BotNotificationRobotVersionAccount.findAll({
                    where: { versionId: String(version.id) },
                    order: [['accountId', 'ASC']],
                    transaction,
                });
                version.accounts = accounts.map(plain);
            }
            recipients.push({ robot, version });
        }
    }
    return filterEligibleRecipients({
        recipients,
        accountId,
        windowStartedAt,
        globalConfig,
    });
}

async function createDelivery({ models, values, transaction }) {
    return models.BotNotificationDelivery.create(values, { transaction });
}

async function ensureAnalysisJob({ models, batch, policy, eventCount, transaction, now }) {
    const where = {
        batchId: batch.id,
        analysisPolicyHash: policy.analysisPolicyHash,
    };
    const defaults = {
        ...policy,
        configVersion: '0',
        activationEpoch: batch.activationEpoch,
        status: ANALYSIS_JOB_STATUS.QUEUED,
        sourceEmailCount: eventCount,
        analyzedEmailCount: 0,
        lowConfidenceCount: 0,
        progressPhase: 'map',
        nextWorkIndex: 0,
        maxAnalysisAttempts: 3,
        nextRunAt: now,
    };
    if (typeof models.BotNotificationAnalysisJob.findOrCreate === 'function') {
        const [job] = await models.BotNotificationAnalysisJob.findOrCreate({
            where,
            defaults,
            transaction,
        });
        return job;
    }
    return models.BotNotificationAnalysisJob.create({ ...where, ...defaults }, { transaction });
}

function baseDeliveryValues({ batch, robot, version, status, messageText, errorCode, now }) {
    return {
        batchId: batch.id,
        robotId: String(robot.id),
        robotVersionId: String(version.id),
        messageType: 'base',
        requiresBaseDelivery: true,
        analysisJobId: null,
        parentDeliveryId: null,
        parentMessageType: null,
        globalEpoch: batch.activationEpoch,
        robotEpoch: robot.activationEpoch,
        analysisEpoch: null,
        credentialVersion: robot.credentialVersion,
        robotName: robot.name,
        groupNote: robot.note || null,
        legacyRenderedOnly: false,
        templateSnapshot: version.baseTemplate,
        messageText: messageText || null,
        thresholdSnapshot: null,
        status,
        attempts: 0,
        maxAttempts: 5,
        nextRunAt: status === DELIVERY_STATUS.QUEUED ? now : null,
        lastErrorCode: errorCode || null,
    };
}

function analysisDeliveryValues({ batch, robot, version, job, baseDelivery, now }) {
    return {
        batchId: batch.id,
        robotId: String(robot.id),
        robotVersionId: String(version.id),
        messageType: 'analysis',
        analysisJobId: job.id,
        requiresBaseDelivery: version.baseEnabled !== false,
        parentDeliveryId: version.baseEnabled !== false ? baseDelivery.id : null,
        parentMessageType: version.baseEnabled !== false ? 'base' : null,
        globalEpoch: batch.activationEpoch,
        robotEpoch: robot.activationEpoch,
        analysisEpoch: robot.analysisEpoch,
        credentialVersion: robot.credentialVersion,
        robotName: robot.name,
        groupNote: robot.note || null,
        legacyRenderedOnly: false,
        templateSnapshot: version.analysisTemplate,
        messageText: null,
        thresholdSnapshot: Number(version.threshold),
        status: DELIVERY_STATUS.WAITING_ANALYSIS,
        attempts: 0,
        maxAttempts: 5,
        nextRunAt: now,
    };
}

async function createRecipientFanout({
    models = defaultModels,
    transaction,
    batch,
    events = [],
    recipients,
    globalConfig = {},
    now = new Date(),
    buildAnalysisPolicy = contractBuildAnalysisPolicy,
} = {}) {
    if (!models.BotNotificationDelivery?.create) {
        throw Object.assign(new Error('BOT_NOTIFICATION_UPGRADE_REQUIRED'), { code: 'BOT_NOTIFICATION_UPGRADE_REQUIRED' });
    }
    const windowStartedAt = batch.windowStartedAt;
    const windowClosedAt = batch.windowClosedAt || addMs(windowStartedAt, 60 * 60 * 1000);
    const count = Number(events.length || batch.eventCount || 0);
    const effectiveRecipients = Array.isArray(recipients)
        ? filterEligibleRecipients({ recipients, accountId: batch.accountId, windowStartedAt, globalConfig })
        : await loadEffectiveRecipients({ models, transaction, accountId: batch.accountId, windowStartedAt, globalConfig });

    const baseDeliveries = [];
    const analysisPlans = [];
    let renderFailureCount = 0;
    const currentTime = now instanceof Date ? now : new Date(now);

    for (const recipient of effectiveRecipients) {
        const robot = normalizeRobot(recipient);
        const version = normalizeVersion(recipient);
        if (version.baseEnabled === false) {
            if (shouldCreateAnalysisDelivery({ robot, version, count, windowStartedAt })) {
                analysisPlans.push({ robot, version, baseDelivery: null });
            }
            continue;
        }
        let messageText = null;
        let status = DELIVERY_STATUS.QUEUED;
        let errorCode = null;
        try {
            messageText = renderMessageTemplate({
                kind: 'base',
                template: version.baseTemplate,
                context: {
                    businessLine: batch.businessLine,
                    count,
                    senderStats: batch.senderStatsJson,
                    windowStart: windowStartedAt,
                    windowEnd: windowClosedAt,
                },
            });
        } catch (error) {
            status = DELIVERY_STATUS.FAILED;
            errorCode = safeErrorCode(error, 'BOT_NOTIFICATION_DELIVERY_RENDER_FAILED');
            renderFailureCount += 1;
        }

        const baseDelivery = await createDelivery({
            models,
            transaction,
            values: baseDeliveryValues({ batch, robot, version, status, messageText, errorCode, now: currentTime }),
        });
        baseDeliveries.push(baseDelivery);
        if (status === DELIVERY_STATUS.QUEUED && shouldCreateAnalysisDelivery({ robot, version, count, windowStartedAt })) {
            analysisPlans.push({ robot, version, baseDelivery });
        }
    }

    const jobsByPolicy = new Map();
    const analysisDeliveries = [];
    for (const plan of analysisPlans) {
        const policy = buildAnalysisPolicy(plan.version);
        if (!policy?.analysisPolicyHash) {
            throw Object.assign(new Error('BOT_NOTIFICATION_ANALYSIS_POLICY_INVALID'), { code: 'BOT_NOTIFICATION_ANALYSIS_POLICY_INVALID' });
        }
        let job = jobsByPolicy.get(policy.analysisPolicyHash);
        if (!job) {
            job = await ensureAnalysisJob({ models, batch, policy, eventCount: count, transaction, now: currentTime });
            jobsByPolicy.set(policy.analysisPolicyHash, job);
        }
        const analysisDelivery = await createDelivery({
            models,
            transaction,
            values: analysisDeliveryValues({
                batch,
                robot: plan.robot,
                version: plan.version,
                job,
                baseDelivery: plan.baseDelivery,
                now: currentTime,
            }),
        });
        analysisDeliveries.push(analysisDelivery);
    }

    return {
        recipientCount: effectiveRecipients.length,
        baseDeliveryCount: baseDeliveries.length,
        analysisDeliveryCount: analysisDeliveries.length,
        analysisJobCount: jobsByPolicy.size,
        renderFailureCount,
        baseDeliveries,
        analysisDeliveries,
        analysisJobs: Array.from(jobsByPolicy.values()),
    };
}

module.exports = {
    ANALYSIS_JOB_STATUS,
    BATCH_STATUS,
    DELIVERY_STATUS,
    createRecipientFanout,
    filterEligibleRecipients,
    loadEffectiveRecipients,
    _internal: {
        baseDeliveryValues,
        isEligibleRecipient,
        normalizeRobot,
        normalizeVersion,
        scopeCoversAccount,
        shouldCreateAnalysisDelivery,
        filterEligibleRecipients,
    },
};
