const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');

const { createApp } = require('../app');
const {
    assertGate0RouteInventory,
    assertFinalRouteInventory,
    authorizedRoute,
    mountAuthorizedRouter,
    getLayerAuthorizationMark,
    traverseAuthorizationLayers,
    useInfrastructure,
    authorizedFallback,
} = require('../authorization/routeRegistry');
const {
    buildInitialGrantSets,
    getPermissionCatalog,
    ROOT_ONLY,
    validatePermissionCatalog,
} = require('../authorization/permissionCatalog');
const {
    getOperationById,
    getOperationRegistry,
    validateOperationRegistry,
} = require('../authorization/operationRegistry');

async function requestHttp(app, path, options = {}) {
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
        return await new Promise((resolve, reject) => {
            const req = http.request({
                hostname: '127.0.0.1',
                port,
                path,
                method: options.method || 'GET',
                headers: options.headers || {},
            }, (res) => {
                let body = '';
                res.setEncoding('utf8');
                res.on('data', chunk => { body += chunk; });
                res.on('end', () => {
                    let parsedBody = body;
                    try {
                        parsedBody = body ? JSON.parse(body) : null;
                    } catch {
                        // Keep raw body.
                    }
                    resolve({
                        statusCode: res.statusCode,
                        headers: res.headers,
                        body: parsedBody,
                    });
                });
            });
            req.on('error', reject);
            req.end(options.body || null);
        });
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
}

const CURRENT_BASE_KEYS = [
    'ai:assist:use',
    'ai:chat:use',
    'ai:config:manage',
    'ai:config:view',
    'analytics:manage',
    'analytics:prompt:manage',
    'analytics:view',
    'announcement:manage',
    'dispute:query',
    'dispute:view',
    'email:assign',
    'email:delete',
    'email:view',
    'email:write',
    'external-api:manage',
    'external-api:view',
    'mail-account:manage',
    'mail-sync:manage',
    'notification:manage',
    'personnel:account:manage',
    'personnel:audit:view',
    'personnel:effective-access:view',
    'personnel:membership:manage',
    'personnel:policy:manage',
    'personnel:view',
    'quality-review:manage',
    'quality-review:view',
    'reply-audit:view',
    'reply-faq:manage',
    'reply-faq:use',
    'ticket-category:manage',
    'token-usage:view',
];

test('Gate 0 permission catalog is code-owned and matches approved initial grant shape', () => {
    validatePermissionCatalog();

    const catalog = getPermissionCatalog();
    assert.equal(catalog.length, 35);
    assert.deepEqual(catalog.map(row => row.key).sort(), [...CURRENT_BASE_KEYS,
        'email:compose', 'knowledge:chat:use', 'knowledge:config:manage'].sort());
    assert.equal(new Set(catalog.map(item => item.key)).size, catalog.length);
    assert.equal(catalog.some(item => item.key === 'notification:manage'), true);
    assert.equal(catalog.some(item => item.key === 'email:compose'), true);

    const grants = buildInitialGrantSets();
    assert.deepEqual(grants.customerServiceLeaderExtra.sort(), [
        'external-api:view',
        'quality-review:view',
        'token-usage:view',
    ]);
    assert.deepEqual(grants.rootOnly.sort(), ROOT_ONLY.slice().sort());
    assert.ok(ROOT_ONLY.includes('personnel:policy:manage'));
    assert.equal(grants.supportBase.includes('ai:chat:use'), false);
    assert.equal(grants.supportBase.includes('notification:manage'), true);
    assert.equal(grants.supportBase.includes('email:compose'), true);
    assert.equal(grants.customerServiceBase.includes('email:compose'), false);
    assert.equal(grants.operationsBase.includes('email:compose'), false);
    assert.equal(grants.operationsBase.includes('notification:manage'), true);
});

