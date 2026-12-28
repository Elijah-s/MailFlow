const { Op, Transaction } = require('sequelize');
const defaultModels = require('../../models');
const { databaseNow } = require('./store');
const {
    CONFIG_ID,
    EVENT_STATUS,
    MAX_DRAIN_BATCHES,
    WINDOW_MS,
    WORKER_INTERVAL_MS,
} = require('./constants');
const defaultWindowBarrier = require('./windowBarrier');
const { createRecipientFanout } = require('./recipientService');
const { buildSenderSnapshot } = require('./senderStatistics');

let timer = null;
let running = null;
let stopRequested = false;
let startedDeps = {};
let idleUntilMs = 0;
const IDLE_BACKOFF_MS = Number.parseInt(process.env.BOT_NOTIFICATION_IDLE_BACKOFF_MS || '30000', 10);

function addMs(date, ms) {
    return new Date(new Date(date).getTime() + ms);
}

function startOfHour(date) {
    const timestamp = new Date(date).getTime();
    return new Date(Math.floor(timestamp / WINDOW_MS) * WINDOW_MS);
}

function selectWindowEvents(events, { accountId, businessLine, windowStartedAt }) {
    const startMs = new Date(windowStartedAt).getTime();
    const endMs = startMs + WINDOW_MS;
    return events
        .filter(event => Number(event.accountId) === Number(accountId)
            && event.businessLine === businessLine
            && new Date(event.occurredAt).getTime() >= startMs
            && new Date(event.occurredAt).getTime() < endMs)
        .sort((left, right) => new Date(left.occurredAt) - new Date(right.occurredAt) || Number(left.id) - Number(right.id));
}

function shareLock() {
    return Transaction.LOCK.SHARE;
}

function updateLock() {
    return Transaction.LOCK.UPDATE;
}

async function getClockTimestamp({ sequelize, transaction, now = () => new Date() }) {
    return databaseNow({ sequelize, transaction, now });
}

async function getConfigForShare(models, transaction) {
    return models.BotNotificationConfig.findByPk(CONFIG_ID, {
        transaction,
        lock: shareLock(),
    });
}

async function aggregateOneWindow(deps = {}) {
    const {
        models = defaultModels,
        sequelize = defaultModels.sequelize,
        windowBarrier = defaultWindowBarrier,
        now = () => new Date(),
        skipAccountIds = new Set(),
    } = deps;
    return sequelize.transaction({
        isolationLevel: 'READ COMMITTED',
    }, async (transaction) => {
        const aggregationLock = await windowBarrier.acquireAggregationLock?.({ sequelize, transaction });
        if (aggregationLock && !aggregationLock.acquired) return { status: 'aggregation_busy' };

        if (typeof models.BotNotificationConfig?.findOne === 'function') {
            const configPeek = await models.BotNotificationConfig.findOne({
                where: { id: CONFIG_ID },
                attributes: ['enabled'],
                raw: true,
                transaction,
            });
            if (configPeek && !configPeek.enabled) return { status: 'disabled' };
        }

        const peekTime = await getClockTimestamp({ sequelize, transaction, now });
        const peekHourStartedAt = startOfHour(peekTime);
        const peekEvent = await models.BotNotificationEvent.findOne({
            where: {
                status: EVENT_STATUS.PENDING,
                businessLine: { [Op.ne]: null },
                occurredAt: { [Op.lt]: peekHourStartedAt },
                accountId: { [Op.notIn]: [...skipAccountIds] },
            },
            order: [['occurredAt', 'ASC'], ['id', 'ASC']],
            transaction,
        });
        if (!peekEvent) return { status: 'idle' };

        const exclusive = await windowBarrier.acquireExclusiveWindowLock({
            sequelize,
            transaction,
            accountId: peekEvent.accountId,
        });
        if (!exclusive.acquired) {
            skipAccountIds.add(Number(peekEvent.accountId));
            throw Object.assign(new Error('BOT_NOTIFICATION_WINDOW_LOCK_TIMEOUT'), {
                code: 'BOT_NOTIFICATION_WINDOW_LOCK_TIMEOUT',
                skippedAccountId: Number(peekEvent.accountId),
            });
        }

        const currentTime = await getClockTimestamp({ sequelize, transaction, now });
        const currentHourStartedAt = startOfHour(currentTime);
        const config = await getConfigForShare(models, transaction);
        if (!config?.enabled) return { status: 'disabled' };

        const account = await models.MailAccount.findByPk(peekEvent.accountId, {
            transaction,
            lock: shareLock(),
        });
        if (!account || account.removedAt || account.isActive === false) {
            await models.BotNotificationEvent.update({
                status: EVENT_STATUS.CANCELLED,
                cancelReason: 'account_not_operational',
            }, {
                transaction,
                where: {
                    accountId: peekEvent.accountId,
                    status: EVENT_STATUS.PENDING,
                    activationEpoch: config.activationEpoch,
                },
            });
            return { status: 'account_cancelled', accountId: Number(peekEvent.accountId) };
        }

        await models.BotNotificationEvent.update({
            status: EVENT_STATUS.CANCELLED,
            cancelReason: 'stale_activation_epoch',
        }, {
            transaction,
            where: {
                accountId: peekEvent.accountId,
                status: EVENT_STATUS.PENDING,
                activationEpoch: { [Op.ne]: config.activationEpoch },
            },
        });

        // The pre-lock row is only an account hint. Re-read the actual window after
        // the exclusive account barrier so newly committed earlier events are visible.
        const firstEvent = await models.BotNotificationEvent.findOne({
            where: {
                accountId: peekEvent.accountId,
                activationEpoch: config.activationEpoch,
                status: EVENT_STATUS.PENDING,
                businessLine: { [Op.ne]: null },
                occurredAt: { [Op.lt]: currentHourStartedAt },
            },
            include: [{ model: models.Email, as: 'email', attributes: ['id', 'accountId', 'from'], required: true }],
            order: [['occurredAt', 'ASC'], ['id', 'ASC']],
            transaction,
            lock: updateLock(),
        });
        if (!firstEvent) {
            return { status: 'account_idle', accountId: Number(peekEvent.accountId) };
        }

        const windowStartedAt = startOfHour(firstEvent.occurredAt);
        const windowClosedAt = addMs(windowStartedAt, WINDOW_MS);
        const events = await models.BotNotificationEvent.findAll({
            where: {
                accountId: firstEvent.accountId,
                activationEpoch: config.activationEpoch,
                businessLine: firstEvent.businessLine,
                status: EVENT_STATUS.PENDING,
                occurredAt: {
                    [Op.gte]: windowStartedAt,
                    [Op.lt]: windowClosedAt,
                },
            },
            include: [{ model: models.Email, as: 'email', attributes: ['id', 'accountId', 'from'], required: true }],
            order: [['occurredAt', 'ASC'], ['id', 'ASC']],
            transaction,
            lock: updateLock(),
        });
        if (events.length === 0) return { status: 'idle' };

        if (!models.BotNotificationDelivery?.create) {
            throw Object.assign(new Error('BOT_NOTIFICATION_UPGRADE_REQUIRED'), { code: 'BOT_NOTIFICATION_UPGRADE_REQUIRED' });
        }
        const batch = await models.BotNotificationBatch.create({
            accountId: firstEvent.accountId,
            businessLine: firstEvent.businessLine,
            activationEpoch: config.activationEpoch,
            eventCount: events.length,
            senderStatsJson: buildSenderSnapshot(events),
            windowStartedAt,
            windowClosedAt,
            sealedAt: currentTime,
            status: 'sealed',
        }, { transaction });
        const fanout = await createRecipientFanout({
            models,
            transaction,
            batch,
            events,
            globalConfig: config,
            now: currentTime,
        });

        await models.BotNotificationEvent.update({
            status: EVENT_STATUS.BATCHED,
            batchId: batch.id,
        }, {
            transaction,
            where: {
                id: events.map(event => event.id),
                status: EVENT_STATUS.PENDING,
            },
        });
        return {
            status: 'batched',
            batch,
            eventCount: events.length,
            recipientCount: fanout.recipientCount,
            baseDeliveryCount: fanout.baseDeliveryCount,
            analysisDeliveryCount: fanout.analysisDeliveryCount,
            analysisJobCount: fanout.analysisJobCount,
            renderFailureCount: fanout.renderFailureCount,
        };
    });
}

