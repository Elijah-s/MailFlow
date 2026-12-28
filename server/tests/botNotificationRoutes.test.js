const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
const jwt = require('jsonwebtoken');

const botNotificationRoutes = require('../routes/botNotification');
const configService = require('../services/botNotification/configService');
const robotService = require('../services/botNotification/robotService');
const deliveryQueryService = require('../services/botNotification/deliveryQueryService');
const authorizationService = require('../authorization/authorizationService');
const { JWT_SECRET } = require('../middleware/auth');
const { User } = require('../models');

const originalFindByPk = User.findByPk;
const originalGetAuthorizationSnapshot = authorizationService.getAuthorizationSnapshot;
const originalConfigMethods = {
    getSettings: configService.getSettings,
    updateSettings: configService.updateSettings,
};
const originalRobotMethods = {
    listRobots: robotService.listRobots,
    getRobot: robotService.getRobot,
    createRobot: robotService.createRobot,
    updateRobot: robotService.updateRobot,
    deleteRobot: robotService.deleteRobot,
    listBusinessLines: robotService.listBusinessLines,
};
const originalDeliveryMethods = {
    listDeliveries: deliveryQueryService.listDeliveries,
};

test.afterEach(() => {
    User.findByPk = originalFindByPk;
    authorizationService.getAuthorizationSnapshot = originalGetAuthorizationSnapshot;
    configService.getSettings = originalConfigMethods.getSettings;
    configService.updateSettings = originalConfigMethods.updateSettings;
    robotService.listRobots = originalRobotMethods.listRobots;
    robotService.getRobot = originalRobotMethods.getRobot;
    robotService.createRobot = originalRobotMethods.createRobot;
    robotService.updateRobot = originalRobotMethods.updateRobot;
    robotService.deleteRobot = originalRobotMethods.deleteRobot;
    robotService.listBusinessLines = originalRobotMethods.listBusinessLines;
    deliveryQueryService.listDeliveries = originalDeliveryMethods.listDeliveries;
    botNotificationRoutes._setServiceOverridesForTests?.({});
});

function createApp(permissionKeys) {
    User.findByPk = async id => ({
        id,
        username: 'support',
        displayName: 'Support',
        role: 'agent',
        department: 'support',
        isActive: true,
    });
    authorizationService.getAuthorizationSnapshot = async userId => ({
        state: 'ready',
        userId,
        isRoot: false,
        group: { id: '2', key: 'support', kind: 'support', name: 'Support' },
        position: null,
        effectivePermissionKeys: permissionKeys,
        sources: permissionKeys.map(key => ({ key, source: 'test' })),
        authorizationVersion: '1',
    });

    const app = express();
    app.use((req, res, next) => {
        req.id = 'req-bot';
        next();
    });
    app.use(express.json());
    app.use('/api/bot-notification', botNotificationRoutes);
    app.use((req, res) => res.status(404).json({ error: 'Not Found', code: 'HTTP_NOT_FOUND' }));
    return app;
}

async function request(app, method, path, body = null, token = makeToken(), extraHeaders = {}) {
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
        return await new Promise((resolve, reject) => {
            const payload = body == null ? null : JSON.stringify(body);
            const headers = {
                'Content-Type': 'application/json',
                'Content-Length': payload ? Buffer.byteLength(payload) : 0,
            };
            if (token) headers.Authorization = `Bearer ${token}`;
            Object.assign(headers, extraHeaders);
            const req = http.request({
                hostname: '127.0.0.1',
                port,
                path,
                method,
                headers,
            }, (res) => {
                let raw = '';
                res.setEncoding('utf8');
                res.on('data', chunk => { raw += chunk; });
                res.on('end', () => resolve({
                    statusCode: res.statusCode,
                    body: raw ? JSON.parse(raw) : null,
                }));
            });
            req.on('error', reject);
            req.end(payload);
        });
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
}

function makeToken() {
    return jwt.sign({ id: 7, userId: 7, username: 'support' }, JWT_SECRET, { expiresIn: '5m' });
}

test('bot notification routes require login and notification manage permission', async () => {
    configService.getSettings = async () => ({ enabled: false });

    const unauthenticated = await request(createApp(['notification:manage']), 'GET', '/api/bot-notification/settings', null, null);
    assert.equal(unauthenticated.statusCode, 401);

    const forbidden = await request(createApp(['email:view']), 'GET', '/api/bot-notification/settings');
    assert.equal(forbidden.statusCode, 403);
    assert.equal(forbidden.body.code, 'AUTH_PERMISSION_DENIED');
});

