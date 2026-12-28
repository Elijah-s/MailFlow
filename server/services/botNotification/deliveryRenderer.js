const { Transaction } = require('sequelize');

const defaultModels = require('../../models');
const { renderMessageTemplate } = require('./messageTemplate');
const { buildAnalysisTemplateContext } = require('./analysisService');
const { databaseNow, safeErrorCode } = require('./store');
const { CONFIG_ID } = require('./constants');
const { isBaseDeliveryReady, isRunnableDemandDelivery, loadAnalysisDemand } = require('./analysisDemandService');

function resultForTemplate(job) {
    const result = job?.resultJson || job?.result || null;
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
        throw Object.assign(new Error('BOT_NOTIFICATION_ANALYSIS_RESULT_MISSING'), {
            code: 'BOT_NOTIFICATION_ANALYSIS_RESULT_MISSING',
        });
    }
    return result;
}

function buildContext(job) {
    const batch = job.batch || {};
    const result = resultForTemplate(job);
    return { ...buildAnalysisTemplateContext({
        businessLine: batch.businessLine,
        windowStart: batch.windowStartedAt || batch.windowStart,
        windowEnd: batch.windowClosedAt || batch.windowEnd,
        result: {
            ...result,
            sourceEmailCount: Number(result.sourceEmailCount || batch.eventCount || 0),
        },
    }), senderStats: batch.senderStatsJson, analysisResult: result };
}

async function loadWaitingAnalysisDeliveries({ models, transaction, job }) {
    if (!models.BotNotificationDelivery?.findAll) return [];
    const deliveries = await loadAnalysisDemand({
        models,
        transaction,
        job,
        lockLevel: transaction?.LOCK?.UPDATE || Transaction.LOCK.UPDATE,
        skipLocked: true,
    });
    return deliveries.filter(delivery => delivery.status === 'waiting_analysis'
        && String(delivery.batchId) === String(job.batchId));
}

async function renderOneDelivery({ delivery, context, now, transaction }) {
    if (!isBaseDeliveryReady(delivery)) {
        return 'skipped';
    }
    try {
        const messageText = renderMessageTemplate({
            kind: 'analysis',
            template: delivery.templateSnapshot,
            context,
        });
        await delivery.update({
            status: 'queued',
            messageText,
            nextRunAt: now,
            lastErrorCode: null,
            updatedAt: now,
        }, { transaction });
        return 'rendered';
    } catch (error) {
        await delivery.update({
            status: 'failed',
            messageText: null,
            nextRunAt: null,
            lastErrorCode: safeErrorCode(error, 'BOT_NOTIFICATION_ANALYSIS_RENDER_FAILED'),
            updatedAt: now,
        }, { transaction });
        return 'failed';
    }
}

async function renderAnalysisDeliveries({
    models = defaultModels,
    sequelize = defaultModels.sequelize,
    transaction,
    job,
    deliveries,
    globalConfig,
    now = () => new Date(),
} = {}) {
    if (!job) throw Object.assign(new Error('BOT_NOTIFICATION_ANALYSIS_JOB_REQUIRED'), { code: 'BOT_NOTIFICATION_ANALYSIS_JOB_REQUIRED' });
    if (job.status !== 'succeeded') throw Object.assign(new Error('BOT_NOTIFICATION_ANALYSIS_NOT_AVAILABLE'), { code: 'BOT_NOTIFICATION_ANALYSIS_NOT_AVAILABLE' });
    const run = async activeTransaction => {
        const currentTime = await databaseNow({ sequelize, transaction: activeTransaction, now: now instanceof Date ? () => now : now });
        const config = globalConfig || await models.BotNotificationConfig.findByPk(CONFIG_ID, {
            transaction: activeTransaction,
            lock: activeTransaction?.LOCK?.SHARE || Transaction.LOCK.SHARE,
        });
        const context = buildContext(job);
        const rows = deliveries || await loadWaitingAnalysisDeliveries({
            models,
            transaction: activeTransaction,
            job,
        });
        let rendered = 0;
        let failed = 0;
        let skipped = 0;
        for (const delivery of rows) {
            if (!config?.enabled || delivery.status !== 'waiting_analysis'
                || !isRunnableDemandDelivery(delivery, { globalConfig: config })) {
                skipped += 1;
                continue;
            }
            const status = await renderOneDelivery({
                delivery,
                context,
                now: currentTime,
                transaction: activeTransaction,
            });
            if (status === 'rendered') rendered += 1;
            else if (status === 'failed') failed += 1;
            else skipped += 1;
        }
        return { rendered, failed, skipped };
    };
    if (transaction) return run(transaction);
    if (sequelize?.transaction && !deliveries) return sequelize.transaction(run);
    return run(transaction);
}

module.exports = {
    buildContext,
    loadWaitingAnalysisDeliveries,
    renderAnalysisDeliveries,
    _internal: {
        renderOneDelivery,
    },
};
