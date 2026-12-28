const test = require('node:test');
const assert = require('node:assert/strict');
const { Op } = require('sequelize');

const {
    DEFAULT_ANALYSIS_MESSAGE_TEMPLATE,
    DEFAULT_MESSAGE_TEMPLATE,
} = require('../services/botNotification/messageTemplate');
const {
    createRobot,
    deleteRobot,
    getRobot,
    serializeVersion,
    updateRobot,
} = require('../services/botNotification/robotService');
const { encryptCredential } = require('../services/botNotification/credentials');

function payload(overrides = {}) {
    return {
        name: '运营通知',
        note: '运营群',
        scope: { mode: 'selected', accountIds: [11] },
        message: { bodyTemplate: DEFAULT_MESSAGE_TEMPLATE },
        analysis: {
            enabled: false,
            threshold: 15,
            primary: { providerId: null, model: null },
            fallback: { providerId: null, model: null },
            messageTemplate: DEFAULT_ANALYSIS_MESSAGE_TEMPLATE,
        },
        ...overrides,
    };
}

function row(values) {
    return {
        ...values,
        get() { return this; },
        toJSON() { return { ...this }; },
        async update(next) {
            Object.assign(this, next);
            return this;
        },
    };
}

function createDeps(overrides = {}) {
    const calls = [];
    const versions = [...(overrides.versions || (overrides.robot ? [row({
        id: '200', robotId: overrides.robot.id, configVersion: overrides.robot.configVersion,
        activationEpoch: overrides.robot.activationEpoch, effectiveFromWindow: new Date('2026-09-07T09:00:00Z'),
        scopeMode: 'selected', accounts: [{ accountId: 11 }], baseEnabled: true,
        baseTemplate: DEFAULT_MESSAGE_TEMPLATE, analysisTemplate: DEFAULT_ANALYSIS_MESSAGE_TEMPLATE, threshold: 15,
    })] : []))];
    const versionAccounts = [];
    const audits = [];
    let robot = overrides.robot || null;
    const duplicateWebhook = overrides.duplicateWebhook || null;
    const replayRobot = overrides.replayRobot || null;

    const models = {
        BotNotificationRobot: {
            findOne: async (options) => {
                calls.push(['robot.findOne', options.where]);
                if (options.where?.createRequestId) return replayRobot;
                if (options.where?.webhookFingerprint) return duplicateWebhook;
                return null;
            },
            findByPk: async (id) => {
                calls.push(['robot.findByPk', id]);
                return String(robot?.id) === String(id) ? robot : null;
            },
            create: async (values) => {
                calls.push(['robot.create', values]);
                robot = row({ id: '101', createdAt: values.updatedAt, updatedAt: values.updatedAt, ...values });
                return robot;
            },
        },
        BotNotificationRobotVersion: {
            create: async (values) => {
                calls.push(['version.create', values]);
                const created = row({ id: String(201 + versions.length), ...values });
                versions.push(created);
                return created;
            },
            findOne: async () => versions.at(-1) || null,
        },
        BotNotificationRobotVersionAccount: {
            bulkCreate: async (rows) => {
                calls.push(['versionAccounts.bulkCreate', rows]);
                versionAccounts.push(...rows);
                return rows;
            },
        },
        BotNotificationBatch: {},
        BotNotificationAnalysisJob: {},
        BotNotificationDelivery: { findOne: async () => null },
        BotNotificationTest: { findOne: async () => null },
        MailAccount: {
            findAll: async () => [{ id: 11, externalCode: 'GAMMA', email: 'gamma@example.com', isActive: true, removedAt: null }],
        },
        AuditLog: {
            create: async (values) => {
                audits.push(values);
                return values;
            },
        },
    };
    const transaction = { id: 'tx', LOCK: { UPDATE: 'UPDATE', SHARE: 'SHARE' } };
    const sequelize = { transaction: async callback => callback(transaction) };
    const gate = {
        acquired: true,
        signal: new AbortController().signal,
        assertHeld: () => {},
        release: async () => calls.push(['gate.release']),
    };

    return {
        calls,
        versionAccounts,
        audits,
        get robot() { return robot; },
        deps: {
            models,
            sequelize,
            acquireGate: async (options) => {
                calls.push(['gate.acquire', options]);
                return gate;
            },
            activationGuard: async () => calls.push(['activationGuard']),
            getAiConfig: async () => ({ providers: [{ id: 'provider-a', isActive: true, apiKey: 'key', models: ['model-a'] }] }),
            cancellationService: {
                cancelDeliveries: async (input) => {
                    calls.push(['cancelDeliveries', input]);
                    return { cancelledDeliveryCount: 3 };
                },
            },
            now: () => new Date('2026-09-07T10:30:00.000Z'),
        },
    };
}

