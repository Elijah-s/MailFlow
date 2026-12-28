const test = require('node:test');
const assert = require('node:assert/strict');

const testService = require('../services/botNotification/testService');
const { encryptCredential } = require('../services/botNotification/credentials');
const { DEFAULT_ANALYSIS_MESSAGE_TEMPLATE, DEFAULT_MESSAGE_TEMPLATE, TEST_MESSAGE_MARKER } = require('../services/botNotification/messageTemplate');

const REQUEST_ID = '11111111-1111-4111-8111-111111111111';

function robot(overrides = {}) {
    return {
        id: overrides.id || '1',
        name: overrides.name || '运营群',
        enabled: overrides.enabled === true,
        deletedAt: overrides.deletedAt || null,
        configVersion: overrides.configVersion || '3',
        credentialVersion: overrides.credentialVersion || '4',
        webhookUrlEncrypted: overrides.webhookUrlEncrypted || encryptCredential('https://hooks.example.com/webhook/token1234', 'webhookUrl'),
        signingSecretEncrypted: overrides.signingSecretEncrypted || encryptCredential('secret', 'signingSecret'),
    };
}

function version(overrides = {}) {
    return {
        id: overrides.id || '9',
        robotId: overrides.robotId || '1',
        configVersion: overrides.configVersion || '3',
        baseTemplate: overrides.baseTemplate || DEFAULT_MESSAGE_TEMPLATE,
        analysisTemplate: overrides.analysisTemplate || DEFAULT_ANALYSIS_MESSAGE_TEMPLATE,
    };
}

function makeModels({ existingTest = null, globalEnabled = true, foundRobot = robot(), foundVersion = version() } = {}) {
    const tests = [];
    return {
        notificationLockSequelize: { name: 'notification-lock-pool' },
        tests,
        BotNotificationConfig: {
            async findByPk() {
                return { enabled: globalEnabled };
            },
        },
        BotNotificationRobot: {
            async findByPk() {
                return foundRobot;
            },
        },
        BotNotificationRobotVersion: {
            async findOne() {
                return foundVersion;
            },
        },
        BotNotificationTest: {
            async findOne() {
                return existingTest;
            },
            async update(values, options) {
                const row = tests.find(item => String(item.robotId) === String(options.where.robotId)
                    && item.requestId === options.where.requestId
                    && item.status === options.where.status
                    && String(item.credentialVersion) === String(options.where.credentialVersion));
                if (!row) return [0];
                Object.assign(row, values);
                return [1];
            },
            async create(values) {
                const row = {
                    id: tests.length + 1,
                    ...values,
                    async update(updateValues) {
                        Object.assign(this, updateValues);
                    },
                };
                tests.push(row);
                return row;
            },
        },
    };
}

test('test requests are persisted idempotently by requestId and hash, including old request replay', async () => {
    let transportCalls = 0;
    const existing = {
        id: 77,
        robotId: '1',
        requestId: REQUEST_ID,
        requestHash: null,
        messageType: 'base',
        robotConfigVersion: '3',
        credentialVersion: '4',
        status: 'success',
        requestStartedAt: new Date('2026-09-07T09:00:00.000Z'),
        finishedAt: new Date('2026-09-07T09:00:01.000Z'),
        lastHttpStatus: 200,
        lastProviderCode: 200,
        lastErrorCode: null,
        lastProviderInfo: 'success',
    };
    existing.requestHash = testService._internal.buildTestRequestHash({
        robotId: '1',
        messageType: 'base',
        requestId: REQUEST_ID,
        robotConfigVersion: '3',
        credentialVersion: '4',
    });
    const models = makeModels({ existingTest: existing });

    const result = await testService.sendTestNotification({
        robotId: '1',
        expectedConfigVersion: '3',
        messageType: 'base',
        requestId: REQUEST_ID,
        userId: 9,
    }, {
        models,
        sequelize: { transaction: async callback => callback({ id: 'tx' }) },
        acquireGate: async () => ({ acquired: true, release: async () => {} }),
        sendWebhook: async () => { transportCalls += 1; },
    });

    assert.equal(result.id, '77');
    assert.equal(result.status, 'success');
    assert.equal(transportCalls, 0);
});

