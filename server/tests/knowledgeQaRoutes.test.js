const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

// Replace authentication before the router is loaded; permission checks stay real.
const auth = require('../middleware/auth');
auth.authMiddleware = (req, res, next) => {
    const raw = req.headers['x-test-user'];
    if (!raw) return res.status(401).json({ error: '未授权' });
    req.user = JSON.parse(raw);
    next();
};
const { createKnowledgeQaRouter } = require('../routes/knowledgeQa');
const { mountAuthorizedRouter } = require('../authorization/routeRegistry');

const agent = { id: 2, authorization: { state: 'ready', isRoot: false, effectivePermissionKeys: ['knowledge:chat:use', 'email:view'] } };
const root = { id: 1, authorization: { state: 'ready', isRoot: true, effectivePermissionKeys: [] } };
const plain = { id: 3, authorization: { state: 'ready', isRoot: false, effectivePermissionKeys: ['email:view'] } };

function fakeModels() {
    const sources = [];
    return {
        sources,
        Email: { findByPk: async id => id === 7 ? { id: 7, accountId: 3, MailAccount: { id: 3, removedAt: null } }
            : id === 8 ? { id: 8, accountId: 4, MailAccount: { id: 4, removedAt: new Date() } } : null },
        MailAccount: {
            findAll: async () => [{ id: 3, email: 'a@x.com', externalCode: 'A' }, { id: 4, email: 'b@x.com', externalCode: null }],
            findByPk: async id => id === 3 ? { id: 3, removedAt: null } : null,
        },
        KnowledgeMailboxSource: {
            findAll: async () => sources,
            findOne: async ({ where }) => sources.find(row => row.accountId === where.accountId) || null,
            create: async values => { const row = { ...values, update: async v => Object.assign(row, v) }; sources.push(row); return row; },
        },
    };
}

async function withApp(options, run) {
    const app = express();
    app.use(express.json());
    const models = options.models || fakeModels();
    const router = createKnowledgeQaRouter({ models, feedbackService: options.feedbackService, qaService: options.qaService || { ask: async () => {}, listMessages: async () => [] },
        weknoraClient: options.weknoraClient || { listKnowledgeBases: async () => [{ id: 'kb', name: 'KB' }] } });
    mountAuthorizedRouter(app, '/api/knowledge-qa', 'knowledge-qa', router);
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const call = (method, path, { user, body } = {}) => new Promise((resolve, reject) => {
        const payload = body === undefined ? null : JSON.stringify(body);
        const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path: `/api/knowledge-qa${path}`,
            headers: { ...(user ? { 'x-test-user': JSON.stringify(user) } : {}), ...(payload ? { 'content-type': 'application/json' } : {}) } }, res => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', chunk => { text += chunk; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) }));
        });
        req.on('error', reject);
        req.end(payload);
    });
    try { await run(call, models); } finally { await new Promise(resolve => server.close(resolve)); }
}

test('chat routes require knowledge:chat:use; config routes require knowledge:config:manage', async () => {
    await withApp({}, async call => {
        assert.equal((await call('GET', '/emails/7/messages')).status, 401);
        assert.equal((await call('GET', '/emails/7/messages', { user: plain })).status, 403);
        assert.equal((await call('POST', '/emails/7/ask', { user: plain, body: {} })).status, 403);
        assert.equal((await call('GET', '/emails/7/messages', { user: agent })).status, 200);
        assert.equal((await call('GET', '/config/mailboxes', { user: agent })).status, 403);
        assert.equal((await call('GET', '/config/knowledge-bases', { user: agent })).status, 403);
        assert.equal((await call('PUT', '/config/mailboxes/3', { user: agent, body: {} })).status, 403);
        assert.equal((await call('GET', '/config/mailboxes', { user: root })).status, 200);
    });
});