test('createRobot persists a disabled draft with idempotency hash and no credential exposure', async () => {
    const fixture = createDeps();
    const result = await createRobot({
        idempotencyKey: '11111111-1111-4111-8111-111111111111',
        payload: payload({ scope: { mode: 'selected', accountIds: [] } }),
        userId: 7,
        requestId: 'req-1',
    }, fixture.deps);

    assert.equal(result.replayed, false);
    assert.equal(result.robot.id, '101');
    assert.equal(result.robot.enabled, false);
    assert.equal(result.robot.configVersion, '1');
    assert.equal(result.robot.eligibleFromWindow, '2026-09-07T11:00:00.000Z');
    assert.equal(result.robot.testCooldownUntil, null);
    assert.equal(result.robot.webhook.configured, false);
    assert.equal(result.robot.credentialState, 'missing');
    assert.equal(fixture.versionAccounts.length, 0);
    assert.equal(fixture.audits[0].action, 'bot_notification.robot.create');
    assert.doesNotMatch(JSON.stringify(result.robot), /secret|token1234|gamma@example/);
});

test('createRobot uses database clock over app clock on Postgres', async () => {
    const fixture = createDeps();
    const dbNow = new Date('2026-09-07T09:30:00.000Z');
    const appNow = new Date('2026-09-07T10:30:00.000Z');
    const transaction = { id: 'tx-db-clock', LOCK: { UPDATE: 'UPDATE', SHARE: 'SHARE' } };
    const queries = [];
    fixture.deps.sequelize = {
        getDialect: () => 'postgres',
        query: async (sql, options) => {
            queries.push({ sql, options });
            return [[{ now: dbNow }]];
        },
        transaction: async callback => callback(transaction),
    };
    fixture.deps.now = () => appNow;

    const result = await createRobot({
        idempotencyKey: '33333333-3333-4333-8333-333333333333',
        payload: payload({ scope: { mode: 'selected', accountIds: [] } }),
        userId: 7,
    }, fixture.deps);

    assert.equal(queries[0].sql, 'SELECT clock_timestamp() AS "now"');
    assert.equal(queries[0].options.transaction, transaction);
    assert.equal(fixture.robot.createdAt, dbNow);
    assert.equal(fixture.robot.updatedAt, dbNow);
    assert.equal(result.robot.eligibleFromWindow, '2026-09-07T10:00:00.000Z');
    assert.equal(result.robot.savedVersion.effectiveFromWindow, '2026-09-07T10:00:00.000Z');
});

test('createRobot replays the same Idempotency-Key and rejects a different payload', async () => {
    const replay = row({
        id: '101',
        name: '运营通知',
        note: '运营群',
        enabled: false,
        aiEnabled: false,
        configVersion: '1',
        activationEpoch: '0',
        analysisEpoch: '0',
        credentialVersion: '0',
        eligibleFromWindow: new Date('2026-09-07T11:00:00.000Z'),
        analysisEligibleFromWindow: new Date('2026-09-07T11:00:00.000Z'),
        createRequestHash: 'will-be-replaced',
        updatedAt: new Date('2026-09-07T10:30:00.000Z'),
        deletedAt: null,
    });
    const first = createDeps({ replayRobot: replay });
    const normalized = require('../services/botNotification/robotContract')
        .normalizeRobotPayload(payload(), { creating: true });
    replay.createRequestHash = normalized.requestHash;

    const result = await createRobot({
        idempotencyKey: '11111111-1111-4111-8111-111111111111',
        payload: payload(),
        userId: 7,
    }, first.deps);
    assert.equal(result.replayed, true);
    assert.equal(first.calls.some(call => call[0] === 'robot.create'), false);

    const second = createDeps({ replayRobot: replay });
    await assert.rejects(
        () => createRobot({
            idempotencyKey: '11111111-1111-4111-8111-111111111111',
            payload: payload({ name: '另一个通知' }),
            userId: 7,
        }, second.deps),
        error => error.code === 'ROBOT_IDEMPOTENCY_CONFLICT',
    );
});

