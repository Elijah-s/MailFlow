const test = require('node:test');
const assert = require('node:assert/strict');
const { Op } = require('sequelize');

const worker = require('../services/botNotification/worker');
const {
    DEFAULT_ANALYSIS_MESSAGE_TEMPLATE,
    DEFAULT_MESSAGE_TEMPLATE,
} = require('../services/botNotification/messageTemplate');

test('selectWindowEvents uses a business-line scoped hourly half-open window', () => {
    const start = new Date('2026-09-01T08:00:00.000Z');
    const selected = worker._internal.selectWindowEvents([
        { id: 1, accountId: 1, businessLine: 'GAMMA', occurredAt: start },
        { id: 2, accountId: 1, businessLine: 'GAMMA', occurredAt: new Date('2026-09-01T08:59:59.999Z') },
        { id: 3, accountId: 1, businessLine: 'GAMMA', occurredAt: new Date('2026-09-01T09:00:00.000Z') },
        { id: 4, accountId: 2, businessLine: 'ALPHA', occurredAt: new Date('2026-09-01T08:00:10.000Z') },
    ], { accountId: 1, businessLine: 'GAMMA', windowStartedAt: start });

    assert.deepEqual(selected.map(event => event.id), [1, 2]);
});

test('startOfHour returns the natural UTC hour boundary used by Beijing whole-hour windows', () => {
    assert.equal(
        worker._internal.startOfHour(new Date('2026-09-01T08:59:59.999Z')).toISOString(),
        '2026-09-01T08:00:00.000Z',
    );
    assert.equal(
        worker._internal.startOfHour(new Date('2026-09-01T09:00:00.000Z')).toISOString(),
        '2026-09-01T09:00:00.000Z',
    );
});

test('worker database clock uses the shared fail-closed clock helper', async () => {
    await assert.rejects(
        () => worker._internal.getClockTimestamp({
            sequelize: { getDialect: () => 'postgres' },
            transaction: { id: 'tx' },
            now: () => new Date('2026-09-01T08:59:59.999Z'),
        }),
        { code: 'BOT_NOTIFICATION_DB_CLOCK_UNAVAILABLE' },
    );
});

test('aggregation only peeks events from hours that have already closed', async () => {
    let peekWhere;
    const models = {
        BotNotificationEvent: {
            findOne: async options => {
                peekWhere = options.where;
                return null;
            },
        },
    };
    const sequelize = {
        transaction: async (_options, callback) => callback({ id: 'aggregate-tx' }),
    };

    const result = await worker.aggregateOneWindow({
        models,
        sequelize,
        now: () => new Date('2026-09-01T08:59:59.999Z'),
    });

    assert.equal(result.status, 'idle');
    assert.equal(peekWhere.occurredAt[Op.lt].toISOString(), '2026-09-01T08:00:00.000Z');
});