test('feedback route requires authentication and chat permission before forwarding the authenticated user', async () => {
    const calls = [];
    await withApp({ feedbackService: async args => { calls.push(args); return { id: args.id, feedback: args.value, feedbackReason: args.reason, feedbackBy: args.user.id }; } }, async call => {
        assert.equal((await call('POST', '/messages/12/feedback', { body: { value: 'down' } })).status, 401);
        assert.equal((await call('POST', '/messages/12/feedback', { user: plain, body: { value: 'down' } })).status, 403);
        assert.equal(calls.length, 0);
        const response = await call('POST', '/messages/12/feedback', { user: agent, body: { value: 'down', reason: '答非所问', userId: 99 } });
        assert.equal(response.status, 200);
        assert.deepEqual(response.json(), { id: '12', feedback: 'down', feedbackReason: '答非所问', feedbackBy: agent.id });
        assert.equal(calls[0].user.id, agent.id);
    });
});

test('ask streams SSE events in order and forwards mode, question and user', async () => {
    let received;
    const findByPkCalls = [];
    const models = fakeModels();
    const origFindByPk = models.Email.findByPk;
    models.Email.findByPk = async (id, options) => {
        findByPkCalls.push({ id, options });
        return origFindByPk(id, options);
    };
    const qaService = {
        ask: async args => {
            received = args;
            args.send('status', { stage: 'searching' });
            args.send('references', [{ n: 1 }]);
            args.send('done', { messageId: 9, noMatch: false });
        },
        listMessages: async () => [],
    };
    await withApp({ models, qaService }, async call => {
        const response = await call('POST', '/emails/7/ask', { user: agent, body: { mode: 'question', question: '怎么退款' } });
        assert.equal(response.status, 200);
        assert.match(response.headers['content-type'], /text\/event-stream/);
        assert.equal(response.headers['x-accel-buffering'], 'no');
        const names = [...response.text.matchAll(/^event: (\w+)$/gm)].map(match => match[1]);
        assert.deepEqual(names, ['status', 'references', 'done']);
        assert.equal(received.mode, 'question');
        assert.equal(received.question, '怎么退款');
        assert.equal(received.user.id, 2);
        assert.equal(received.email.id, 7);
        assert.equal(findByPkCalls.length, 1);
        assert.ok(findByPkCalls[0].options.attributes.includes('receivedAt'));
    });
});

test('ask maps missing source to a JSON 409 and unknown or removed mail to 404 or lifecycle errors', async () => {
    const qaService = { ask: async () => { const e = new Error('这个邮箱还没有配置知识库'); e.statusCode = 409; throw e; }, listMessages: async () => [] };
    await withApp({ qaService }, async call => {
        const response = await call('POST', '/emails/7/ask', { user: agent, body: {} });
        assert.equal(response.status, 409);
        assert.deepEqual(response.json(), { error: '这个邮箱还没有配置知识库' });
        assert.equal((await call('POST', '/emails/99/ask', { user: agent, body: {} })).status, 404);
        assert.equal((await call('GET', '/emails/8/messages', { user: agent })).status, 409);
    });
});

test('messages are returned for any permitted user of the email', async () => {
    const qaService = { ask: async () => {}, listMessages: async id => [{ id: '1', emailId: id }] };
    await withApp({ qaService }, async call => {
        assert.deepEqual((await call('GET', '/emails/7/messages', { user: agent })).json(), { messages: [{ id: '1', emailId: 7 }] });
    });
});

test('clearing messages requires chat permission and deletes only that email', async () => {
    const cleared = [];
    const qaService = { ask: async () => {}, listMessages: async () => [], clearMessages: async id => { cleared.push(id); return 3; } };
    await withApp({ qaService }, async call => {
        assert.equal((await call('DELETE', '/emails/7/messages')).status, 401);
        assert.equal((await call('DELETE', '/emails/7/messages', { user: plain })).status, 403);
        assert.deepEqual(cleared, []);
        const response = await call('DELETE', '/emails/7/messages', { user: agent });
        assert.equal(response.status, 200);
        assert.deepEqual(response.json(), { deleted: 3 });
        assert.deepEqual(cleared, [7]);
        assert.equal((await call('DELETE', '/emails/99/messages', { user: agent })).status, 404);
        assert.equal((await call('DELETE', '/emails/8/messages', { user: agent })).status, 409);
        assert.deepEqual(cleared, [7]);
    });
});