test('createRobot replays a database idempotency race and maps database webhook races', async () => {
    const replay = row({
        id: '101',
        name: '运营通知',
        note: '运营群',
        enabled: false,
        aiEnabled: false,
        configVersion: '1',
        activationEpoch: '0',
        analysisEpoch: '0',
        credentialVersion: '0',
        eligibleFromWindow: new Date('2026-09-07T11:00:00.000Z'),
        analysisEligibleFromWindow: new Date('2026-09-07T11:00:00.000Z'),
        updatedAt: new Date('2026-09-07T10:30:00.000Z'),
        deletedAt: null,
    });
    replay.createRequestHash = require('../services/botNotification/robotContract')
        .normalizeRobotPayload(payload(), { creating: true }).requestHash;
    let precheck = true;
    const fixture = createDeps({ replayRobot: replay });
    fixture.deps.models.BotNotificationRobot.findOne = async (options) => {
        fixture.calls.push(['robot.findOne', options.where]);
        if (options.where?.createRequestId && precheck) {
            precheck = false;
            return null;
        }
        if (options.where?.createRequestId) return replay;
        return null;
    };
    fixture.deps.models.BotNotificationRobot.create = async () => {
        const error = new Error('duplicate key');
        error.name = 'SequelizeUniqueConstraintError';
        error.fields = { createRequestId: '11111111-1111-4111-8111-111111111111' };
        throw error;
    };

    const result = await createRobot({
        idempotencyKey: '11111111-1111-4111-8111-111111111111',
        payload: payload(),
        userId: 7,
    }, fixture.deps);

    assert.equal(result.replayed, true);
    assert.equal(result.robot.id, '101');

    const duplicate = createDeps();
    duplicate.deps.models.BotNotificationRobot.create = async () => {
        const error = new Error('duplicate webhook');
        error.name = 'SequelizeUniqueConstraintError';
        error.fields = { webhookFingerprint: 'fingerprint' };
        throw error;
    };
    await assert.rejects(
        () => createRobot({
            idempotencyKey: '22222222-2222-4222-8222-222222222222',
            payload: payload({
                webhookUrl: 'https://hooks.example.com/webhook/token1234',
                signingSecret: 'secret',
            }),
            userId: 7,
        }, duplicate.deps),
        error => error.code === 'ROBOT_WEBHOOK_DUPLICATE',
    );
});

test('createRobot rejects an existing non-deleted webhook fingerprint before writing', async () => {
    const fixture = createDeps({ duplicateWebhook: row({ id: '202', deletedAt: null }) });

    await assert.rejects(
        () => createRobot({
            idempotencyKey: '11111111-1111-4111-8111-111111111111',
            payload: payload({
                webhookUrl: 'https://hooks.example.com/webhook/token1234',
                signingSecret: 'secret',
            }),
            userId: 7,
        }, fixture.deps),
        error => error.code === 'ROBOT_WEBHOOK_DUPLICATE',
    );
    assert.equal(fixture.calls.some(call => call[0] === 'robot.create'), false);
});

