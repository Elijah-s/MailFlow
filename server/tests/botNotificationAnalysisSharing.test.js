const test = require('node:test');
const assert = require('node:assert/strict');

const demandService = require('../services/botNotification/analysisDemandService');
const renderer = require('../services/botNotification/deliveryRenderer');
const cancellationService = require('../services/botNotification/cancellationService');
const { DEFAULT_ANALYSIS_MESSAGE_TEMPLATE } = require('../services/botNotification/messageTemplate');

function demandDelivery(overrides = {}) {
    return {
        id: overrides.id || 1,
        status: overrides.status || 'waiting_analysis',
        robotId: overrides.robotId || '1',
        globalEpoch: overrides.globalEpoch || '3',
        robotEpoch: overrides.robotEpoch || '5',
        analysisEpoch: overrides.analysisEpoch || '2',
        credentialVersion: overrides.credentialVersion || '4',
        robot: {
            id: overrides.robotId || '1',
            enabled: overrides.robotEnabled !== false,
            aiEnabled: overrides.aiEnabled !== false,
            activationEpoch: overrides.robotActivationEpoch || overrides.robotEpoch || '5',
            analysisEpoch: overrides.robotAnalysisEpoch || overrides.analysisEpoch || '2',
            credentialVersion: overrides.robotCredentialVersion || overrides.credentialVersion || '4',
            deletedAt: overrides.deletedAt || null,
        },
        parentDelivery: {
            id: overrides.parentId || 100,
            status: overrides.parentStatus || 'sent',
        },
        batch: {
            account: {
                isActive: overrides.accountActive !== false,
                removedAt: overrides.accountRemovedAt || null,
            },
        },
    };
}

test('analysis demand fails closed when robot or snapshotted robot versions are missing', () => {
    const missingRobot = demandService.classifyAnalysisDemand({
        deliveries: [{
            id: 99,
            messageType: 'analysis',
            status: 'waiting_analysis',
            robotId: '1',
            robotEpoch: '5',
            analysisEpoch: '2',
            credentialVersion: '4',
            robot: null,
            parentDelivery: { id: 100, status: 'sent' },
        }],
    });
    assert.equal(missingRobot.hasDemand, false);
    assert.equal(missingRobot.shouldCancelJob, true);

    const missingSnapshot = demandService.classifyAnalysisDemand({
        deliveries: [{
            ...demandDelivery(),
            analysisEpoch: null,
        }],
    });
    assert.equal(missingSnapshot.hasDemand, false);
    assert.equal(missingSnapshot.shouldCancelJob, true);
    assert.equal(demandService._internal.sameVersion(null, '2'), false);
});

test('analysis demand uses the provided global epoch and account state instead of routing stale work', () => {
    const staleGlobal = demandService.classifyAnalysisDemand({
        globalConfig: { enabled: true, activationEpoch: '4' },
        deliveries: [demandDelivery({ globalEpoch: '3', parentStatus: 'sent' })],
    });
    assert.equal(staleGlobal.hasDemand, false);
    assert.equal(staleGlobal.shouldCancelJob, true);

    const inactiveAccount = demandService.classifyAnalysisDemand({
        globalConfig: { enabled: true, activationEpoch: '3' },
        deliveries: [demandDelivery({ accountActive: false, parentStatus: 'sent' })],
    });
    assert.equal(inactiveAccount.hasDemand, false);
    assert.equal(inactiveAccount.shouldCancelJob, true);
});

