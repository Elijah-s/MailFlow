const test = require('node:test');
const assert = require('node:assert/strict');

const exportService = require('../services/agentWorkloadExportService');
const { findRoute: findRouteLayer } = require('./helpers/routeStack');

function createResponse() {
    return {
        statusCode: 200,
        body: null,
        headers: {},
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            return this;
        },
        setHeader(key, value) {
            this.headers[key] = value;
        },
        send(payload) {
            this.body = payload;
            return this;
        },
    };
}

function findRoute() {
    const router = require('../routes/tickets');
    const layer = findRouteLayer(router, 'get', '/statistics/agents/export');
    assert.ok(layer, 'GET /statistics/agents/export should be registered');
    return layer.route.stack;
}

function userWithPermissions(keys) {
    return {
        id: 9,
        role: 'agent',
        authorization: {
            state: 'ready',
            isRoot: false,
            group: { kind: 'customer_service' },
            position: 'leader',
            effectivePermissionKeys: keys,
            sources: [],
            authorizationVersion: '1',
        },
    };
}

function stubMethod(t, object, key, replacement) {
    const original = object[key];
    object[key] = replacement;
    t.after(() => {
        object[key] = original;
    });
}

test('agent workload export route installs auth then both runtime permission gates', () => {
    const stack = findRoute();
    assert.equal(stack.length, 4);
    assert.equal(stack[0].handle.name, 'authMiddleware');

    const analyticsDenied = createResponse();
    stack[1].handle(
        { user: userWithPermissions(['quality-review:view']) },
        analyticsDenied,
        () => assert.fail('analytics gate should reject')
    );
    assert.equal(analyticsDenied.statusCode, 403);

    let analyticsPassed = false;
    stack[1].handle(
        { user: userWithPermissions(['analytics:view']) },
        createResponse(),
        () => { analyticsPassed = true; }
    );
    assert.equal(analyticsPassed, true);

    const qualityDenied = createResponse();
    stack[2].handle(
        { user: userWithPermissions(['analytics:view']) },
        qualityDenied,
        () => assert.fail('quality gate should reject')
    );
    assert.equal(qualityDenied.statusCode, 403);

    let qualityPassed = false;
    stack[2].handle(
        { user: userWithPermissions(['quality-review:view']) },
        createResponse(),
        () => { qualityPassed = true; }
    );
    assert.equal(qualityPassed, true);
});

test('agent workload export route forwards filters and emits a Chinese-compatible XLSX download', async (t) => {
    const stack = findRoute();
    const handler = stack.at(-1).handle;
    const calls = [];
    stubMethod(t, exportService, 'createAgentWorkloadExport', async params => {
        calls.push(params);
        return {
            buffer: Buffer.from([1, 2, 3]),
            filename: '客服工作量_MBM_2026-07-01_2026-07-31.xlsx',
            mimeType: serviceMimeType(),
        };
    });
    const req = {
        user: { id: 1, authorization: { state: 'ready', isRoot: true } },
        query: { accountId: '1', startDate: '2026-07-01', endDate: '2026-07-31' },
    };
    stubMethod(t, require('../models').MailAccount, 'findByPk', async () => ({ id: 1, removedAt: null }));
    const res = createResponse();

    await handler(req, res);

    assert.deepEqual(calls, [req.query]);
    assert.equal(res.headers['Content-Type'], serviceMimeType());
    assert.match(res.headers['Content-Disposition'], /^attachment; filename="agent-workload\.xlsx";/);
    assert.match(res.headers['Content-Disposition'], /filename\*=UTF-8''%E5%AE%A2%E6%9C%8D/);
    assert.equal(res.headers['Content-Length'], '3');
    assert.deepEqual([...res.body], [1, 2, 3]);
});

test('agent workload export route returns validation errors without sending a file', async (t) => {
    const stack = findRoute();
    const handler = stack.at(-1).handle;
    stubMethod(t, exportService, 'createAgentWorkloadExport', async () => {
        throw Object.assign(new Error('单次最多导出 31 个自然日'), { status: 400 });
    });
    stubMethod(t, require('../models').MailAccount, 'findByPk', async () => ({ id: 1, removedAt: null }));
    stubMethod(t, console, 'error', () => {});
    const res = createResponse();

    await handler({ user: { id: 1, authorization: { state: 'ready', isRoot: true } }, query: { accountId: '1' } }, res);

    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, { error: '单次最多导出 31 个自然日' });
    assert.equal(res.headers['Content-Type'], undefined);
});

function serviceMimeType() {
    return exportService.XLSX_MIME_TYPE;
}