test('getRobot loads non-migration saved and active versions through the accounts alias', async () => {
    const robot = row({
        id: '101',
        name: '运营通知',
        note: '运营群',
        enabled: true,
        aiEnabled: true,
        configVersion: '5',
        activationEpoch: '3',
        analysisEpoch: '3',
        credentialVersion: '2',
        eligibleFromWindow: new Date('2026-09-07T09:00:00.000Z'),
        analysisEligibleFromWindow: new Date('2026-09-07T09:00:00.000Z'),
        testCooldownUntil: new Date('2026-09-07T10:45:00.000Z'),
        webhookUrlEncrypted: null,
        signingSecretEncrypted: null,
        updatedAt: new Date('2026-09-07T10:00:00.000Z'),
        deletedAt: null,
    });
    const findCalls = [];
    const deliveryFindCalls = [];
    const saved = {
        id: '205',
        robotId: '101',
        configVersion: '5',
        activationEpoch: '3',
        effectiveFromWindow: new Date('2026-09-07T11:00:00.000Z'),
        scopeMode: 'selected',
        accounts: [{ accountId: 11 }],
        baseTemplate: DEFAULT_MESSAGE_TEMPLATE,
        analysisTemplate: DEFAULT_ANALYSIS_MESSAGE_TEMPLATE,
        threshold: 15,
        primaryProviderId: 'provider-a',
        primaryModel: 'model-a',
        fallbackProviderId: null,
        fallbackModel: null,
    };
    const active = { ...saved, id: '204', configVersion: '4', accounts: [{ accountId: 12 }], effectiveFromWindow: new Date('2026-09-07T09:00:00.000Z') };
    const lastDelivery = {
        id: '301',
        batchId: '401',
        robotId: '101',
        robotName: '运营通知',
        groupNote: '运营群',
        batch: {
            accountId: 11,
            businessLine: 'GAMMA',
            windowStartedAt: new Date('2026-09-07T09:00:00.000Z'),
            windowClosedAt: new Date('2026-09-07T10:00:00.000Z'),
        },
        messageType: 'analysis',
        status: 'sent',
        attempts: 1,
        maxAttempts: 5,
        nextRunAt: null,
        createdAt: new Date('2026-09-07T10:01:00.000Z'),
        updatedAt: new Date('2026-09-07T10:02:00.000Z'),
        sentAt: new Date('2026-09-07T10:02:00.000Z'),
        lastHttpStatus: 200,
        lastProviderCode: 200,
        lastErrorCode: null,
        lastProviderInfo: 'ok https://hooks.example.com/webhook/token1234 secret=raw',
        analysisJob: {
            id: '501',
            status: 'succeeded',
            progressPhase: 'reduce',
            nextWorkIndex: 2,
            sourceEmailCount: 17,
            analyzedEmailCount: 17,
            modelUsed: 'model-a',
            providerUsed: 'provider-a',
            progressUpdatedAt: new Date('2026-09-07T10:01:30.000Z'),
            lastErrorCode: null,
        },
        messageText: 'must not be returned',
    };
    const result = await getRobot('101', {
        models: {
            BotNotificationRobot: { findByPk: async () => robot },
            BotNotificationRobotVersion: {
                findOne: async (options) => {
                    findCalls.push(options);
                    return options.where.configVersion ? saved : active;
                },
            },
            BotNotificationRobotVersionAccount: {},
            BotNotificationBatch: {},
            BotNotificationAnalysisJob: {},
            BotNotificationDelivery: {
                findOne: async (options) => {
                    deliveryFindCalls.push(options);
                    return lastDelivery;
                },
            },
            BotNotificationTest: { findOne: async () => null },
        },
        sequelize: {},
        now: () => new Date('2026-09-07T10:30:00.000Z'),
    });

    assert.equal(findCalls[0].where.migrationOnly, false);
    assert.equal(findCalls[1].where.migrationOnly, false);
    assert.equal(findCalls[0].include[0].as, 'accounts');
    assert.equal(result.savedVersion.id, '205');
    assert.deepEqual(result.savedVersion.scope.accountIds, [11]);
    assert.equal(result.activeVersion.id, '204');
    assert.deepEqual(result.activeVersion.scope.accountIds, [12]);
    assert.equal(result.testCooldownUntil, '2026-09-07T10:45:00.000Z');
    assert.equal(deliveryFindCalls[0].include.find(item => item.as === 'batch').required, true);
    assert.equal(result.lastDelivery.id, '301');
    assert.equal(result.lastDelivery.accountId, 11);
    assert.equal(result.lastDelivery.businessLine, 'GAMMA');
    assert.equal(result.lastDelivery.messageType, 'analysis');
    assert.equal(result.lastDelivery.status, 'sent');
    assert.equal(result.lastDelivery.attempts, 1);
    assert.equal(result.lastDelivery.maxAttempts, 5);
    assert.equal(result.lastDelivery.analysis.id, '501');
    assert.equal(JSON.stringify(result.lastDelivery).includes('must not be returned'), false);
    assert.equal(result.lastDelivery.lastProviderInfo.includes('token1234'), false);
});

test('getRobot uses database clock when selecting the active version', async () => {
    const robot = row({
        id: '101',
        name: '运营通知',
        note: null,
        enabled: true,
        aiEnabled: false,
        configVersion: '5',
        activationEpoch: '3',
        analysisEpoch: '0',
        credentialVersion: '1',
        eligibleFromWindow: new Date('2026-09-07T09:00:00.000Z'),
        analysisEligibleFromWindow: new Date('2026-09-07T09:00:00.000Z'),
        webhookUrlEncrypted: null,
        signingSecretEncrypted: null,
        updatedAt: new Date('2026-09-07T10:00:00.000Z'),
        deletedAt: null,
    });
    const dbNow = new Date('2026-09-07T10:30:00.000Z');
    const appNow = new Date('2026-09-07T12:30:00.000Z');
    const activeAtValues = [];
    const saved = {
        id: '205',
        robotId: '101',
        configVersion: '5',
        activationEpoch: '3',
        effectiveFromWindow: new Date('2026-09-07T12:00:00.000Z'),
        scopeMode: 'selected',
        accounts: [{ accountId: 11 }],
        baseTemplate: DEFAULT_MESSAGE_TEMPLATE,
        analysisTemplate: DEFAULT_ANALYSIS_MESSAGE_TEMPLATE,
        threshold: 15,
    };
    const active = { ...saved, id: '204', configVersion: '4', effectiveFromWindow: new Date('2026-09-07T10:00:00.000Z') };

    const result = await getRobot('101', {
        models: {
            BotNotificationRobot: { findByPk: async () => robot },
            BotNotificationRobotVersion: {
                findOne: async (options) => {
                    if (options.where.configVersion) return saved;
                    activeAtValues.push(options.where.effectiveFromWindow[Op.lte]);
                    return active;
                },
            },
            BotNotificationRobotVersionAccount: {},
            BotNotificationBatch: {},
            BotNotificationAnalysisJob: {},
            BotNotificationDelivery: { findOne: async () => null },
            BotNotificationTest: { findOne: async () => null },
        },
        sequelize: {
            getDialect: () => 'postgres',
            query: async () => [[{ now: dbNow }]],
        },
        now: () => appNow,
    });

    assert.deepEqual(activeAtValues, [dbNow]);
    assert.equal(result.activeVersion.id, '204');
});

