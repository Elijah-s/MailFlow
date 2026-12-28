const test = require('node:test');
const assert = require('node:assert/strict');

const {
    createRecipientFanout,
    filterEligibleRecipients,
    loadEffectiveRecipients,
    _internal,
} = require('../services/botNotification/recipientService');
const { DEFAULT_ANALYSIS_MESSAGE_TEMPLATE } = require('../services/botNotification/messageTemplate');

function recipient(overrides = {}) {
    const scope = overrides.scope || { mode: 'all', accountIds: [] };
    return {
        robot: {
            id: overrides.robotId || '1',
            name: overrides.name || `robot-${overrides.robotId || '1'}`,
            note: overrides.note || null,
            enabled: overrides.enabled !== false,
            aiEnabled: overrides.aiEnabled !== false,
            activationEpoch: overrides.activationEpoch || '7',
            analysisEpoch: overrides.analysisEpoch || '3',
            credentialVersion: overrides.credentialVersion || '2',
            eligibleFromWindow: overrides.eligibleFromWindow || new Date('2026-09-07T08:00:00.000Z'),
            analysisEligibleFromWindow: overrides.analysisEligibleFromWindow || new Date('2026-09-07T08:00:00.000Z'),
            deletedAt: overrides.deletedAt || null,
        },
        version: {
            id: overrides.versionId || String(Number(overrides.robotId || 1) * 10),
            robotId: overrides.robotId || '1',
            configVersion: overrides.configVersion || '11',
            activationEpoch: overrides.activationEpoch || '7',
            scopeMode: scope.mode,
            baseEnabled: overrides.baseEnabled !== false,
            accounts: (scope.accountIds || []).map(accountId => ({ accountId })),
            baseTemplate: overrides.baseTemplate || '基础 {{businessLine}} {{count}} {{windowStart}} {{windowEnd}}',
            analysisTemplate: overrides.analysisTemplate || DEFAULT_ANALYSIS_MESSAGE_TEMPLATE,
            threshold: overrides.threshold || 15,
            primaryProviderId: overrides.primaryProviderId || 'provider-a',
            primaryModel: overrides.primaryModel || 'model-a',
            fallbackProviderId: overrides.fallbackProviderId || null,
            fallbackModel: overrides.fallbackModel || null,
            migrationOnly: overrides.migrationOnly === true,
        },
    };
}

test('fanout creates one sealed batch with one base delivery per matching robot and one shared policy job', async () => {
    const createdDeliveries = [];
    const createdJobs = [];
    const jobByPolicy = new Map();
    const models = {
        BotNotificationDelivery: {
            async create(values) {
                const row = { id: createdDeliveries.length + 100, ...values };
                createdDeliveries.push(row);
                return row;
            },
        },
        BotNotificationAnalysisJob: {
            async findOrCreate({ where, defaults }) {
                const key = `${where.batchId}:${where.analysisPolicyHash}`;
                if (!jobByPolicy.has(key)) {
                    const row = { id: createdJobs.length + 200, ...where, ...defaults };
                    createdJobs.push(row);
                    jobByPolicy.set(key, row);
                    return [row, true];
                }
                return [jobByPolicy.get(key), false];
            },
        },
    };

    const result = await createRecipientFanout({
        models,
        batch: {
            id: 50,
            accountId: 7,
            businessLine: 'GAMMA',
            activationEpoch: '9',
            eventCount: 16,
            windowStartedAt: new Date('2026-09-07T08:00:00.000Z'),
            windowClosedAt: new Date('2026-09-07T09:00:00.000Z'),
        },
        events: Array.from({ length: 16 }, (_, index) => ({ id: index + 1, emailId: index + 1000 })),
        globalConfig: { activationEpoch: '9', eligibleFromWindow: new Date('2026-09-07T08:00:00.000Z') },
        recipients: [
            recipient({ robotId: '1', threshold: 15, analysisTemplate: DEFAULT_ANALYSIS_MESSAGE_TEMPLATE }),
            recipient({ robotId: '2', threshold: 8, analysisTemplate: `${DEFAULT_ANALYSIS_MESSAGE_TEMPLATE}\n机器人二` }),
            recipient({ robotId: '3', scope: { mode: 'selected', accountIds: [8] } }),
        ],
        buildAnalysisPolicy: () => ({
            analysisPolicyHash: 'shared-policy',
            primaryProviderId: 'provider-a',
            primaryModel: 'model-a',
            fallbackProviderId: null,
            fallbackModel: null,
            promptVersion: 'prompt-v2',
            schemaVersion: 'schema-v2',
        }),
    });

    assert.equal(result.recipientCount, 2);
    assert.equal(result.baseDeliveryCount, 2);
    assert.equal(result.analysisDeliveryCount, 2);
    assert.equal(createdJobs.length, 1);
    assert.equal(createdJobs[0].analysisPolicyHash, 'shared-policy');
    assert.deepEqual(createdDeliveries.map(row => [row.robotId, row.messageType, row.status]), [
        ['1', 'base', 'queued'],
        ['2', 'base', 'queued'],
        ['1', 'analysis', 'waiting_analysis'],
        ['2', 'analysis', 'waiting_analysis'],
    ]);
    assert.equal(createdDeliveries[2].parentDeliveryId, createdDeliveries[0].id);
    assert.equal(createdDeliveries[3].parentDeliveryId, createdDeliveries[1].id);
});