test('old requestId replay returns the original test result after robot config and credentials changed', async () => {
    let robotLookups = 0;
    let transportCalls = 0;
    const existing = {
        id: 78,
        robotId: '1',
        requestId: REQUEST_ID,
        messageType: 'analysis',
        robotConfigVersion: '3',
        credentialVersion: '4',
        status: 'failed',
        requestStartedAt: new Date('2026-09-07T09:00:00.000Z'),
        finishedAt: new Date('2026-09-07T09:00:02.000Z'),
        lastHttpStatus: 403,
        lastProviderCode: 1001,
        lastErrorCode: 'BOT_NOTIFICATION_PROVIDER_REJECTED',
        lastProviderInfo: 'forbidden',
    };
    existing.requestHash = testService._internal.buildTestRequestHash({
        robotId: '1',
        messageType: 'analysis',
        requestId: REQUEST_ID,
        robotConfigVersion: existing.robotConfigVersion,
        credentialVersion: existing.credentialVersion,
    });
    const models = makeModels({ existingTest: existing, foundRobot: robot({ configVersion: '9', credentialVersion: '12' }) });
    models.BotNotificationRobot.findByPk = async () => {
        robotLookups += 1;
        return robot({ configVersion: '9', credentialVersion: '12' });
    };

    const result = await testService.sendTestNotification({
        robotId: '1',
        expectedConfigVersion: '9',
        messageType: 'analysis',
        requestId: REQUEST_ID,
        userId: 9,
    }, {
        models,
        sequelize: { transaction: async callback => callback({ id: 'tx', LOCK: { UPDATE: 'UPDATE', SHARE: 'SHARE' } }) },
        acquireGate: async () => ({ acquired: true, release: async () => {} }),
        sendWebhook: async () => { transportCalls += 1; },
    });

    assert.equal(result.id, '78');
    assert.equal(result.status, 'failed');
    assert.equal(robotLookups, 0);
    assert.equal(transportCalls, 0);
});

test('historical test replay does not consume a send slot when slots are unavailable', async () => {
    const cases = [
        { storedStatus: 'success', expectedStatus: 'success', now: new Date('2026-09-07T09:00:10.000Z') },
        { storedStatus: 'failed', expectedStatus: 'failed', now: new Date('2026-09-07T09:00:10.000Z') },
        { storedStatus: 'unknown', expectedStatus: 'unknown', now: new Date('2026-09-07T09:00:10.000Z') },
        { storedStatus: 'pending', expectedStatus: 'pending', now: new Date('2026-09-07T09:00:10.000Z') },
        { storedStatus: 'pending', expectedStatus: 'unknown', now: new Date('2026-09-07T09:02:01.000Z') },
    ];
    for (const [index, item] of cases.entries()) {
        const requestId = `12121212-1212-4121-8121-1212121212${String(index).padStart(2, '0')}`;
        const existing = {
            id: 80 + index,
            robotId: '1',
            requestId,
            messageType: 'base',
            robotConfigVersion: '3',
            credentialVersion: '4',
            status: item.storedStatus,
            requestStartedAt: new Date('2026-09-07T09:00:00.000Z'),
            finishedAt: item.storedStatus === 'pending' ? null : new Date('2026-09-07T09:00:01.000Z'),
            lastHttpStatus: item.storedStatus === 'success' ? 200 : null,
            lastProviderCode: item.storedStatus === 'success' ? 200 : null,
            lastErrorCode: item.storedStatus === 'failed' ? 'BOT_NOTIFICATION_PROVIDER_REJECTED' : null,
            lastProviderInfo: item.storedStatus,
        };
        existing.requestHash = testService._internal.buildTestRequestHash({
            robotId: '1',
            messageType: 'base',
            requestId,
            robotConfigVersion: existing.robotConfigVersion,
            credentialVersion: existing.credentialVersion,
        });
        const gateModes = [];
        let transportCalls = 0;
        const models = makeModels({ existingTest: existing });
        models.BotNotificationTest.update = async values => {
            Object.assign(existing, values);
            return [1];
        };

        const result = await testService.sendTestNotification({
            robotId: '1',
            expectedConfigVersion: '3',
            messageType: 'base',
            requestId,
            userId: 9,
        }, {
            models,
            sequelize: { transaction: async callback => callback({ id: 'tx', LOCK: { UPDATE: 'UPDATE', SHARE: 'SHARE' } }) },
            now: () => item.now,
            acquireGate: async options => {
                gateModes.push(Boolean(options.send));
                return options.send
                    ? { acquired: false, signal: new AbortController().signal, release: async () => {} }
                    : { acquired: true, signal: new AbortController().signal, release: async () => {} };
            },
            sendWebhook: async () => {
                transportCalls += 1;
                throw new Error('historical replay must not call webhook');
            },
        });

        assert.equal(result.status, item.expectedStatus);
        assert.deepEqual(gateModes, [false]);
        assert.equal(transportCalls, 0);
    }
});