test('serializeVersion safely reports migration history nullable fields without relaxing normal validation', () => {
    const value = serializeVersion({
        id: '201',
        configVersion: '1',
        effectiveFromWindow: new Date('2026-09-07T09:00:00.000Z'),
        scopeMode: 'selected',
        accounts: [],
        migrationOnly: true,
        baseTemplate: null,
        analysisTemplate: null,
        threshold: null,
        primaryProviderId: null,
        primaryModel: null,
        fallbackProviderId: null,
        fallbackModel: null,
    });

    assert.equal(value.message.bodyTemplate, null);
    assert.equal(value.analysis.messageTemplate, null);
    assert.equal(value.analysis.threshold, null);

    assert.throws(
        () => serializeVersion({
            ...value,
            migrationOnly: false,
            baseTemplate: null,
            analysisTemplate: DEFAULT_ANALYSIS_MESSAGE_TEMPLATE,
            threshold: 15,
        }),
        error => error.code === 'BOT_NOTIFICATION_DATA_INTEGRITY_INVALID'
            && error.field === 'version.baseTemplate',
    );
});

test('updateRobot strips server-owned metadata before strict payload validation', async () => {
    const robot = row({
        id: '101',
        name: '运营通知',
        note: '运营群',
        enabled: false,
        aiEnabled: false,
        configVersion: '4',
        activationEpoch: '0',
        analysisEpoch: '0',
        credentialVersion: '0',
        eligibleFromWindow: new Date('2026-09-07T09:00:00.000Z'),
        analysisEligibleFromWindow: new Date('2026-09-07T09:00:00.000Z'),
        testCooldownUntil: null,
        webhookUrlEncrypted: null,
        signingSecretEncrypted: null,
        updatedAt: new Date('2026-09-07T10:00:00.000Z'),
        deletedAt: null,
    });
    const fixture = createDeps({ robot });

    const result = await updateRobot('101', {
        ...payload({ scope: { mode: 'selected', accountIds: [] }, enabled: false }),
        expectedConfigVersion: '4',
        userId: 100,
        requestId: 'server-req',
        lockTimeoutMs: 5,
    }, fixture.deps);

    assert.equal(result.configVersion, '5');
    assert.equal(fixture.calls.find(call => call[0] === 'gate.acquire')[1].waitMs, 5);
    assert.equal(fixture.audits.at(-1).userId, 100);
    assert.equal(fixture.audits.at(-1).details.requestId, 'server-req');

    await assert.rejects(
        () => updateRobot('101', {
            ...payload({ scope: { mode: 'selected', accountIds: [] }, enabled: false }),
            expectedConfigVersion: '5',
            hiddenClientField: true,
            userId: 100,
        }, fixture.deps),
        error => error.code === 'BOT_NOTIFICATION_CONFIG_INVALID',
    );
});

test('updateRobot ordinary save keeps robot lowerbounds while the saved version becomes effective on the next DB-clock window', async () => {
    const originalEligible = new Date('2026-09-07T09:00:00.000Z');
    const originalAnalysisEligible = new Date('2026-09-07T09:00:00.000Z');
    const robot = row({
        id: '101',
        name: '运营通知',
        note: '运营群',
        enabled: true,
        aiEnabled: true,
        configVersion: '4',
        activationEpoch: '2',
        analysisEpoch: '2',
        credentialVersion: '1',
        eligibleFromWindow: originalEligible,
        analysisEligibleFromWindow: originalAnalysisEligible,
        webhookUrlEncrypted: encryptCredential('https://hooks.example.com/webhook/token1234', 'webhookUrl'),
        signingSecretEncrypted: encryptCredential('secret', 'signingSecret'),
        webhookFingerprint: 'fingerprint',
        updatedAt: new Date('2026-09-07T10:00:00.000Z'),
        deletedAt: null,
    });
    const fixture = createDeps({ robot });
    const dbNow = new Date('2026-09-07T09:30:00.000Z');
    const appNow = new Date('2026-09-07T10:30:00.000Z');
    const transaction = { id: 'tx-db-clock', LOCK: { UPDATE: 'UPDATE', SHARE: 'SHARE' } };
    fixture.deps.sequelize = {
        getDialect: () => 'postgres',
        query: async () => [[{ now: dbNow }]],
        transaction: async callback => callback(transaction),
    };
    fixture.deps.now = () => appNow;

    const result = await updateRobot('101', {
        expectedConfigVersion: '4',
        ...payload({
            enabled: true,
            message: { bodyTemplate: `${DEFAULT_MESSAGE_TEMPLATE}\n普通保存` },
            analysis: {
                enabled: true,
                threshold: 42,
                primary: { providerId: 'provider-a', model: 'model-a' },
                fallback: { providerId: null, model: null },
                messageTemplate: DEFAULT_ANALYSIS_MESSAGE_TEMPLATE,
            },
        }),
    }, fixture.deps);

    assert.equal(robot.eligibleFromWindow, originalEligible);
    assert.equal(robot.analysisEligibleFromWindow, originalAnalysisEligible);
    assert.equal(robot.updatedAt, dbNow);
    assert.equal(robot.activationEpoch, '2');
    assert.equal(robot.analysisEpoch, '2');
    assert.equal(result.eligibleFromWindow, '2026-09-07T09:00:00.000Z');
    assert.equal(result.analysisEligibleFromWindow, '2026-09-07T09:00:00.000Z');
    assert.equal(result.savedVersion.effectiveFromWindow, '2026-09-07T10:00:00.000Z');
    assert.equal(fixture.calls.some(call => call[0] === 'cancelDeliveries'), false);
});