test('Gate 0 operation registry has explicit rationale for non-permission operations', () => {
    validateOperationRegistry();

    const ids = getOperationRegistry().map(item => item.id);
    assert.equal(ids.length, 220);
    assert.equal(getOperationById('api.post.emails.by-id.inline-image-token').permissionKey, 'email:view');
    assert.equal(getOperationById('upload.get.uploads.mail-inline.by-refId').permissionKey, 'email:view');
    assert.equal(getOperationById('personnel-authorization.put.users.by-id.email-assignment').permissionKey, 'personnel:membership:manage');
    assert.equal(getOperationById('personnel-authorization.put.users.by-id.email-assignment').rootOnly, true);
    assert.equal(getOperationById('reply-faq.post.reply-faqs.manage.copy').permissionKey, 'reply-faq:manage');
    assert.equal(getOperationById('api.post.emails.compose').permissionKey, 'email:compose');
    assert.equal(getOperationById('ai.post.ai.compose-polish-stream').permissionKey, 'email:compose');
    assert.deepEqual(ids.filter(id => id.startsWith('knowledge')).sort(), [
        'knowledge-admin.get.documents',
        'knowledge-admin.get.documents.content',
        'knowledge-admin.get.drafts.by-id',
        'knowledge-admin.get.gaps',
        'knowledge-admin.get.knowledge-bases',
        'knowledge-admin.get.revisions',
        'knowledge-admin.post.drafts',
        'knowledge-admin.post.drafts.by-id.discard',
        'knowledge-admin.post.drafts.by-id.publish',
        'knowledge-admin.post.drafts.file',
        'knowledge-admin.post.drafts.new-topic',
        'knowledge-admin.post.gaps.by-id.ignore',
        'knowledge-admin.post.gaps.by-id.link-revision',
        'knowledge-admin.post.gaps.by-id.reopen',
        'knowledge-admin.post.gaps.by-id.resolve',
        'knowledge-admin.post.gaps.regroup',
        'knowledge-admin.post.revisions.by-id.rollback',
        'knowledge-qa.delete.emails.by-emailId.messages',
        'knowledge-qa.get.config.knowledge-bases',
        'knowledge-qa.get.config.mailboxes',
        'knowledge-qa.get.emails.by-emailId.messages',
        'knowledge-qa.get.images',
        'knowledge-qa.post.emails.by-emailId.ask',
        'knowledge-qa.post.messages.by-id.feedback',
        'knowledge-qa.put.config.mailboxes.by-accountId',
    ]);
    assert.ok(ids.includes('http.not-found'));
    assert.ok(ids.includes('http.error'));
    assert.ok(ids.includes('runtime.health'));
    assert.ok(ids.includes('runtime.ready'));
    assert.ok(ids.includes('personnel-authorization.get.permissions.catalog'));
    assert.ok(ids.includes('bot-notification.get.config'));
    assert.ok(ids.includes('bot-notification.put.config'));
    assert.ok(ids.includes('bot-notification.post.preview'));
    assert.ok(ids.includes('bot-notification.post.test'));
    for (const id of [
        'bot-notification.get.settings', 'bot-notification.put.settings',
        'bot-notification.get.robots', 'bot-notification.post.robots',
        'bot-notification.get.robots.by-id', 'bot-notification.put.robots.by-id',
        'bot-notification.delete.robots.by-id', 'bot-notification.post.robots.by-id.test',
        'bot-notification.get.robots.by-id.tests.by-requestId',
        'bot-notification.get.business-lines', 'bot-notification.get.deliveries',
    ]) {
        assert.ok(ids.includes(id), `${id} must be registered`);
        assert.equal(getOperationById(id).permissionKey, 'notification:manage');
    }
});

test('personnel authorization read operations declare the same any-permission contract as runtime routes', () => {
    assert.deepEqual(getOperationById('personnel-authorization.get.personnel-groups').anyPermissionKeys, [
        'personnel:policy:manage',
        'personnel:membership:manage',
        'personnel:account:manage',
        'personnel:effective-access:view',
    ]);
    assert.deepEqual(getOperationById('personnel-authorization.get.personnel-groups.members').anyPermissionKeys,
        getOperationById('personnel-authorization.get.personnel-groups.by-id.members').anyPermissionKeys);
    assert.deepEqual(getOperationById('personnel-authorization.get.personnel-groups.by-id.members').anyPermissionKeys, [
        'personnel:policy:manage',
        'personnel:membership:manage',
        'personnel:account:manage',
    ]);
});