test('analysis demand query locks owner deliveries before hydrating nullable robot and parent associations', async () => {
    const calls = [];
    const models = {
        BotNotificationRobot: { name: 'BotNotificationRobot' },
        BotNotificationDelivery: {
            async findAll(options) {
                calls.push(options);
                if (options.purpose === 'demand-owner-lock') return [{ id: 20 }, { id: 21 }];
                if (options.purpose === 'demand-hydrate') {
                    return [
                        demandDelivery({ id: 21, robotId: '2', parentStatus: 'queued' }),
                        demandDelivery({ id: 20, robotId: '1', parentStatus: 'sent' }),
                    ];
                }
                throw new Error(`unexpected purpose ${options.purpose}`);
            },
        },
    };

    const rows = await demandService.loadAnalysisDemand({
        models,
        transaction: { LOCK: { SHARE: 'SHARE' } },
        job: { id: 44 },
    });

    assert.deepEqual(rows.map(row => row.id), [20, 21]);
    assert.equal(calls[0].include, undefined);
    assert.deepEqual(calls[0].lock, { level: 'SHARE', of: models.BotNotificationDelivery });
    assert.equal(calls[1].lock, undefined);
    assert.equal(calls[1].include.some(include => include.as === 'robot' && include.required === false), true);
    assert.equal(calls[1].include.some(include => include.as === 'parentDelivery' && include.required === false), true);
    assert.equal(calls[1].include.some(include => include.as === 'batch' && include.required === true), false);
});

test('analysis demand waits for at least one valid own base sent and ignores a deleted robot when another demand remains', () => {
    const waitingOnly = demandService.classifyAnalysisDemand({
        deliveries: [demandDelivery({ parentStatus: 'queued' })],
    });
    assert.equal(waitingOnly.hasDemand, true);
    assert.equal(waitingOnly.hasRunnableDemand, false);
    assert.equal(waitingOnly.shouldCancelJob, false);

    const mixed = demandService.classifyAnalysisDemand({
        deliveries: [
            demandDelivery({ id: 1, robotId: '1', deletedAt: new Date('2026-09-07T08:10:00.000Z') }),
            demandDelivery({ id: 2, robotId: '2', parentStatus: 'sent' }),
        ],
    });
    assert.equal(mixed.hasDemand, true);
    assert.equal(mixed.hasRunnableDemand, true);
    assert.equal(mixed.shouldCancelJob, false);

    const noneLeft = demandService.classifyAnalysisDemand({
        deliveries: [
            demandDelivery({ id: 1, parentStatus: 'failed' }),
            demandDelivery({ id: 2, parentStatus: 'unknown' }),
        ],
    });
    assert.equal(noneLeft.hasDemand, false);
    assert.equal(noneLeft.shouldCancelJob, true);
});

test('explicit independent demand runs without a base and survives a mixed-mode base failure', () => {
    const independent = {
        ...demandDelivery({ id: 2, robotId: '2' }),
        requiresBaseDelivery: false,
        parentDeliveryId: null,
        parentMessageType: null,
        parentDelivery: null,
    };
    for (const parentStatus of ['queued', 'sent', 'failed', 'unknown']) {
        const state = demandService.classifyAnalysisDemand({
            deliveries: [demandDelivery({ parentStatus }), independent],
        });
        assert.equal(state.hasRunnableDemand, true, parentStatus);
        assert.equal(state.shouldCancelJob, false, parentStatus);
        assert.equal(demandService.isDemandDelivery(independent), true);
    }
    for (const requiresBaseDelivery of [true, undefined, null, 'false']) {
        assert.equal(demandService.isDemandDelivery({ ...independent, requiresBaseDelivery }), false);
        assert.equal(demandService.isBaseDeliveryReady({ ...independent, requiresBaseDelivery }), false);
    }
    assert.equal(demandService.isDemandDelivery({ ...independent, parentDeliveryId: 100 }), false);
});