test('updateRobot disabled saves may keep or remove stale saved accounts but cannot add invalid or missing accounts', async () => {
    const savedVersion = row({
        id: '204',
        robotId: '101',
        configVersion: '4',
        activationEpoch: '2',
        effectiveFromWindow: new Date('2026-09-07T09:00:00.000Z'),
        scopeMode: 'selected',
        accounts: [{ accountId: 11 }],
        baseTemplate: DEFAULT_MESSAGE_TEMPLATE,
        analysisTemplate: DEFAULT_ANALYSIS_MESSAGE_TEMPLATE,
        threshold: 15,
    });
    const makeRobot = () => row({
        id: '101',
        name: '运营通知',
        note: '运营群',
        enabled: true,
        aiEnabled: false,
        configVersion: '4',
        activationEpoch: '2',
        analysisEpoch: '0',
        credentialVersion: '1',
        eligibleFromWindow: new Date('2026-09-07T09:00:00.000Z'),
        analysisEligibleFromWindow: new Date('2026-09-07T09:00:00.000Z'),
        webhookUrlEncrypted: encryptCredential('https://hooks.example.com/webhook/token1234', 'webhookUrl'),
        signingSecretEncrypted: encryptCredential('secret', 'signingSecret'),
        webhookFingerprint: 'fingerprint',
        updatedAt: new Date('2026-09-07T10:00:00.000Z'),
        deletedAt: null,
    });

    const keepStale = createDeps({ robot: makeRobot(), versions: [savedVersion] });
    keepStale.deps.models.MailAccount.findAll = async () => [
        { id: 11, externalCode: 'OLD', email: 'old@example.com', isActive: false, removedAt: new Date('2026-09-07T00:00:00.000Z') },
    ];
    const kept = await updateRobot('101', {
        expectedConfigVersion: '4',
        ...payload({ enabled: false, scope: { mode: 'selected', accountIds: [11] } }),
    }, keepStale.deps);
    assert.equal(kept.enabled, false);
    assert.deepEqual(kept.savedVersion.scope.accountIds, [11]);

    const removeStale = createDeps({ robot: makeRobot(), versions: [savedVersion] });
    removeStale.deps.models.MailAccount.findAll = async () => [
        { id: 12, externalCode: 'NEW', email: 'new@example.com', isActive: true, removedAt: null },
    ];
    const removed = await updateRobot('101', {
        expectedConfigVersion: '4',
        ...payload({ enabled: false, scope: { mode: 'selected', accountIds: [12] } }),
    }, removeStale.deps);
    assert.equal(removed.enabled, false);
    assert.deepEqual(removed.savedVersion.scope.accountIds, [12]);

    const addInvalid = createDeps({ robot: makeRobot(), versions: [savedVersion] });
    addInvalid.deps.models.MailAccount.findAll = async () => [
        { id: 11, externalCode: 'OLD', email: 'old@example.com', isActive: false, removedAt: new Date('2026-09-07T00:00:00.000Z') },
        { id: 13, externalCode: 'BAD', email: 'bad@example.com', isActive: false, removedAt: null },
    ];
    await assert.rejects(
        () => updateRobot('101', {
            expectedConfigVersion: '4',
            ...payload({ enabled: false, scope: { mode: 'selected', accountIds: [11, 13] } }),
        }, addInvalid.deps),
        error => error.code === 'ROBOT_SCOPE_INVALID',
    );

    const missingSavedAccount = createDeps({ robot: makeRobot(), versions: [savedVersion] });
    missingSavedAccount.deps.models.MailAccount.findAll = async () => [];
    await assert.rejects(
        () => updateRobot('101', {
            expectedConfigVersion: '4',
            ...payload({ enabled: false, scope: { mode: 'selected', accountIds: [11] } }),
        }, missingSavedAccount.deps),
        error => error.code === 'ROBOT_SCOPE_INVALID',
    );
});