test('base template render failure creates a failed delivery and does not block other robots', async () => {
    const deliveries = [];
    const result = await createRecipientFanout({
        models: {
            BotNotificationDelivery: {
                async create(values) {
                    const row = { id: deliveries.length + 1, ...values };
                    deliveries.push(row);
                    return row;
                },
            },
            BotNotificationAnalysisJob: { async findOrCreate() { throw new Error('analysis should not run'); } },
        },
        batch: {
            id: 51,
            accountId: 7,
            businessLine: 'GAMMA',
            eventCount: 2,
            windowStartedAt: new Date('2026-09-07T08:00:00.000Z'),
            windowClosedAt: new Date('2026-09-07T09:00:00.000Z'),
        },
        events: [{ id: 1, emailId: 100 }, { id: 2, emailId: 101 }],
        recipients: [
            recipient({ robotId: '1', baseTemplate: '缺少必填 {{businessLine}}' }),
            recipient({ robotId: '2', aiEnabled: false }),
        ],
        globalConfig: { activationEpoch: '9', eligibleFromWindow: new Date('2026-09-07T08:00:00.000Z') },
    });

    assert.equal(result.baseDeliveryCount, 2);
    assert.equal(result.renderFailureCount, 1);
    assert.equal(deliveries[0].status, 'failed');
    assert.equal(deliveries[0].lastErrorCode, 'BOT_NOTIFICATION_TEMPLATE_REQUIRED_VARIABLE');
    assert.equal(deliveries[1].status, 'queued');
    assert.match(deliveries[1].messageText, /^基础 GAMMA 2/);
});

test('recipient eligibility uses the window-effective version and all/selected account scope', () => {
    const windowStartedAt = new Date('2026-09-07T08:00:00.000Z');
    const selected = filterEligibleRecipients({
        recipients: [
            recipient({ robotId: '1', scope: { mode: 'all', accountIds: [] } }),
            recipient({ robotId: '2', scope: { mode: 'selected', accountIds: [7] } }),
            recipient({ robotId: '3', scope: { mode: 'selected', accountIds: [8] } }),
            recipient({ robotId: '4', eligibleFromWindow: new Date('2026-09-07T09:00:00.000Z') }),
            recipient({ robotId: '5', enabled: false }),
            {
                robot: {
                    id: '6',
                    name: 'robot-6',
                    enabled: true,
                    aiEnabled: false,
                    activationEpoch: '7',
                    credentialVersion: '2',
                    eligibleFromWindow: windowStartedAt,
                    deletedAt: null,
                },
                version: {
                    id: '60',
                    robotId: '6',
                    activationEpoch: '7',
                    scopeMode: 'selected',
                    accounts: [{ accountId: 7 }],
                    migrationOnly: false,
                    baseTemplate: '基础 {{businessLine}} {{count}} {{windowStart}} {{windowEnd}}',
                },
            },
            recipient({ robotId: '7', scope: { mode: 'all', accountIds: [] }, versionId: '70', migrationOnly: true }),
        ],
        accountId: 7,
        windowStartedAt,
        globalConfig: { activationEpoch: '9', eligibleFromWindow: windowStartedAt },
    });

    assert.deepEqual(selected.map(item => item.robot.id), ['1', '2', '6']);
    assert.equal(_internal.scopeCoversAccount({ scopeMode: 'selected', accounts: [{ accountId: 7 }] }, 7), true);
});