test('legacy singleton routes return the v2 upgrade-required contract', async () => {
    for (const [method, path] of [
        ['GET', '/api/bot-notification/config'],
        ['PUT', '/api/bot-notification/config'],
        ['POST', '/api/bot-notification/test'],
    ]) {
        const response = await request(createApp(['notification:manage']), method, path, method === 'GET' ? null : {});
        assert.equal(response.statusCode, 409);
        assert.equal(response.body.code, 'BOT_NOTIFICATION_UPGRADE_REQUIRED');
    }
});

test('bot notification settings route returns the v2 global settings contract', async () => {
    configService.getSettings = async () => ({
        enabled: true,
        configVersion: '3',
        activationEpoch: '2',
        eligibleFromWindow: '2026-09-07T11:00:00.000Z',
        dispatchVersion: 2,
        deliveryPolicy: { schedule: 'hourly', timezone: 'Asia/Shanghai', splitBy: 'business_line', historicalIncluded: false, retryMode: 'bounded' },
        templates: { base: {}, analysis: {} },
    });

    const response = await request(createApp(['notification:manage']), 'GET', '/api/bot-notification/settings');

    assert.equal(response.statusCode, 200);
    assert.equal(response.body.dispatchVersion, 2);
    assert.equal(response.body.deliveryPolicy.schedule, 'hourly');
});

test('bot notification settings route maps validation errors to stable codes', async () => {
    configService.updateSettings = async () => {
        const error = new Error('BOT_NOTIFICATION_CONFIG_CONFLICT');
        error.code = 'BOT_NOTIFICATION_CONFIG_CONFLICT';
        throw error;
    };

    const response = await request(createApp(['notification:manage']), 'PUT', '/api/bot-notification/settings', {
        expectedConfigVersion: '2',
        enabled: true,
    });

    assert.equal(response.statusCode, 409);
    assert.deepEqual(response.body, {
        error: '配置已被其他管理员更新，请重新加载后再保存',
        code: 'BOT_NOTIFICATION_CONFIG_CONFLICT',
        requestId: 'req-bot',
    });
});

test('bot notification routes map notification lock pool failures to stable 503 errors', async () => {
    configService.getSettings = async () => {
        const error = new Error('BOT_NOTIFICATION_LOCK_POOL_MISSING');
        error.code = 'BOT_NOTIFICATION_LOCK_POOL_MISSING';
        throw error;
    };

    const response = await request(createApp(['notification:manage']), 'GET', '/api/bot-notification/settings');

    assert.equal(response.statusCode, 503);
    assert.deepEqual(response.body, {
        error: '机器人通知锁池不可用',
        code: 'BOT_NOTIFICATION_LOCK_POOL_MISSING',
        requestId: 'req-bot',
    });
});

test('bot notification settings route isolates client payload from server metadata', async () => {
    let input;
    configService.updateSettings = async (values) => {
        input = values;
        return {
            enabled: values.clientPayload.enabled,
            configVersion: '3',
            activationEpoch: '2',
            eligibleFromWindow: '2026-09-07T11:00:00.000Z',
            dispatchVersion: 2,
            deliveryPolicy: { schedule: 'hourly', timezone: 'Asia/Shanghai', splitBy: 'business_line', historicalIncluded: false, retryMode: 'bounded' },
            templates: { base: {}, analysis: {} },
        };
    };

    const response = await request(createApp(['notification:manage']), 'PUT', '/api/bot-notification/settings', {
        expectedConfigVersion: '2',
        enabled: true,
        userId: 999,
        requestId: 'fake-client-request',
        lockTimeoutMs: 1,
    });

    assert.equal(response.statusCode, 200);
    assert.deepEqual(input, {
        clientPayload: {
            expectedConfigVersion: '2',
            enabled: true,
        },
        userId: 7,
        requestId: 'req-bot',
    });
});

test('bot notification robot creation requires and forwards Idempotency-Key', async () => {
    let input;
    robotService.createRobot = async (values) => {
        input = values;
        return {
            replayed: false,
            robot: {
                id: '101',
                name: '运营通知',
                enabled: false,
                configVersion: '1',
                webhook: { configured: false, masked: null },
                signingSecretConfigured: false,
                credentialState: 'missing',
                savedVersion: null,
                activeVersion: null,
                lastDelivery: null,
                lastTest: null,
            },
        };
    };

    const missing = await request(createApp(['notification:manage']), 'POST', '/api/bot-notification/robots', { name: '运营通知' });
    assert.equal(missing.statusCode, 400);
    assert.equal(missing.body.code, 'ROBOT_IDEMPOTENCY_KEY_REQUIRED');

    const response = await request(
        createApp(['notification:manage']),
        'POST',
        '/api/bot-notification/robots',
        { name: '运营通知', userId: 999, requestId: 'fake-client-request', lockTimeoutMs: 1 },
        makeToken(),
        { 'Idempotency-Key': '11111111-1111-4111-8111-111111111111' },
    );

    assert.equal(response.statusCode, 201);
    assert.equal(response.body.id, '101');
    assert.deepEqual(input, {
        idempotencyKey: '11111111-1111-4111-8111-111111111111',
        payload: { name: '运营通知' },
        userId: 7,
        requestId: 'req-bot',
    });
});