test('feature-off ordinary Mail inventory exposes only core consumers and hides optional extensions', () => {
    const app = createApp({ sequelize: { authenticate: async () => {} } });
    const inventory = traverseAuthorizationLayers(app);
    assert.deepEqual(inventory.unmarkedLayers, []); assert.deepEqual(inventory.invalidLayers, []);
    assert.throws(() => assertFinalRouteInventory(app), /Declared operation id is not mounted:/);

    assert.equal(inventory.directAppRoutes.length, 2);
    assert.equal(inventory.routerRoutes.length, 168);
    assert.equal(inventory.routerRoutes.every(route => route.kind === 'terminal-route' && route.id), true);
    assert.equal(inventory.terminalUses.length, 0);
    assert.equal(inventory.routerContainers.length, 14);
    assert.equal(inventory.routerRoutes.some(route => route.id === 'api.get.users.agents'), false);
    assert.equal(inventory.routerRoutes.some(route => route.path === '/users/agents'), false);
    assert.ok(inventory.routerContainers.some(container => container.id === 'personnel-authorization'));
    assert.equal(inventory.routerContainers.some(container => container.id === 'bot-notification'), false);
    assert.deepEqual(inventory.frameworkLayers.map(layer => layer.id), [
        'express-4.22.3.query',
        'express-4.22.3.expressInit',
    ]);
    assert.deepEqual(inventory.fallbacks.map(layer => layer.id), ['http.not-found', 'http.error']);

    const terminalIds = [
        ...inventory.directAppRoutes,
        ...inventory.routerRoutes,
        ...inventory.terminalUses,
        ...inventory.fallbacks,
    ].map(item => item.id).sort();
    const declaredIds = getOperationRegistry().map(item => item.id)
        .filter(id => !id.startsWith('knowledge-') && !id.startsWith('ai-reply.') && !id.startsWith('bot-notification.'))
        .sort();
    assert.deepEqual(terminalIds, declaredIds);
    assert.equal(inventory.routerContainers.some(row => row.id.startsWith('knowledge')), false);
});

test('Gate 0 traversal fails for undeclared terminal middleware', () => {
    const app = express();
    const child = express.Router();
    child.use('/unsafe', (req, res) => res.json({ ok: true }));
    mountAuthorizedRouter(app, '/api', 'api', child);
    authorizedFallback(app, 'not-found', 'http.not-found', (req, res) => res.status(404).json({ error: 'Not Found' }));
    authorizedFallback(app, 'error', 'http.error', (err, req, res, _next) => res.status(500).json({ error: 'Internal server error' }));

    const inventory = traverseAuthorizationLayers(app);
    assert.equal(inventory.unmarkedLayers.some(layer => layer.context === 'api' && layer.name === '<anonymous>'), true);
    assert.throws(() => assertGate0RouteInventory(app), /Unmarked non-route layers/);
});

test('Gate 0 traversal fails for undeclared concrete routes', () => {
    const app = express();
    app.get('/api/unsafe', (req, res) => res.json({ ok: true }));
    authorizedFallback(app, 'not-found', 'http.not-found', (req, res) => res.status(404).json({ error: 'Not Found' }));
    authorizedFallback(app, 'error', 'http.error', (err, req, res, _next) => res.status(500).json({ error: 'Internal server error' }));

    assert.throws(() => assertGate0RouteInventory(app), /Route layer is missing terminal-route marker/);
});

test('Gate 0 registration rejects unknown operation IDs', () => {
    const app = express();
    assert.throws(
        () => authorizedRoute(app, 'get', '/api/unsafe', 'unknown.operation', (req, res) => res.json({ ok: true })),
        /Unknown operation id/
    );
});

test('Gate 0 authorized all-method handlers remain route-shaped', () => {
    const app = express();
    authorizedRoute(app, 'all', '/api/health', 'runtime.health', (req, res) => res.json({ ok: true }));
    const routeLayer = app._router.stack.find(layer => layer.route?.path === '/api/health');

    assert.ok(routeLayer);
    assert.equal(routeLayer.route.methods.get, true);
    assert.equal(routeLayer.route.methods.post, true);
    assert.deepEqual(getLayerAuthorizationMark(routeLayer), {
        kind: 'terminal-route',
        id: 'runtime.health',
        method: 'all',
        path: '/api/health',
    });
});