test('aggregation re-reads after the barrier and batches the earliest closed natural hour', async () => {
    const sequence = [];
    const currentTime = new Date('2026-09-01T09:00:05.000Z');
    const earlier = {
        id: 1,
        emailId: 101,
        email: { id: 101, accountId: 7, from: 'sender@example.invalid' },
        accountId: 7,
        activationEpoch: 3,
        businessLine: 'GAMMA',
        occurredAt: new Date('2026-09-01T08:00:05.000Z'),
    };
    const visiblePeek = {
        id: 2,
        emailId: 102,
        email: { id: 102, accountId: 7, from: 'sender@example.invalid' },
        accountId: 7,
        activationEpoch: 3,
        businessLine: 'GAMMA',
        occurredAt: new Date('2026-09-01T08:59:59.999Z'),
    };
    let findOneCount = 0;
    let createdBatch;
    const eventQueries = [];
    const models = {
        Email: { name: 'Email' },
        BotNotificationConfig: {
            findByPk: async () => {
                sequence.push('config-lock');
                return {
                    enabled: true,
                    activationEpoch: 3,
                };
            },
        },
        MailAccount: {
            findByPk: async () => ({ id: 7, isActive: true, removedAt: null }),
        },
        BotNotificationEvent: {
            findOne: async options => {
                eventQueries.push({ method: 'findOne', options });
                findOneCount += 1;
                sequence.push(findOneCount === 1 ? 'peek' : 're-read');
                return findOneCount === 1 ? visiblePeek : earlier;
            },
            findAll: async options => {
                eventQueries.push({ method: 'findAll', options });
                return [earlier, visiblePeek];
            },
            update: async () => [2],
        },
        BotNotificationBatch: {
            create: async (values) => {
                createdBatch = { id: 50, ...values };
                return createdBatch;
            },
        },
        BotNotificationRobot: { findAll: async () => [] },
        BotNotificationRobotVersion: { findOne: async () => null },
        BotNotificationDelivery: { create: async values => values },
        BotNotificationAnalysisJob: { findOrCreate: async () => { throw new Error('no analysis without recipients'); } },
    };
    const sequelize = {
        getDialect: () => 'postgres',
        query: async () => [[{ now: currentTime }]],
        transaction: async (_options, callback) => callback({ id: 'aggregate-tx' }),
    };
    const windowBarrier = {
        acquireAggregationLock: async () => ({ acquired: true }),
        acquireExclusiveWindowLock: async () => {
            sequence.push('exclusive-window-lock');
            return { acquired: true };
        },
    };

    const result = await worker.aggregateOneWindow({ models, sequelize, windowBarrier });

    assert.equal(result.status, 'batched');
    assert.equal(result.eventCount, 2);
    assert.equal(result.recipientCount, 0);
    assert.equal(result.baseDeliveryCount, 0);
    assert.equal(createdBatch.windowStartedAt.toISOString(), '2026-09-01T08:00:00.000Z');
    assert.equal(createdBatch.windowClosedAt.toISOString(), '2026-09-01T09:00:00.000Z');
    assert.equal(createdBatch.status, 'sealed');
    assert.equal(Object.hasOwn(createdBatch, 'messageText'), false);
    assert.equal(
        eventQueries[0].options.where.occurredAt[Op.lt].toISOString(),
        '2026-09-01T09:00:00.000Z',
    );
    assert.equal(
        eventQueries[1].options.where.occurredAt[Op.lt].toISOString(),
        '2026-09-01T09:00:00.000Z',
    );
    assert.equal(
        eventQueries[2].options.where.occurredAt[Op.gte].toISOString(),
        '2026-09-01T08:00:00.000Z',
    );
    assert.equal(
        eventQueries[2].options.where.occurredAt[Op.lt].toISOString(),
        '2026-09-01T09:00:00.000Z',
    );
    assert.ok(sequence.indexOf('exclusive-window-lock') < sequence.indexOf('config-lock'));
    assert.ok(sequence.indexOf('config-lock') < sequence.indexOf('re-read'));
});

test('worker tick only aggregates windows and does not invoke the legacy batch sender', async () => {
    let senderCalls = 0;
    const result = await worker.tick({
        aggregateOneWindow: async () => ({ status: 'idle' }),
        drainSender: async () => {
            senderCalls += 1;
            return [{ status: 'processed' }];
        },
    });

    assert.equal(result.status, 'ok');
    assert.deepEqual(result.deliveryResults, []);
    assert.equal(senderCalls, 0);
});

test('worker stop waits for an in-flight aggregation tick before resolving', async () => {
    let releaseAggregation;
    let stopResolved = false;
    const keepAlive = setInterval(() => {}, 10);
    const startedAggregation = new Promise(resolve => {
        releaseAggregation = resolve;
    });
    const enteredAggregation = new Promise(resolve => {
        worker.start({
            intervalMs: 1,
            deps: {
                aggregateOneWindow: async () => {
                    resolve();
                    await startedAggregation;
                    return { status: 'idle' };
                },
            },
        });
    });

    let stopPromise = null;
    try {
        await enteredAggregation;
        stopPromise = Promise.resolve(worker.stop()).then(() => { stopResolved = true; });
        await new Promise(resolve => setTimeout(resolve, 0));
        assert.equal(stopResolved, false);
    } finally {
        releaseAggregation();
        if (stopPromise) await stopPromise;
        else await worker.stop();
        clearInterval(keepAlive);
    }
    assert.equal(stopResolved, true);
});

