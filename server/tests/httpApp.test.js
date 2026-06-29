const test = require('node:test');
const assert = require('node:assert/strict');

const { createApp, createRuntimeState } = require('../app');

function findGetRoute(app, path) {
    const layer = app._router.stack.find(item => item.route?.path === path && item.route.methods.get);
    assert.ok(layer, `GET ${path} should be registered`);
    return layer.route.stack[0].handle;
}

function createResponse() {
    return {
        statusCode: 200,
        body: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            return this;
        },
    };
}

async function requestRegisteredGet(app, path) {
    const handler = findGetRoute(app, path);
    const res = createResponse();
    let nextError = null;

    await handler({ method: 'GET', path }, res, (error) => {
        nextError = error;
    });

    if (nextError) {
        throw nextError;
    }
    return res;
}

test('/api/health reports database connectivity without requiring readiness', async () => {
    const runtimeState = createRuntimeState();
    const app = createApp({
        runtimeState,
        sequelize: { authenticate: async () => {} },
    });

    const response = await requestRegisteredGet(app, '/api/health');

    assert.equal(response.statusCode, 200);
    assert.equal(response.body.status, 'ok');
    assert.equal(response.body.database, 'connected');
    assert.equal(response.body.ready, false);
});

test('/api/ready rejects traffic before bootstrap completes', async () => {
    const runtimeState = createRuntimeState();
    runtimeState.lastBootstrapError = { name: 'Error', message: 'bootstrap pending' };
    const app = createApp({
        runtimeState,
        sequelize: { authenticate: async () => {} },
    });

    const response = await requestRegisteredGet(app, '/api/ready');

    assert.equal(response.statusCode, 503);
    assert.equal(response.body.status, 'not_ready');
    assert.equal(response.body.ready, false);
    assert.deepEqual(response.body.error, { name: 'Error', message: 'bootstrap pending' });
});

test('/api/ready succeeds only after bootstrap and database checks pass', async () => {
    const runtimeState = createRuntimeState();
    runtimeState.ready = true;
    runtimeState.bootstrappedAt = '2026-05-26T00:00:00.000Z';
    runtimeState.backgroundTasks = { enabled: true, startedAt: runtimeState.bootstrappedAt, reason: null };
    const app = createApp({
        runtimeState,
        sequelize: { authenticate: async () => {} },
    });

    const response = await requestRegisteredGet(app, '/api/ready');

    assert.equal(response.statusCode, 200);
    assert.equal(response.body.status, 'ready');
    assert.equal(response.body.ready, true);
    assert.equal(response.body.bootstrappedAt, runtimeState.bootstrappedAt);
    assert.equal(response.body.knowledgeLoader, undefined);
});

test('/api/ready fails closed when the database becomes unavailable', async () => {
    const runtimeState = createRuntimeState();
    runtimeState.ready = true;
    const app = createApp({
        runtimeState,
        sequelize: {
            authenticate: async () => {
                throw new Error('database unavailable');
            },
        },
    });

    const response = await requestRegisteredGet(app, '/api/ready');

    assert.equal(response.statusCode, 503);
    assert.equal(response.body.status, 'not_ready');
    assert.equal(response.body.ready, false);
    assert.equal(response.body.database, 'disconnected');
    assert.deepEqual(response.body.error, { name: 'Error', message: 'database unavailable' });
});