test('independent analysis retains every demand lifecycle gate', () => {
    const globalConfig = { enabled: true, activationEpoch: '3' };
    for (const overrides of [
        { robotEnabled: false }, { aiEnabled: false }, { deletedAt: new Date() },
        { robotActivationEpoch: '9' }, { robotAnalysisEpoch: '9' },
        { robotCredentialVersion: '9' }, { accountActive: false },
        { accountRemovedAt: new Date() }, { globalEpoch: '9' },
    ]) {
        const delivery = { ...demandDelivery(overrides), requiresBaseDelivery: false, parentDelivery: null };
        assert.equal(demandService.isDemandDelivery(delivery, { globalConfig }), false, JSON.stringify(overrides));
    }
    const delivery = { ...demandDelivery(), requiresBaseDelivery: false, parentDelivery: null };
    assert.equal(demandService.isDemandDelivery(delivery, { globalConfig: { ...globalConfig, enabled: false } }), false);
    assert.equal(demandService.isDemandDelivery({ ...delivery, cancelRequestedAt: new Date() }, { globalConfig }), false);
});

test('analysis result rendering is per delivery and one bad template does not poison the shared job', async () => {
    const updates = [];
    const deliveries = [
        {
            ...demandDelivery(),
            id: 10,
            batchId: 50,
            robotId: '1',
            messageType: 'analysis',
            status: 'waiting_analysis',
            templateSnapshot: DEFAULT_ANALYSIS_MESSAGE_TEMPLATE,
            parentDelivery: { id: 1, status: 'sent' },
            async update(values) {
                updates.push({ id: this.id, values });
                Object.assign(this, values);
            },
        },
        {
            ...demandDelivery({ robotId: '2' }),
            id: 11,
            batchId: 50,
            robotId: '2',
            messageType: 'analysis',
            status: 'waiting_analysis',
            templateSnapshot: '坏模板 {{businessLine}}',
            parentDelivery: { id: 2, status: 'sent' },
            async update(values) {
                updates.push({ id: this.id, values });
                Object.assign(this, values);
            },
        },
    ];
    const job = {
        id: 7,
        batchId: 50,
        status: 'succeeded',
        resultJson: {
            sourceEmailCount: 16,
            analysisCoverage: '16/16',
            analysisConclusion: '高度集中',
            dominantIssue: '登录问题',
            dominantCount: 13,
            dominantShare: '81.3%',
            issueBreakdown: '登录问题 13；退款问题 3',
        },
        batch: {
            businessLine: 'GAMMA',
            eventCount: 16,
            windowStartedAt: new Date('2026-09-07T08:00:00.000Z'),
            windowClosedAt: new Date('2026-09-07T09:00:00.000Z'),
        },
    };

    const result = await renderer.renderAnalysisDeliveries({
        sequelize: {},
        globalConfig: { enabled: true, activationEpoch: '3' },
        job,
        deliveries,
        now: () => new Date('2026-09-07T09:10:00.000Z'),
    });

    assert.deepEqual(result, { rendered: 1, failed: 1, skipped: 0 });
    assert.equal(deliveries[0].status, 'queued');
    assert.match(deliveries[0].messageText, /登录问题/);
    assert.equal(deliveries[1].status, 'failed');
    assert.equal(deliveries[1].lastErrorCode, 'BOT_NOTIFICATION_TEMPLATE_REQUIRED_VARIABLE');
    assert.equal(job.status, 'succeeded');
    assert.deepEqual(updates.map(update => update.id), [10, 11]);
});

test('cancellation locks shared jobs before deliveries and only cancels a job when no valid demand remains', async () => {
    const order = [];
    const job = {
        id: 8,
        leaseToken: null,
        status: 'queued',
        async update(values) {
            order.push(`job-update-${this.id}`);
            Object.assign(this, values);
        },
    };
    const delivery = {
        id: 20,
        analysisJobId: 8,
        status: 'waiting_analysis',
        async update(values) {
            order.push(`delivery-update-${this.id}`);
            Object.assign(this, values);
        },
    };
    const models = {
        BotNotificationAnalysisJob: {
            async findAll() {
                order.push('job-lock');
                return [job];
            },
        },
        BotNotificationDelivery: {
            async findAll(options) {
                if (options?.purpose === 'demand-owner-lock') {
                    return [{ id: 21 }];
                }
                if (options?.purpose === 'demand-hydrate') {
                    return [demandDelivery({ id: 21, robotId: '2', parentStatus: 'sent' })];
                }
                order.push('delivery-lock');
                return [delivery];
            },
        },
    };

    const result = await cancellationService.cancelDeliveries({
        models,
        robotId: '1',
        reason: 'robot_deleted',
        now: new Date('2026-09-07T09:00:00.000Z'),
    });

    assert.equal(result.cancelledDeliveryCount, 1);
    assert.equal(delivery.status, 'cancelled');
    assert.equal(job.status, 'queued');
    assert.deepEqual(order, ['job-lock', 'delivery-lock', 'delivery-update-20']);
});

