'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const auth = require('../middleware/auth');
auth.authMiddleware = (req, res, next) => {
    if (!req.headers['x-test-user']) return res.status(401).json({ error: '未授权' });
    req.user = JSON.parse(req.headers['x-test-user']); next();
};
const { createKnowledgeAdminRouter } = require('../routes/knowledgeAdmin');
const { mountAuthorizedRouter } = require('../authorization/routeRegistry');

const root = { id: 1, authorization: { state: 'ready', isRoot: true, effectivePermissionKeys: [] } };
const ordinary = { id: 2, authorization: { state: 'ready', isRoot: false, effectivePermissionKeys: ['knowledge:config:manage'] } };
const endpoints = [['GET', '/knowledge-bases'], ['GET', '/documents'], ['POST', '/drafts'], ['POST', '/drafts/file'],
    ['GET', '/drafts/1'], ['POST', '/drafts/1/publish'], ['POST', '/drafts/1/discard'], ['GET', '/revisions'], ['POST', '/revisions/1/rollback'], ['POST', '/drafts/new-topic'], ['GET', '/documents/content'],
    ['GET', '/gaps'], ['POST', '/gaps/regroup'], ['POST', '/gaps/1/ignore'], ['POST', '/gaps/1/resolve'], ['POST', '/gaps/1/reopen'], ['POST', '/gaps/1/link-revision']];

async function withApp(run) {
    const app = express();
    app.use(express.json());
    const calls = [];
    const drafts = {};
    for (const name of ['listKnowledgeBases', 'documents', 'fromInstruction', 'fromNewTopic', 'fromFile', 'documentContent', 'get', 'discard', 'revisions', 'rollback']) {
        drafts[name] = async (...args) => { calls.push([name, ...args]); return name === 'listKnowledgeBases' || name === 'documents' || name === 'revisions' ? [] : { id: '1', status: 'draft' }; };
    }
    const gaps = {
        list: async options => { calls.push(['gaps.list', options]); return { topics: [], grouping: { status: 'idle', lastRunAt: null, error: null } }; },
        start: () => { calls.push(['gaps.start']); return { status: 'running' }; },
        change: async (...args) => { calls.push(['gaps.change', ...args]); return { id: args[0], status: 'resolved' }; },
    };
    mountAuthorizedRouter(app, '/api/knowledge-admin', 'knowledge-admin', createKnowledgeAdminRouter({ drafts, gaps,
        publisher: { start: async (...args) => { calls.push(['publish', ...args]); return { id: '1', status: 'publishing', publishStage: 'uploading' }; } } }));
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const call = (method, route, user, body) => fetch(`http://127.0.0.1:${server.address().port}/api/knowledge-admin${route}`, {
        method, headers: { ...(user ? { 'x-test-user': JSON.stringify(user) } : {}), ...(body && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}) },
        body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
    });
    try { await run(call, calls); } finally { await new Promise(resolve => server.close(resolve)); }
}

test('all admin endpoints reject unauthenticated and non-root users before business work', async () => {
    await withApp(async (call, calls) => {
        for (const [method, route] of endpoints) {
            assert.equal((await call(method, route)).status, 401);
            assert.equal((await call(method, route, ordinary)).status, 403);
        }
        assert.equal(calls.length, 0);
    });
});

test('root gap APIs preserve list/job wrappers and forward action identity and revision', async () => {
    await withApp(async (call, calls) => {
        const response = await call('GET', '/gaps?knowledgeBaseId=kb&status=all', root);
        assert.deepEqual(await response.json(), { topics: [], grouping: { status: 'idle', lastRunAt: null, error: null } });
        assert.deepEqual(calls.at(-1), ['gaps.list', { knowledgeBaseId: 'kb', status: 'all' }]);
        const regroup = await call('POST', '/gaps/regroup', root);
        assert.equal(regroup.status, 202);
        assert.deepEqual(await regroup.json(), { status: 'running' });
        for (const action of ['ignore', 'resolve', 'reopen']) {
            assert.equal((await call('POST', `/gaps/12/${action}`, root)).status, 200);
            assert.deepEqual(calls.at(-1), ['gaps.change', '12', action, 1]);
        }
        assert.equal((await call('POST', '/gaps/12/link-revision', root, { revisionId: '25' })).status, 200);
        assert.deepEqual(calls.at(-1), ['gaps.change', '12', 'link-revision', 1, '25']);
    });
});

test('root list wrappers and publish DTO follow the agreed contract', async () => {
    await withApp(async (call, calls) => {
        assert.deepEqual(await (await call('GET', '/knowledge-bases', root)).json(), { knowledgeBases: [] });
        assert.deepEqual(await (await call('GET', '/documents?knowledgeBaseId=kb', root)).json(), { documents: [] });
        assert.deepEqual(await (await call('GET', '/revisions?knowledgeBaseId=kb&fileName=x.md', root)).json(), { revisions: [] });
        const response = await call('POST', '/drafts/1/publish', root);
        assert.equal(response.status, 202);
        assert.deepEqual(await response.json(), { id: '1', status: 'publishing', publishStage: 'uploading' });
        assert.deepEqual(calls.at(-1), ['publish', '1', 1]);
    });
});

test('multipart route forwards one file and rejects the actual 20MB upload limit', async () => {
    await withApp(async (call, calls) => {
        const body = new FormData();
        body.append('knowledgeBaseId', 'kb'); body.append('newFileName', '新主题.md'); body.append('file', new Blob(['# 新主题']), 'upload.md');
        assert.equal((await call('POST', '/drafts/file', root, body)).status, 200);
        assert.equal(calls.at(-1)[1].file.buffer.toString(), '# 新主题');
        const huge = new FormData(); huge.append('file', new Blob([Buffer.alloc(20 * 1024 * 1024 + 1)]), 'huge.md');
        const response = await call('POST', '/drafts/file', root, huge);
        assert.equal(response.status, 413);
        assert.match((await response.json()).error, /20 MB/);
    });
});

test('new-topic route forwards the request and failures carry a stable code', async () => {
    await withApp(async (call, calls) => {
        assert.equal((await call('POST', '/drafts/new-topic', root, { knowledgeBaseId: 'kb', instruction: '新增发票问题', topicName: '发票' })).status, 200);
        assert.deepEqual(calls.at(-1), ['fromNewTopic', { knowledgeBaseId: 'kb', instruction: '新增发票问题', topicName: '发票', images: undefined, userId: 1 }]);
    });
    const app = express();
    app.use(express.json());
    const { failure } = require('../services/knowledgeAdmin/errors');
    const drafts = { fromInstruction: async () => { throw failure('没有找到要修改的文档', 422, 'TARGET_NOT_FOUND'); } };
    mountAuthorizedRouter(app, '/api/knowledge-admin', 'knowledge-admin', createKnowledgeAdminRouter({ drafts, publisher: {} }));
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/knowledge-admin/drafts`, { method: 'POST',
            headers: { 'x-test-user': JSON.stringify(root), 'content-type': 'application/json' }, body: JSON.stringify({ knowledgeBaseId: 'kb', instruction: 'x' }) });
        assert.equal(response.status, 422);
        assert.deepEqual(await response.json(), { error: '没有找到要修改的文档', code: 'TARGET_NOT_FOUND' });
    } finally { await new Promise(resolve => server.close(resolve)); }
});