test('test messageType defaults only when omitted and rejects explicit invalid values', async () => {
    const now = new Date('2026-09-07T09:00:00.000Z');
    const models = makeModels({ foundRobot: robot({ enabled: false }) });
    const defaulted = await testService.sendTestNotification({
        robotId: '1',
        expectedConfigVersion: '3',
        requestId: '77777777-7777-4777-8777-777777777770',
        userId: 9,
    }, {
        models,
        sequelize: { transaction: async callback => callback({ id: 'tx', LOCK: { UPDATE: 'UPDATE', SHARE: 'SHARE' } }) },
        acquireGate: async () => ({ acquired: true, signal: new AbortController().signal, release: async () => {} }),
        now: () => now,
        sendWebhook: async () => ({ outcome: 'success', success: true, httpStatus: 200, providerCode: 200 }),
    });
    assert.equal(defaulted.status, 'success');
    assert.equal(models.tests[0].messageType, 'base');

    const invalidCases = [
        { messageType: null, requestId: '77777777-7777-4777-8777-777777777771' },
        { messageType: '', requestId: '77777777-7777-4777-8777-777777777772' },
        { messageType: false, requestId: '77777777-7777-4777-8777-777777777773' },
        { messageType: 0, requestId: '77777777-7777-4777-8777-777777777774' },
    ];
    for (const item of invalidCases) {
        let sendCalls = 0;
        await assert.rejects(() => testService.sendTestNotification({
            robotId: '1',
            expectedConfigVersion: '3',
            messageType: item.messageType,
            requestId: item.requestId,
            userId: 9,
        }, {
            models: makeModels({ foundRobot: robot({ enabled: false }) }),
            sequelize: { transaction: async callback => callback({ id: 'tx', LOCK: { UPDATE: 'UPDATE', SHARE: 'SHARE' } }) },
            acquireGate: async () => ({ acquired: true, signal: new AbortController().signal, release: async () => {} }),
            now: () => now,
            sendWebhook: async () => {
                sendCalls += 1;
                return { outcome: 'success', success: true, httpStatus: 200, providerCode: 200 };
            },
        }), error => error.code === 'BOT_NOTIFICATION_TEST_MESSAGE_TYPE_INVALID');
        assert.equal(sendCalls, 0);
    }

    let gateCalls = 0;
    await assert.rejects(() => testService.sendTestNotification({
        robotId: '1',
        expectedConfigVersion: '3',
        messageType: null,
        requestId: '77777777-7777-4777-8777-777777777775',
        userId: 9,
    }, {
        models: makeModels({ foundRobot: robot({ enabled: false }) }),
        sequelize: { transaction: async callback => callback({ id: 'tx', LOCK: { UPDATE: 'UPDATE', SHARE: 'SHARE' } }) },
        acquireGate: async () => {
            gateCalls += 1;
            return { acquired: false, release: async () => {} };
        },
        now: () => now,
    }), error => error.code === 'BOT_NOTIFICATION_TEST_MESSAGE_TYPE_INVALID');
    assert.equal(gateCalls, 0);
});