test('Gate 0 traversal fails for undeclared app infrastructure', () => {
    const app = express();
    app.use((req, res, next) => next());
    authorizedFallback(app, 'not-found', 'http.not-found', (req, res) => res.status(404).json({ error: 'Not Found' }));
    authorizedFallback(app, 'error', 'http.error', (err, req, res, _next) => res.status(500).json({ error: 'Internal server error' }));

    assert.throws(() => assertGate0RouteInventory(app), /Unmarked non-route layers/);
});

test('Gate 0 not-found fallback returns stable safe JSON', async () => {
    const app = createApp({ sequelize: { authenticate: async () => {} } });

    const response = await requestHttp(app, '/api/does-not-exist');

    assert.equal(response.statusCode, 404);
    assert.match(response.headers['content-type'], /^application\/json/);
    assert.deepEqual(response.body, {
        error: 'Not Found',
        code: 'HTTP_NOT_FOUND',
        requestId: null,
    });
});

test('Gate 0 error fallback sanitizes production 5xx messages', async () => {
    const app = express();
    useInfrastructure(app, 'app.json-parser', 'JSON body parsing is non-terminal request infrastructure.', express.json());
    app.get('/boom', (req, res, next) => next(new Error('database password leaked')));
    authorizedFallback(app, 'not-found', 'http.not-found', (req, res) => res.status(404).json({ error: 'Not Found' }));
    authorizedFallback(app, 'error', 'http.error', require('../middleware/errorHandler'));

    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
        const response = await requestHttp(app, '/boom');
        assert.equal(response.statusCode, 500);
        assert.deepEqual(response.body, {
            error: 'Internal server error',
            code: 'HTTP_ERROR',
            requestId: null,
        });
    } finally {
        process.env.NODE_ENV = originalNodeEnv;
    }
});

test('feature-on Mail inventory mounts knowledge QA, AI reply, and bot notifications with full catalog coverage', () => {
    const prevKnowledge = process.env.KNOWLEDGE_ENABLED;
    const prevAiReply = process.env.AI_REPLY_SUGGESTIONS_ENABLED;
    const prevBot = process.env.BOT_NOTIFICATION_ENABLED;
    process.env.KNOWLEDGE_ENABLED = 'true';
    process.env.AI_REPLY_SUGGESTIONS_ENABLED = 'true';
    process.env.BOT_NOTIFICATION_ENABLED = 'true';
    try {
        const app = createApp({ sequelize: { authenticate: async () => {} } });
        assert.doesNotThrow(() => assertFinalRouteInventory(app));
        const ids = traverseAuthorizationLayers(app).routerRoutes.map(route => route.id);
        assert.ok(ids.includes('knowledge-qa.post.emails.by-emailId.ask'));
        assert.ok(ids.includes('knowledge-admin.post.drafts.by-id.publish'));
        assert.ok(ids.includes('knowledge-admin.get.gaps'));
        assert.ok(ids.includes('knowledge-admin.post.gaps.regroup'));
        assert.ok(ids.includes('knowledge-qa.post.messages.by-id.feedback'));
        assert.ok(ids.includes('bot-notification.get.settings'));
        assert.equal(ids.filter(id => id.startsWith('ai-reply.')).length, 8);
        assert.ok(ids.includes('ai-reply.post.emails.by-id.reply-suggestion.generate'));
        const aiReplyOperations = getOperationRegistry().filter(item => item.id.startsWith('ai-reply.'));
        assert.equal(aiReplyOperations.length, 8);
        assert.ok(aiReplyOperations.every(item => item.rootOnly === true));
    } finally {
        if (prevKnowledge === undefined) delete process.env.KNOWLEDGE_ENABLED; else process.env.KNOWLEDGE_ENABLED = prevKnowledge;
        if (prevAiReply === undefined) delete process.env.AI_REPLY_SUGGESTIONS_ENABLED; else process.env.AI_REPLY_SUGGESTIONS_ENABLED = prevAiReply;
        if (prevBot === undefined) delete process.env.BOT_NOTIFICATION_ENABLED; else process.env.BOT_NOTIFICATION_ENABLED = prevBot;
    }
});