async function aggregateDueWindows(deps = {}) {
    const results = [];
    const skipAccountIds = new Set();
    const aggregateWindow = deps.aggregateOneWindow || aggregateOneWindow;
    for (let index = 0; index < (deps.limit || MAX_DRAIN_BATCHES); index += 1) {
        try {
            const result = await aggregateWindow({ ...deps, skipAccountIds });
            results.push(result);
            if (result.status === 'batched') continue;
            if (result.accountId && ['account_cancelled', 'account_idle'].includes(result.status)) {
                skipAccountIds.add(result.accountId);
                continue;
            }
            break;
        } catch (error) {
            if (error.code === 'BOT_NOTIFICATION_WINDOW_LOCK_TIMEOUT' && error.skippedAccountId) {
                skipAccountIds.add(error.skippedAccountId);
                results.push({ status: 'skipped_account', accountId: error.skippedAccountId });
                continue;
            }
            throw error;
        }
    }
    return results;
}

async function tick(deps = {}) {
    if (running || stopRequested) return { status: running ? 'already_running' : 'stopped' };
    running = (async () => {
        const aggregateResults = await aggregateDueWindows(deps);
        return { status: 'ok', aggregateResults, deliveryResults: [] };
    })();
    try {
        return await running;
    } finally {
        running = null;
    }
}

function start({ intervalMs = WORKER_INTERVAL_MS, idleBackoffMs = IDLE_BACKOFF_MS, deps = {} } = {}) {
    if (timer) return;
    startedDeps = { ...deps };
    stopRequested = false;
    idleUntilMs = 0;
    timer = setInterval(() => {
        if (idleBackoffMs > 0 && Date.now() < idleUntilMs) return;
        tick(startedDeps)
            .then(result => {
                if (result?.status !== 'ok') return;
                const results = Array.isArray(result.aggregateResults) ? result.aggregateResults : [];
                const isIdle = results.length > 0
                    && results.every(item => item.status === 'idle' || item.status === 'disabled');
                idleUntilMs = isIdle && idleBackoffMs > 0 ? Date.now() + idleBackoffMs : 0;
            })
            .catch(error => {
                idleUntilMs = 0;
                console.error('[BotNotificationWorker] tick failed:', error.message || error);
            });
    }, intervalMs);
    timer.unref?.();
    console.log('[BotNotificationWorker] started');
}

async function stop() {
    stopRequested = true;
    idleUntilMs = 0;
    if (timer) {
        clearInterval(timer);
        timer = null;
    }
    if (running) await running;
    stopRequested = false;
    console.log('[BotNotificationWorker] stopped');
}

module.exports = {
    aggregateDueWindows,
    aggregateOneWindow,
    start,
    stop,
    tick,
    _internal: {
        addMs,
        getClockTimestamp,
        selectWindowEvents,
        startOfHour,
    },
};