test('publication queries include independent consumers and share one result with normal robots', async () => {
    const makeDelivery = (id, overrides = {}) => ({
        ...demandDelivery({ id, robotId: String(id) }),
        batchId: 50,
        messageType: 'analysis',
        analysisJobId: 7,
        templateSnapshot: DEFAULT_ANALYSIS_MESSAGE_TEMPLATE,
        async update(values) { Object.assign(this, values); },
        ...overrides,
    });
    const independent = makeDelivery(1, { requiresBaseDelivery: false, parentDelivery: null, parentDeliveryId: null, parentMessageType: null });
    const normal = makeDelivery(2, { requiresBaseDelivery: true });
    const missingParent = makeDelivery(3, { requiresBaseDelivery: true, parentDelivery: null });
    const unknownParent = makeDelivery(4, { parentDelivery: { status: 'unknown' } });
    const stale = makeDelivery(5, { requiresBaseDelivery: false, parentDelivery: null, credentialVersion: 'stale' });
    const deliveries = [independent, normal, missingParent, unknownParent, stale];
    const calls = [];
    const job = {
        id: 7, batchId: 50, status: 'succeeded',
        batch: { businessLine: 'TEST', eventCount: 2, windowStartedAt: new Date('2026-09-07T08:00:00Z'), windowClosedAt: new Date('2026-09-07T09:00:00Z') },
        resultJson: {
            sourceEmailCount: 2, analyzedEmailCount: 2, lowConfidenceCount: 0,
            analysisCoverage: '2/2', analysisConclusion: '全部同类',
            dominantIssue: '登录问题', dominantCount: 2, dominantShare: '100%', issueBreakdown: '登录问题 2',
        },
    };
    const resultSnapshot = JSON.stringify(job.resultJson);
    const result = await renderer.renderAnalysisDeliveries({
        job,
        sequelize: { transaction: async callback => callback({ LOCK: { UPDATE: 'UPDATE' } }) },
        models: {
            BotNotificationConfig: { findByPk: async () => ({ enabled: true, activationEpoch: '3' }) },
            BotNotificationDelivery: {
                async findAll(options) {
                    calls.push(options);
                    return deliveries;
                },
            },
        },
        now: () => new Date('2026-09-07T09:01:00Z'),
    });
    assert.deepEqual(result, { rendered: 2, failed: 0, skipped: 3 });
    assert.equal(independent.status, 'queued');
    assert.equal(normal.status, 'queued');
    assert.equal(independent.messageText, normal.messageText);
    assert.equal(missingParent.status, 'waiting_analysis');
    assert.equal(unknownParent.status, 'waiting_analysis');
    assert.equal(stale.status, 'waiting_analysis');
    assert.equal(JSON.stringify(job.resultJson), resultSnapshot);
    assert.equal(calls[0].purpose, 'demand-owner-lock');
    assert.equal(calls[0].lock.level, 'UPDATE');
    assert.equal(calls[1].include.find(include => include.as === 'parentDelivery').required, false);
});

test('renderer never infers independence from a missing required parent', async () => {
    for (const requiresBaseDelivery of [true, undefined, null, 'false']) {
        const result = await renderer._internal.renderOneDelivery({
            delivery: { requiresBaseDelivery, parentDelivery: null, update: async () => assert.fail('must not render') },
        });
        assert.equal(result, 'skipped');
    }
});