async function aggregateAnalysisFixture(eventCount) {
    const currentTime = new Date('2026-09-04T09:00:05.000Z');
    const events = Array.from({ length: eventCount }, (_, index) => ({
        id: index + 1,
        emailId: 1000 + index,
        email: { id: 1000 + index, accountId: 7, from: 'sender@example.invalid' },
        accountId: 7,
        activationEpoch: 3,
        businessLine: 'GAMMA',
        occurredAt: new Date(`2026-09-04T08:${String(index % 60).padStart(2, '0')}:00.000Z`),
    }));
    let findOneCalls = 0;
    let createdBatch;
    const createdJobs = [];
    const createdDeliveries = [];
    const robot = {
        id: '1',
        name: '运营机器人',
        note: null,
        enabled: true,
        aiEnabled: true,
        activationEpoch: '3',
        analysisEpoch: '2',
        credentialVersion: '4',
        eligibleFromWindow: new Date('2026-09-04T08:00:00.000Z'),
        analysisEligibleFromWindow: new Date('2026-09-04T08:00:00.000Z'),
        deletedAt: null,
    };
    const version = {
        id: '10',
        robotId: '1',
        configVersion: '21',
        activationEpoch: '3',
        effectiveFromWindow: new Date('2026-09-04T08:00:00.000Z'),
        scopeMode: 'all',
        migrationOnly: false,
        baseTemplate: DEFAULT_MESSAGE_TEMPLATE,
        analysisTemplate: DEFAULT_ANALYSIS_MESSAGE_TEMPLATE,
        threshold: 15,
        primaryProviderId: 'provider-1',
        primaryModel: 'model-1',
        fallbackProviderId: null,
        fallbackModel: null,
        accounts: [],
    };
    const models = {
        Email: { name: 'Email' },
        BotNotificationConfig: {
            findByPk: async () => ({
                enabled: true,
                activationEpoch: '3',
                configVersion: '21',
                eligibleFromWindow: new Date('2026-09-04T08:00:00.000Z'),
            }),
        },
        MailAccount: { findByPk: async () => ({ id: 7, isActive: true, removedAt: null }) },
        BotNotificationEvent: {
            findOne: async () => events[Math.min(findOneCalls++, 1)] || null,
            findAll: async () => events,
            update: async () => [eventCount],
        },
        BotNotificationBatch: {
            create: async values => {
                createdBatch = { id: 80, ...values };
                return createdBatch;
            },
        },
        BotNotificationRobot: { findAll: async () => [robot] },
        BotNotificationRobotVersion: { findOne: async () => version },
        BotNotificationRobotVersionAccount: { name: 'BotNotificationRobotVersionAccount' },
        BotNotificationDelivery: {
            create: async values => {
                const row = { id: createdDeliveries.length + 100, ...values };
                createdDeliveries.push(row);
                return row;
            },
        },
        BotNotificationAnalysisJob: {
            findOrCreate: async ({ where, defaults }) => {
                const row = { id: createdJobs.length + 200, ...where, ...defaults };
                createdJobs.push(row);
                return [row, true];
            },
        },
    };
    const sequelize = {
        getDialect: () => 'postgres',
        query: async () => [[{ now: currentTime }]],
        transaction: async (_options, callback) => callback({ id: 'tx' }),
    };
    const windowBarrier = {
        acquireAggregationLock: async () => ({ acquired: true }),
        acquireExclusiveWindowLock: async () => ({ acquired: true }),
    };

    const result = await worker.aggregateOneWindow({ models, sequelize, windowBarrier });
    return { result, createdBatch, createdJobs, createdDeliveries };
}

test('v2 aggregation uses strict threshold and creates immutable delivery/job snapshots', async () => {
    const atThreshold = await aggregateAnalysisFixture(15);
    assert.equal(atThreshold.result.status, 'batched');
    assert.equal(atThreshold.result.baseDeliveryCount, 1);
    assert.equal(atThreshold.createdJobs.length, 0);

    const overThreshold = await aggregateAnalysisFixture(16);
    assert.equal(overThreshold.createdJobs.length, 1);
    assert.equal(overThreshold.result.baseDeliveryCount, 1);
    assert.equal(overThreshold.result.analysisDeliveryCount, 1);
    assert.equal(overThreshold.createdBatch.status, 'sealed');
    assert.equal(Object.hasOwn(overThreshold.createdBatch, 'messageText'), false);
    assert.equal(overThreshold.createdJobs[0].configVersion, '0');
    assert.match(overThreshold.createdJobs[0].analysisPolicyHash, /^[0-9a-f]{64}$/);
    assert.equal(overThreshold.createdJobs[0].primaryProviderId, 'provider-1');
    assert.equal(overThreshold.createdJobs[0].primaryModel, 'model-1');
    assert.equal(Object.hasOwn(overThreshold.createdJobs[0], 'analysisMessageTemplate'), false);
    assert.deepEqual(overThreshold.createdDeliveries.map(row => [row.messageType, row.status]), [
        ['base', 'queued'],
        ['analysis', 'waiting_analysis'],
    ]);
    assert.match(overThreshold.createdDeliveries[0].messageText, /邮件数量：16封/);
    assert.equal(overThreshold.createdDeliveries[1].messageText, null);
    assert.equal(overThreshold.createdDeliveries[1].parentDeliveryId, overThreshold.createdDeliveries[0].id);
});