test('updateRobot still requires every selected account to be operational when enabling', async () => {
    const savedVersion = row({
        id: '204',
        robotId: '101',
        configVersion: '4',
        activationEpoch: '0',
        effectiveFromWindow: new Date('2026-09-07T09:00:00.000Z'),
        scopeMode: 'selected',
        accounts: [{ accountId: 11 }],
        baseTemplate: DEFAULT_MESSAGE_TEMPLATE,
        analysisTemplate: DEFAULT_ANALYSIS_MESSAGE_TEMPLATE,
        threshold: 15,
    });
    const robot = row({
        id: '101',
        name: '运营通知',
        note: '运营群',
        enabled: false,
        aiEnabled: false,
        configVersion: '4',
        activationEpoch: '0',
        analysisEpoch: '0',
        credentialVersion: '1',
        eligibleFromWindow: new Date('2026-09-07T09:00:00.000Z'),
        analysisEligibleFromWindow: new Date('2026-09-07T09:00:00.000Z'),
        webhookUrlEncrypted: encryptCredential('https://hooks.example.com/webhook/token1234', 'webhookUrl'),
        signingSecretEncrypted: encryptCredential('secret', 'signingSecret'),
        webhookFingerprint: 'fingerprint',
        updatedAt: new Date('2026-09-07T10:00:00.000Z'),
        deletedAt: null,
    });
    const fixture = createDeps({ robot, versions: [savedVersion] });
    fixture.deps.models.MailAccount.findAll = async () => [
        { id: 11, externalCode: 'OLD', email: 'old@example.com', isActive: false, removedAt: new Date('2026-09-07T00:00:00.000Z') },
    ];

    await assert.rejects(
        () => updateRobot('101', {
            expectedConfigVersion: '4',
            ...payload({ enabled: true, scope: { mode: 'selected', accountIds: [11] } }),
        }, fixture.deps),
        error => error.code === 'ROBOT_SCOPE_INVALID',
    );
});

test('updateRobot disables only its own deliveries inside the robot gate and transaction', async () => {
    const robot = row({
        id: '101',
        name: '运营通知',
        note: '运营群',
        enabled: true,
        aiEnabled: true,
        configVersion: '4',
        activationEpoch: '2',
        analysisEpoch: '2',
        credentialVersion: '1',
        eligibleFromWindow: new Date('2026-09-07T09:00:00.000Z'),
        analysisEligibleFromWindow: new Date('2026-09-07T09:00:00.000Z'),
        webhookUrlEncrypted: encryptCredential('https://hooks.example.com/webhook/token1234', 'webhookUrl'),
        signingSecretEncrypted: encryptCredential('secret', 'signingSecret'),
        updatedAt: new Date('2026-09-07T10:00:00.000Z'),
        deletedAt: null,
    });
    const fixture = createDeps({ robot });

    const result = await updateRobot('101', {
        expectedConfigVersion: '4',
        ...payload({ enabled: false }),
    }, fixture.deps);

    assert.equal(result.id, '101');
    assert.equal(result.enabled, false);
    assert.equal(robot.configVersion, '5');
    assert.equal(robot.activationEpoch, '3');
    assert.equal(robot.analysisEpoch, '3');
    assert.deepEqual(fixture.calls.filter(call => call[0] === 'gate.acquire').map(call => call[1].robotId), ['101']);
    assert.equal(fixture.calls.some(call => call[0] === 'cancelDeliveries' && call[1].robotId === '101' && call[1].analysisOnly === false), true);
    assert.equal(fixture.audits.at(-1).action, 'bot_notification.robot.update');
});