test('recipient account scope follows the version-account mapping contract only', () => {
    assert.equal(_internal.scopeCoversAccount({ scopeMode: 'selected', accounts: [{ accountId: 7 }] }, 7), true);
    assert.equal(_internal.scopeCoversAccount({ scopeMode: 'all', accounts: [{ accountId: 8 }] }, 7), true);
    assert.equal(_internal.scopeCoversAccount({ scopeMode: 'selected', accounts: [{ id: 7 }] }, 7), false);
    assert.equal(_internal.scopeCoversAccount({ scope: { mode: 'selected', accountIds: [7] } }, 7), false);
    assert.equal(_internal.scopeCoversAccount({ scopeMode: 'selected', accountIds: [7] }, 7), false);
});

test('recipient eligibility fails closed when snapshotted routing versions are missing', () => {
    const windowStartedAt = new Date('2026-09-07T08:00:00.000Z');
    const selected = filterEligibleRecipients({
        recipients: [
            recipient({ robotId: '1' }),
            {
                robot: {
                    id: '2',
                    name: 'robot-2',
                    enabled: true,
                    aiEnabled: true,
                    activationEpoch: null,
                    analysisEpoch: '3',
                    credentialVersion: '2',
                    eligibleFromWindow: windowStartedAt,
                    analysisEligibleFromWindow: windowStartedAt,
                    deletedAt: null,
                },
                version: {
                    id: '20',
                    robotId: '2',
                    activationEpoch: '7',
                    scopeMode: 'all',
                    migrationOnly: false,
                    baseTemplate: '基础 {{businessLine}} {{count}} {{windowStart}} {{windowEnd}}',
                },
            },
            {
                robot: {
                    id: '3',
                    name: 'robot-3',
                    enabled: true,
                    aiEnabled: true,
                    activationEpoch: '7',
                    analysisEpoch: '3',
                    credentialVersion: null,
                    eligibleFromWindow: windowStartedAt,
                    analysisEligibleFromWindow: windowStartedAt,
                    deletedAt: null,
                },
                version: {
                    id: '30',
                    robotId: '3',
                    activationEpoch: '7',
                    scopeMode: 'all',
                    migrationOnly: false,
                    baseTemplate: '基础 {{businessLine}} {{count}} {{windowStart}} {{windowEnd}}',
                },
            },
        ],
        accountId: 7,
        windowStartedAt,
        globalConfig: { eligibleFromWindow: windowStartedAt },
    });

    assert.deepEqual(selected.map(item => item.robot.id), ['1']);
});

test('effective recipient query locks version owner rows before hydrating nullable account mappings', async () => {
    const calls = [];
    const windowStartedAt = new Date('2026-09-07T08:00:00.000Z');
    const models = {
        BotNotificationRobot: {
            async findAll(options) {
                calls.push({ model: 'robot', options });
                return [{
                    id: '1',
                    name: '运营群',
                    enabled: true,
                    aiEnabled: true,
                    activationEpoch: '7',
                    analysisEpoch: '2',
                    credentialVersion: '4',
                    eligibleFromWindow: windowStartedAt,
                    analysisEligibleFromWindow: windowStartedAt,
                    deletedAt: null,
                }];
            },
        },
        BotNotificationRobotVersion: {
            async findOne(options) {
                calls.push({ model: 'version', options });
                return {
                    id: '10',
                    robotId: '1',
                    configVersion: '3',
                    activationEpoch: '7',
                    effectiveFromWindow: windowStartedAt,
                    scopeMode: 'selected',
                    migrationOnly: false,
                    baseTemplate: '基础 {{businessLine}} {{count}} {{windowStart}} {{windowEnd}}',
                    analysisTemplate: DEFAULT_ANALYSIS_MESSAGE_TEMPLATE,
                    threshold: 15,
                };
            },
        },
        BotNotificationRobotVersionAccount: {
            async findAll(options) {
                calls.push({ model: 'accounts', options });
                return [{ versionId: '10', accountId: 7 }];
            },
        },
    };

    const result = await loadEffectiveRecipients({
        models,
        transaction: { LOCK: { SHARE: 'SHARE' } },
        accountId: 7,
        windowStartedAt,
        globalConfig: { eligibleFromWindow: windowStartedAt },
    });

    assert.deepEqual(result.map(item => item.robot.id), ['1']);
    const versionCall = calls.find(call => call.model === 'version');
    const accountCall = calls.find(call => call.model === 'accounts');
    assert.equal(versionCall.options.include, undefined);
    assert.deepEqual(versionCall.options.lock, { level: 'SHARE', of: models.BotNotificationRobotVersion });
    assert.equal(accountCall.options.where.versionId, '10');
    assert.equal(accountCall.options.lock, undefined);
});