test('new test finalization is fenced by robotId requestId pending status and credentialVersion', async () => {
    const now = new Date('2026-09-07T09:00:00.000Z');
    const models = makeModels({ foundRobot: robot({ enabled: false }) });
    let updateWhere;

    models.BotNotificationTest.update = async (values, options) => {
        updateWhere = options.where;
        const row = models.tests[0];
        Object.assign(row, values);
        return [1];
    };
    models.BotNotificationTest.findOne = async options => {
        if (models.tests.length === 0) return null;
        if (options?.where?.requestId === '44444444-4444-4444-8444-444444444444') return models.tests[0];
        return null;
    };

    const result = await testService.sendTestNotification({
        robotId: '1',
        expectedConfigVersion: '3',
        messageType: 'base',
        requestId: '44444444-4444-4444-8444-444444444444',
        userId: 9,
    }, {
        models,
        sequelize: { transaction: async callback => callback({ id: 'tx', LOCK: { UPDATE: 'UPDATE', SHARE: 'SHARE' } }) },
        acquireGate: async () => ({ acquired: true, signal: new AbortController().signal, release: async () => {} }),
        now: () => now,
        sendWebhook: async () => ({ outcome: 'success', success: true, httpStatus: 200, providerCode: 200 }),
    });

    assert.equal(result.status, 'success');
    assert.deepEqual(updateWhere, {
        robotId: '1',
        requestId: '44444444-4444-4444-8444-444444444444',
        status: 'pending',
        credentialVersion: '4',
    });
});

test('sendTestNotification and stale getTest default gate calls to the model notification lock pool', async () => {
    const gatePools = [];
    const gateSendModes = [];
    const stale = {
        id: 88,
        robotId: '1',
        requestId: REQUEST_ID,
        requestHash: 'hash',
        messageType: 'base',
        credentialVersion: '4',
        status: 'pending',
        requestStartedAt: new Date('2026-09-07T09:00:00.000Z'),
        finishedAt: null,
        lastHttpStatus: null,
        lastProviderCode: null,
        lastErrorCode: null,
        lastProviderInfo: null,
        async update(values) { Object.assign(this, values); },
    };
    const models = makeModels({ foundRobot: robot({ enabled: false }) });
    const acquireGate = async input => {
        gatePools.push(input.lockSequelize);
        gateSendModes.push(Boolean(input.send));
        return { acquired: true, signal: new AbortController().signal, release: async () => {} };
    };

    await testService.sendTestNotification({
        robotId: '1',
        expectedConfigVersion: '3',
        messageType: 'base',
        requestId: '55555555-5555-4555-8555-555555555555',
        userId: 9,
    }, {
        models,
        sequelize: { transaction: async callback => callback({ id: 'tx', LOCK: { UPDATE: 'UPDATE', SHARE: 'SHARE' } }) },
        acquireGate,
        sendWebhook: async () => ({ outcome: 'success', success: true, httpStatus: 200, providerCode: 200 }),
    });

    await testService.getTest('1', REQUEST_ID, {
        models: {
            notificationLockSequelize: models.notificationLockSequelize,
            BotNotificationTest: {
                findOne: async () => stale,
                update: async (values) => {
                    Object.assign(stale, values);
                    return [1];
                },
            },
        },
        sequelize: { transaction: async callback => callback({ id: 'tx', LOCK: { UPDATE: 'UPDATE' } }) },
        now: () => new Date('2026-09-07T09:02:01.000Z'),
        acquireGate,
    });

    assert.deepEqual(gatePools, [
        models.notificationLockSequelize,
        models.notificationLockSequelize,
        models.notificationLockSequelize,
    ]);
    assert.deepEqual(gateSendModes, [false, true, false]);
});