test('updateRobot validates credentials and active model routes only when enabling them', async () => {
    const robot = row({
        id: '101',
        name: '运营通知',
        note: null,
        enabled: false,
        aiEnabled: false,
        configVersion: '4',
        activationEpoch: '0',
        analysisEpoch: '0',
        credentialVersion: '0',
        eligibleFromWindow: new Date('2026-09-07T09:00:00.000Z'),
        analysisEligibleFromWindow: new Date('2026-09-07T09:00:00.000Z'),
        webhookUrlEncrypted: null,
        signingSecretEncrypted: null,
        updatedAt: new Date('2026-09-07T10:00:00.000Z'),
        deletedAt: null,
    });
    const fixture = createDeps({ robot });

    await assert.rejects(
        () => updateRobot('101', { expectedConfigVersion: '4', ...payload({ enabled: true }) }, fixture.deps),
        error => error.code === 'BOT_NOTIFICATION_NOT_CONFIGURED',
    );

    const enabledWithoutSecret = await updateRobot('101', {
        expectedConfigVersion: '4',
        ...payload({
            enabled: true,
            webhookUrl: 'https://hooks.example.com/webhook/token1234',
        }),
    }, fixture.deps);
    assert.equal(enabledWithoutSecret.enabled, true);
    assert.equal(enabledWithoutSecret.credentialState, 'configured');
    assert.equal(enabledWithoutSecret.signingSecretConfigured, false);

    const enabledWithSecret = await updateRobot('101', {
        expectedConfigVersion: enabledWithoutSecret.configVersion,
        ...payload({
            enabled: true,
            signingSecret: 'initial-signing-secret',
        }),
    }, fixture.deps);
    assert.equal(enabledWithSecret.signingSecretConfigured, true);

    const clearedToUnsigned = await updateRobot('101', {
        expectedConfigVersion: enabledWithSecret.configVersion,
        clearSigningSecret: true,
        ...payload({ enabled: true }),
    }, fixture.deps);
    assert.equal(clearedToUnsigned.enabled, true);
    assert.equal(clearedToUnsigned.credentialState, 'configured');
    assert.equal(clearedToUnsigned.signingSecretConfigured, false);
    assert.equal(robot.signingSecretEncrypted, null);

    await assert.rejects(
        () => updateRobot('101', {
            expectedConfigVersion: clearedToUnsigned.configVersion,
            ...payload({
                enabled: true,
                webhookUrl: 'https://hooks.example.com/webhook/token1234',
                signingSecret: 'secret',
                analysis: {
                    ...payload().analysis,
                    enabled: true,
                    primary: { providerId: 'provider-a', model: 'missing-model' },
                },
            }),
        }, fixture.deps),
        error => error.code === 'BOT_NOTIFICATION_ANALYSIS_MODEL_INVALID',
    );
});

test('updateRobot allows immediate disable when saved AI route or credentials are already damaged', async () => {
    const robot = row({
        id: '101',
        name: '运营通知',
        note: '运营群',
        enabled: true,
        aiEnabled: true,
        configVersion: '4',
        activationEpoch: '2',
        analysisEpoch: '2',
        credentialVersion: '1',
        eligibleFromWindow: new Date('2026-09-07T09:00:00.000Z'),
        analysisEligibleFromWindow: new Date('2026-09-07T09:00:00.000Z'),
        webhookUrlEncrypted: 'damaged-webhook-ciphertext',
        signingSecretEncrypted: 'damaged-secret-ciphertext',
        updatedAt: new Date('2026-09-07T10:00:00.000Z'),
        deletedAt: null,
    });
    const fixture = createDeps({ robot });

    const result = await updateRobot('101', {
        expectedConfigVersion: '4',
        ...payload({
            enabled: false,
            analysis: {
                ...payload().analysis,
                enabled: true,
                primary: { providerId: 'deleted-provider', model: 'deleted-model' },
            },
        }),
    }, {
        ...fixture.deps,
        getAiConfig: async () => ({ providers: [] }),
    });

    assert.equal(result.enabled, false);
    assert.equal(result.credentialState, 'invalid');
    assert.equal(robot.webhookUrlEncrypted, 'damaged-webhook-ciphertext');
    assert.equal(fixture.calls.some(call => call[0] === 'cancelDeliveries' && call[1].reason === 'robot_disabled'), true);
});

test('deleteRobot soft-deletes credentials and cancels only that robot work', async () => {
    const robot = row({
        id: '101',
        name: '运营通知',
        note: '运营群',
        enabled: true,
        aiEnabled: true,
        configVersion: '4',
        activationEpoch: '2',
        analysisEpoch: '2',
        credentialVersion: '1',
        webhookUrlEncrypted: encryptCredential('https://hooks.example.com/webhook/token1234', 'webhookUrl'),
        signingSecretEncrypted: encryptCredential('secret', 'signingSecret'),
        webhookFingerprint: 'fingerprint',
        deletedAt: null,
    });
    const fixture = createDeps({ robot });

    const result = await deleteRobot('101', { expectedConfigVersion: '4', userId: 7 }, fixture.deps);

    assert.equal(result.id, '101');
    assert.equal(result.cancelledDeliveryCount, 3);
    assert.equal(robot.enabled, false);
    assert.equal(robot.webhookUrlEncrypted, null);
    assert.equal(robot.signingSecretEncrypted, null);
    assert.equal(robot.webhookFingerprint, null);
    assert.equal(fixture.calls.some(call => call[0] === 'cancelDeliveries' && call[1].robotId === '101'), true);
    assert.equal(fixture.audits.at(-1).action, 'bot_notification.robot.delete');
});