test('analysis-only fanout creates zero bases and uses the strict threshold boundary', async () => {
    for (const count of [14, 15, 16]) {
        const deliveries = [];
        const jobs = [];
        const result = await createRecipientFanout({
            models: {
                BotNotificationDelivery: {
                    async create(values) {
                        const row = { id: deliveries.length + 1, ...values };
                        deliveries.push(row);
                        return row;
                    },
                },
                BotNotificationAnalysisJob: {
                    async create(values) {
                        const row = { id: 50, ...values };
                        jobs.push(row);
                        return row;
                    },
                },
            },
            batch: {
                id: 1, accountId: 7, businessLine: 'TEST', activationEpoch: '9',
                windowStartedAt: new Date('2026-09-07T08:00:00Z'),
            },
            events: Array.from({ length: count }, (_, id) => ({ id })),
            recipients: [recipient({ baseEnabled: false, baseTemplate: 'invalid unused template' })],
            buildAnalysisPolicy: () => ({ analysisPolicyHash: 'shared' }),
        });
        assert.equal(result.baseDeliveryCount, 0);
        assert.equal(result.renderFailureCount, 0);
        assert.equal(result.analysisDeliveryCount, count > 15 ? 1 : 0);
        assert.equal(jobs.length, count > 15 ? 1 : 0);
        for (const delivery of deliveries) {
            assert.equal(delivery.messageType, 'analysis');
            assert.equal(delivery.requiresBaseDelivery, false);
            assert.equal(delivery.parentDeliveryId, null);
            assert.equal(delivery.parentMessageType, null);
        }
    }
});

test('normal and analysis-only robots share one policy job and retain explicit parent modes', async () => {
    const deliveries = [];
    const jobs = [];
    const normal = recipient({ robotId: '2' });
    delete normal.version.baseEnabled;
    const result = await createRecipientFanout({
        models: {
            BotNotificationDelivery: {
                async create(values) {
                    const row = { id: deliveries.length + 1, ...values };
                    deliveries.push(row);
                    return row;
                },
            },
            BotNotificationAnalysisJob: {
                async create(values) {
                    const row = { id: 50, ...values };
                    jobs.push(row);
                    return row;
                },
            },
        },
        batch: {
            id: 1, accountId: 7, businessLine: 'TEST', activationEpoch: '9',
            windowStartedAt: new Date('2026-09-07T08:00:00Z'),
        },
        events: Array.from({ length: 16 }, (_, id) => ({ id })),
        recipients: [recipient({ baseEnabled: false }), normal],
        buildAnalysisPolicy: () => ({ analysisPolicyHash: 'shared' }),
    });
    assert.equal(result.baseDeliveryCount, 1);
    assert.equal(result.analysisDeliveryCount, 2);
    assert.equal(jobs.length, 1);
    const independent = result.analysisDeliveries.find(row => row.robotId === '1');
    const dependent = result.analysisDeliveries.find(row => row.robotId === '2');
    assert.equal(independent.requiresBaseDelivery, false);
    assert.equal(independent.parentDeliveryId, null);
    assert.equal(dependent.requiresBaseDelivery, true);
    assert.equal(dependent.parentDeliveryId, result.baseDeliveries[0].id);
    assert.equal(dependent.parentMessageType, 'base');
    assert.equal(independent.analysisJobId, dependent.analysisJobId);
});
