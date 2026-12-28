const test = require('node:test');
const assert = require('node:assert/strict');
const qualityReviewService = require('../services/qualityReviewService');
const permissions = require('../middleware/permissions');

test('quality review route module loads with valid middleware', () => {
    assert.doesNotThrow(() => {
        const router = require('../routes/qualityReview');
        assert.equal(typeof router, 'function');
    });
});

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

function stubMethod(object, key, replacement) {
    const original = object[key];
    object[key] = replacement;
    return () => {
        object[key] = original;
    };
}

function findRoute(method, path) {
    const router = require('../routes/qualityReview');
    const layer = router.stack.find(item => item.route?.path === path && item.route.methods[method]);
    assert.ok(layer, `${method.toUpperCase()} ${path} should be registered`);
    return layer.route.stack;
}

function userWithPermissions(keys, overrides = {}) {
    return {
        role: overrides.role || 'agent',
        department: overrides.department || null,
        authorization: {
            state: 'ready',
            isRoot: overrides.isRoot === true,
            group: overrides.group || { kind: 'customer_service' },
            position: overrides.position || null,
            effectivePermissionKeys: keys,
            sources: [],
            authorizationVersion: '1',
        },
    };
}

test('quality review router is protected by auth and quality-review access middleware', () => {
    const router = require('../routes/qualityReview');

    assert.equal(router.stack[0].handle.name, 'authMiddleware');
    assert.equal(router.stack[1].handle.name, 'requireQualityReviewAccess');
    assert.equal(permissions.canAccessQualityReview(userWithPermissions([], { role: 'superadmin', isRoot: true })), true);
    assert.equal(permissions.canAccessQualityReview(userWithPermissions(['quality-review:view'], { group: { kind: 'support' } })), true);
    assert.equal(permissions.canAccessQualityReview(userWithPermissions(['quality-review:view'], { position: 'leader' })), true);
    assert.equal(permissions.canManageQualityReview(userWithPermissions(['quality-review:view'], { position: 'leader' })), false);
    assert.equal(permissions.canAccessQualityReview(userWithPermissions([])), false);
});

test('quality review write routes require manage middleware beyond view access', () => {
    const stack = findRoute('post', '/quality-review/cases/claim-next');
    assert.equal(stack[0].handle.name, 'requireQualityReviewManage');
});

test('case list route forwards req.user to service scope resolution', async () => {
    const stack = findRoute('get', '/quality-review/cases');
    const handler = stack.at(-1).handle;
    const req = {
        query: { accountId: '3', scope: 'mine_active' },
        user: { id: 99, role: 'agent', department: 'support' },
    };
    const res = createResponse();
    const restore = stubMethod(qualityReviewService, 'listCases', async (params, user) => ({ params, user }));

    try {
        await handler(req, res, error => { throw error; });
    } finally {
        restore();
    }

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.params, { accountId: '3', scope: 'mine_active' });
    assert.deepEqual(res.body.user, req.user);
});

test('handler list route is read-only and forwards query filters', async () => {
    const stack = findRoute('get', '/quality-review/handlers');
    const handler = stack.at(-1).handle;
    const req = {
        query: { accountId: '3', handlerGroup: 'agent', from: '2026-07-01', to: '2026-07-31' },
        user: { id: 99, role: 'agent', department: 'support' },
    };
    const res = createResponse();
    const restore = stubMethod(qualityReviewService, 'listReviewedHandlers', async params => ({ handlers: [], params }));

    try {
        await handler(req, res, error => { throw error; });
    } finally {
        restore();
    }

    assert.equal(stack.some(item => item.handle.name === 'requireQualityReviewManage'), false);
    assert.deepEqual(res.body.params, req.query);
});

test('case-summary route is read-only and forwards query filters', async () => {
    const stack = findRoute('get', '/quality-review/case-summary');
    const handler = stack.at(-1).handle;
    const req = {
        query: { accountId: '3', status: 'completed', dateField: 'reviewedAt' },
        user: { id: 99, role: 'agent', department: 'support' },
    };
    const res = createResponse();
    const restore = stubMethod(qualityReviewService, 'getCaseSummary', async params => ({ total: 0, passed: 0, failed: 0, failedRate: 0, params }));

    try {
        await handler(req, res, error => { throw error; });
    } finally {
        restore();
    }

    assert.equal(stack.some(item => item.handle.name === 'requireQualityReviewManage'), false);
    assert.deepEqual(res.body.params, req.query);
});

test('claim-next route passes authenticated reviewer id and filters to service', async () => {
    const stack = findRoute('post', '/quality-review/cases/claim-next');
    const handler = stack.at(-1).handle;
    const req = {
        body: {
            accountId: 3,
            limit: 10,
            filters: { handlerGroup: 'agent' },
        },
        user: { id: 99, role: 'agent', department: 'support' },
    };
    const res = createResponse();
    const calls = [];
    const restore = stubMethod(qualityReviewService, 'claimNextCases', async payload => {
        calls.push(payload);
        return { claimedCount: 2, skippedAlreadyClaimed: 0, skippedInactive: 0, cases: [] };
    });

    try {
        await handler(req, res, error => { throw error; });
    } finally {
        restore();
    }

    assert.equal(res.statusCode, 200);
    assert.deepEqual(calls[0], {
        accountId: 3,
        filters: { handlerGroup: 'agent' },
        limit: 10,
        userId: 99,
    });
    assert.equal(res.body.claimedCount, 2);
});

test('stats export route emits csv response from service stats', async () => {
    const stack = findRoute('get', '/quality-review/stats/export');
    const handler = stack.at(-1).handle;
    const req = {
        query: { accountId: '3', from: '2026-06-01', to: '2026-06-30' },
        user: { id: 99, role: 'agent', department: 'support' },
    };
    const res = createResponse();
    const restoreStats = stubMethod(qualityReviewService, 'getStats', async params => ({ params, rows: [] }));
    const restoreCategoryLabels = stubMethod(qualityReviewService, 'getCategoryLabelMap', async () => ({ account_refund: '（账户）退款问题' }));
    const restoreCsv = stubMethod(qualityReviewService, 'buildStatsCsv', (stats, categoryLabels) => `csv:${stats.params.accountId}:${categoryLabels.account_refund}`);

    try {
        await handler(req, res, error => { throw error; });
    } finally {
        restoreStats();
        restoreCategoryLabels();
        restoreCsv();
    }

    assert.equal(res.headers['Content-Type'], 'text/csv; charset=utf-8');
    assert.match(res.headers['Content-Disposition'], /quality-review-stats\.csv/);
    assert.equal(res.body, 'csv:3:（账户）退款问题');
});