test('config lists mailboxes, proxies knowledge bases and upserts a mailbox source', async () => {
    await withApp({}, async (call, models) => {
        const kb = '123e4567-e89b-42d3-a456-426614174000';
        let list = (await call('GET', '/config/mailboxes', { user: root })).json().mailboxes;
        assert.deepEqual(list.map(item => [item.accountId, item.name, item.enabled, item.knowledgeBaseIds]), [[3, 'a@x.com', false, []], [4, 'b@x.com', false, []]]);
        assert.deepEqual((await call('GET', '/config/knowledge-bases', { user: root })).json(), { knowledgeBases: [{ id: 'kb', name: 'KB' }] });

        const saved = await call('PUT', '/config/mailboxes/3', { user: root, body: { knowledgeBaseIds: [kb, kb], enabled: true } });
        assert.equal(saved.status, 200);
        assert.deepEqual(models.sources.map(row => [row.accountId, row.knowledgeBaseIds, row.enabled, row.updatedBy]), [[3, [kb], true, 1]]);
        await call('PUT', '/config/mailboxes/3', { user: root, body: { knowledgeBaseIds: [], enabled: false } });
        assert.equal(models.sources.length, 1);
        assert.equal(models.sources[0].enabled, false);
        list = (await call('GET', '/config/mailboxes', { user: root })).json().mailboxes;
        assert.equal(list[0].enabled, false);

        for (const body of [{ knowledgeBaseIds: ['not-a-uuid'], enabled: true }, { knowledgeBaseIds: [kb], enabled: 'yes' }, { enabled: true }]) {
            assert.equal((await call('PUT', '/config/mailboxes/3', { user: root, body })).status, 400);
        }
        assert.equal((await call('PUT', '/config/mailboxes/99', { user: root, body: { knowledgeBaseIds: [], enabled: true } })).status, 404);
    });
});

test('knowledge QA operations are registered with the expected permissions', () => {
    const { getOperationById } = require('../authorization/operationRegistry');
    assert.equal(getOperationById('knowledge-qa.post.emails.by-emailId.ask').permissionKey, 'knowledge:chat:use');
    assert.equal(getOperationById('knowledge-qa.get.emails.by-emailId.messages').permissionKey, 'knowledge:chat:use');
    for (const id of ['knowledge-qa.get.config.mailboxes', 'knowledge-qa.get.config.knowledge-bases', 'knowledge-qa.put.config.mailboxes.by-accountId']) {
        assert.equal(getOperationById(id).permissionKey, 'knowledge:config:manage');
    }
});

test('image route validates input, checks configured knowledge bases and passes bytes through', async () => {
    const KB = '11111111-2222-3333-4444-555555555555';
    const REF = 'resource://jHR29xdBLlokHPg1iB_9zg';
    const calls = [];
    const weknoraClient = { fetchImage: async args => { calls.push(args); return { contentType: 'image/png', body: Buffer.from([137, 80, 78, 71]) }; } };
    await withApp({ weknoraClient }, async (call, models) => {
        const url = (kb, ref) => `/images?kb=${encodeURIComponent(kb)}&ref=${encodeURIComponent(ref)}`;
        assert.equal((await call('GET', url(KB, REF))).status, 401);
        assert.equal((await call('GET', url(KB, REF), { user: plain })).status, 403);
        assert.equal((await call('GET', url(KB, 'resource://short'), { user: agent })).status, 400);
        assert.equal((await call('GET', url('nope', REF), { user: agent })).status, 400);
        assert.equal((await call('GET', url(KB, REF), { user: agent })).status, 403);
        models.sources.push({ accountId: 3, knowledgeBaseIds: [KB], enabled: false });
        assert.equal((await call('GET', url(KB, REF), { user: agent })).status, 403);
        models.sources[0].enabled = true;
        const ok = await call('GET', url(KB, REF), { user: agent });
        assert.equal(ok.status, 200);
        assert.equal(ok.headers['content-type'], 'image/png');
        assert.equal(ok.headers['cache-control'], 'private, max-age=86400');
        assert.equal(ok.headers['x-content-type-options'], 'nosniff');
        assert.equal(ok.headers['content-security-policy'], "default-src 'none'");
        assert.equal(calls.length, 1);
        assert.equal(calls[0].knowledgeBaseId, KB);
        assert.equal(calls[0].ref, REF);
    });
});