test('sendTestNotification records unknown when the gate is lost after a success response', async () => {
    let assertCalls = 0;
    const models = makeModels({ foundRobot: robot({ enabled: false }) });
    models.BotNotificationTest.findOne = async options => {
        if (models.tests.length === 0) return null;
        return models.tests.find(row => row.requestId === options?.where?.requestId) || null;
    };
    models.BotNotificationTest.update = async (values, options) => {
        const row = models.tests.find(item => String(item.robotId) === String(options.where.robotId)
            && item.requestId === options.where.requestId
            && item.status === options.where.status
            && String(item.credentialVersion) === String(options.where.credentialVersion));
        if (!row) return [0];
        Object.assign(row, values);
        return [1];
    };

    const result = await testService.sendTestNotification({
        robotId: '1',
        expectedConfigVersion: '3',
        messageType: 'base',
        requestId: '66666666-6666-4666-8666-666666666666',
        userId: 9,
    }, {
        models,
        sequelize: { transaction: async callback => callback({ id: 'tx', LOCK: { UPDATE: 'UPDATE', SHARE: 'SHARE' } }) },
        now: () => new Date('2026-09-07T09:00:00.000Z'),
        acquireGate: async () => ({
            acquired: true,
            signal: new AbortController().signal,
            assertHeld: () => {
                assertCalls += 1;
                if (assertCalls > 1) {
                    const error = new Error('gate lost');
                    error.code = 'BOT_NOTIFICATION_GATE_LOST';
                    throw error;
                }
            },
            release: async () => {},
        }),
        sendWebhook: async () => ({ outcome: 'success', success: true, httpStatus: 200, providerCode: 200 }),
    });

    assert.equal(assertCalls, 2);
    assert.equal(result.status, 'unknown');
    assert.equal(result.lastErrorCode, 'BOT_NOTIFICATION_PROVIDER_UNKNOWN');
});

test('getTest sanitizes historical provider info before returning it', async () => {
    const row = {
        id: 90,
        robotId: '1',
        requestId: REQUEST_ID,
        messageType: 'base',
        status: 'failed',
        requestStartedAt: new Date('2026-09-07T09:00:00.000Z'),
        finishedAt: new Date('2026-09-07T09:00:01.000Z'),
        lastHttpStatus: 403,
        lastProviderCode: 1001,
        lastErrorCode: 'BOT_NOTIFICATION_PROVIDER_REJECTED',
        lastProviderInfo: 'url=https://hooks.example.com/webhook/token1234 token=abcd secret=xyz Authorization: Bearer raw',
    };

    const result = await testService.getTest('1', REQUEST_ID, {
        models: { BotNotificationTest: { findOne: async () => row } },
    });

    assert.equal(result.status, 'failed');
    assert.equal(result.lastProviderInfo.includes('token1234'), false);
    assert.equal(result.lastProviderInfo.includes('abcd'), false);
    assert.equal(result.lastProviderInfo.includes('xyz'), false);
    assert.match(result.lastProviderInfo, /\[url redacted\]|\[redacted\]/);
});