test('bot notification robot update strips client-forged server metadata at the route boundary', async () => {
    let input;
    robotService.updateRobot = async (id, values) => {
        input = { id, values };
        return {
            id,
            name: values.payload.name,
            enabled: false,
            configVersion: '5',
            testCooldownUntil: '2026-09-07T10:45:00.000Z',
            webhook: { configured: false, masked: null },
            signingSecretConfigured: false,
            credentialState: 'missing',
            savedVersion: null,
            activeVersion: null,
            lastDelivery: null,
            lastTest: null,
        };
    };

    const response = await request(createApp(['notification:manage']), 'PUT', '/api/bot-notification/robots/101', {
        name: '运营通知',
        expectedConfigVersion: '4',
        enabled: false,
        userId: 999,
        requestId: 'fake-client-request',
        lockTimeoutMs: 1,
    });

    assert.equal(response.statusCode, 200);
    assert.equal(response.body.testCooldownUntil, '2026-09-07T10:45:00.000Z');
    assert.deepEqual(input, {
        id: '101',
        values: {
            payload: {
                name: '运营通知',
                expectedConfigVersion: '4',
                enabled: false,
            },
            userId: 7,
            requestId: 'req-bot',
        },
    });
});

test('bot notification robot test routes call the v2 test service and return persisted status', async () => {
    const testService = {
        sendTestNotification: async (values) => ({
            id: '501',
            requestId: values.requestId,
            robotId: values.robotId,
            messageType: values.messageType,
            status: 'pending',
            requestStartedAt: '2026-09-07T10:00:00.000Z',
            finishedAt: null,
            lastHttpStatus: null,
            lastProviderCode: null,
            lastErrorCode: null,
            lastProviderInfo: null,
        }),
        getTest: async (robotId, requestId) => ({
            id: '501',
            requestId,
            robotId,
            messageType: 'base',
            status: 'success',
            requestStartedAt: '2026-09-07T10:00:00.000Z',
            finishedAt: '2026-09-07T10:00:01.000Z',
            lastHttpStatus: 200,
            lastProviderCode: 200,
            lastErrorCode: null,
            lastProviderInfo: 'ok',
        }),
    };
    botNotificationRoutes._setServiceOverridesForTests({ testService });

    const accepted = await request(createApp(['notification:manage']), 'POST', '/api/bot-notification/robots/101/test', {
        expectedConfigVersion: '4',
        messageType: 'base',
        requestId: '22222222-2222-4222-8222-222222222222',
    });
    assert.equal(accepted.statusCode, 200);
    assert.equal(accepted.body.status, 'pending');
    assert.equal(accepted.body.robotId, '101');

    const fetched = await request(
        createApp(['notification:manage']),
        'GET',
        '/api/bot-notification/robots/101/tests/22222222-2222-4222-8222-222222222222',
    );
    assert.equal(fetched.statusCode, 200);
    assert.equal(fetched.body.status, 'success');
});

test('bot notification list routes return paged robots, business lines and deliveries', async () => {
    robotService.listRobots = async () => ({ items: [], nextCursor: null, total: 0 });
    robotService.listBusinessLines = async () => [{ id: 11, externalCode: 'GAMMA', displayName: 'GAMMA', operational: true }];
    deliveryQueryService.listDeliveries = async () => ({ items: [], nextCursor: null, total: 0 });

    const robots = await request(createApp(['notification:manage']), 'GET', '/api/bot-notification/robots');
    const lines = await request(createApp(['notification:manage']), 'GET', '/api/bot-notification/business-lines');
    const deliveries = await request(createApp(['notification:manage']), 'GET', '/api/bot-notification/deliveries');

    assert.deepEqual(robots.body, { items: [], nextCursor: null, total: 0 });
    assert.deepEqual(lines.body, [{ id: 11, externalCode: 'GAMMA', displayName: 'GAMMA', operational: true }]);
    assert.deepEqual(deliveries.body, { items: [], nextCursor: null, total: 0 });
});