test('test sending is blocked when the global switch is disabled, but disabled saved robots may test', async () => {
    await assert.rejects(() => testService.sendTestNotification({
        robotId: '1',
        expectedConfigVersion: '3',
        messageType: 'base',
        requestId: REQUEST_ID,
        userId: 9,
    }, {
        models: makeModels({ globalEnabled: false }),
        sequelize: { transaction: async callback => callback({ id: 'tx' }) },
        acquireGate: async () => ({ acquired: true, release: async () => {} }),
    }), error => error.code === 'ROBOT_DISABLED_BY_GLOBAL');

    let text;
    const models = makeModels({ foundRobot: robot({ enabled: false }) });
    const result = await testService.sendTestNotification({
        robotId: '1',
        expectedConfigVersion: '3',
        messageType: 'analysis',
        requestId: REQUEST_ID,
        userId: 9,
    }, {
        models,
        sequelize: { transaction: async callback => callback({ id: 'tx' }) },
        acquireGate: async () => ({ acquired: true, release: async () => {} }),
        now: () => new Date('2026-09-07T09:00:00.000Z'),
        sendWebhook: async request => {
            text = request.text;
            return { outcome: 'success', success: true, httpStatus: 200, providerCode: 200, providerInfo: 'success' };
        },
        getAiConfig: async () => { throw new Error('AI must not be called for test'); },
        loadEmails: async () => { throw new Error('mail must not be read for test'); },
    });

    assert.equal(result.status, 'success');
    assert.match(text, new RegExp(`^${TEST_MESSAGE_MARKER}`));
    assert.match(text, /17\/17/);
});

test('test cooldown is per robot and persisted before sending a new request', async () => {
    const now = new Date('2026-09-07T09:00:00.000Z');
    const foundRobot = robot({ enabled: false });
    foundRobot.testCooldownUntil = new Date('2026-09-07T09:00:29.000Z');
    await assert.rejects(() => testService.sendTestNotification({
        robotId: '1',
        expectedConfigVersion: '3',
        messageType: 'base',
        requestId: '22222222-2222-4222-8222-222222222222',
        userId: 9,
    }, {
        models: makeModels({ foundRobot }),
        sequelize: { transaction: async callback => callback({ id: 'tx' }) },
        acquireGate: async () => ({ acquired: true, release: async () => {} }),
        now: () => now,
    }), error => error.code === 'BOT_NOTIFICATION_TEST_COOLDOWN');

    foundRobot.testCooldownUntil = null;
    let pendingSeen = false;
    const models = makeModels({ foundRobot });
    await testService.sendTestNotification({
        robotId: '1',
        expectedConfigVersion: '3',
        messageType: 'base',
        requestId: '33333333-3333-4333-8333-333333333333',
        userId: 9,
    }, {
        models,
        sequelize: { transaction: async callback => callback({ id: 'tx' }) },
        acquireGate: async () => ({ acquired: true, release: async () => {} }),
        now: () => now,
        sendWebhook: async () => {
            pendingSeen = models.tests[0].status === 'pending'
                && foundRobot.testCooldownUntil > now;
            return { outcome: 'success', success: true, httpStatus: 200, providerCode: 200 };
        },
    });
    assert.equal(pendingSeen, true);
});

test('getTest recovers a stale pending test request to unknown without sending again', async () => {
    let updatedValues;
    const pending = {
        id: 88,
        robotId: '1',
        requestId: REQUEST_ID,
        requestHash: 'hash',
        messageType: 'base',
        status: 'pending',
        requestStartedAt: new Date('2026-09-07T09:00:00.000Z'),
        finishedAt: null,
        lastHttpStatus: null,
        lastProviderCode: null,
        lastErrorCode: null,
        lastProviderInfo: null,
        async update(values) {
            updatedValues = values;
            Object.assign(this, values);
        },
    };

    const result = await testService.getTest('1', REQUEST_ID, {
        models: {
            BotNotificationTest: { findOne: async () => pending },
        },
        now: () => new Date('2026-09-07T09:02:01.000Z'),
        acquireGate: async () => ({ acquired: true, signal: new AbortController().signal, release: async () => {} }),
        sendWebhook: async () => { throw new Error('GET must not send'); },
    });

    assert.equal(result.status, 'unknown');
    assert.equal(updatedValues.status, 'unknown');
    assert.equal(updatedValues.lastErrorCode, 'BOT_NOTIFICATION_PROVIDER_UNKNOWN');
    assert.equal(updatedValues.finishedAt.toISOString(), '2026-09-07T09:02:01.000Z');
});
