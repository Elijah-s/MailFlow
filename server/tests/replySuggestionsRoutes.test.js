'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
require('../middleware/auth').authMiddleware = (req, res, next) => {
    if (!req.headers['x-test-user']) return res.status(401).json({ error: '未授权' });
    req.user = JSON.parse(req.headers['x-test-user']); next();
};
const { createAiReplyRouter } = require('../routes/aiReply');
const { mountAuthorizedRouter } = require('../authorization/routeRegistry');
const agent = { id: 2, authorization: { state: 'ready', isRoot: false, effectivePermissionKeys: ['knowledge:chat:use', 'email:view'] } };
const root = { id: 1, authorization: { state: 'ready', isRoot: true, effectivePermissionKeys: [] } };
const cards = [
    ['GET', '/emails/1/reply-suggestion'],
    ['POST', '/emails/1/reply-suggestion/generate'],
    ['POST', '/reply-suggestions/1/insert'],
    ['POST', '/reply-suggestions/1/reject'],
    ['POST', '/reply-suggestions/1/regenerate'],
];
const config = [['GET', '/ai-reply/overview'], ['GET', '/ai-reply/settings'], ['PUT', '/ai-reply/settings']];
test('all eight routes deny missing auth and non-root users, and allow root', async () => {
    const calls = [], service = Object.fromEntries(['latest', 'generate', 'action', 'settings', 'updateSettings', 'overview'].map(name => [name, async args => { calls.push([name, args]); return { ok: true }; }]));
    const app = express(); app.use(express.json()); mountAuthorizedRouter(app, '/api', 'ai-reply', createAiReplyRouter({ service }));
    const server = http.createServer(app); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const call = (method, path, user) => fetch(`http://127.0.0.1:${server.address().port}/api${path}`, { method, headers: user ? { 'x-test-user': JSON.stringify(user) } : {} });
    try {
        for (const [method, path] of [...cards, ...config]) assert.equal((await call(method, path)).status, 401);
        for (const [method, path] of cards) for (const keys of [['knowledge:chat:use', 'email:view'], ['email:view'], ['knowledge:chat:use'], []]) {
            assert.equal((await call(method, path, { ...agent, authorization: { ...agent.authorization, effectivePermissionKeys: keys } })).status, 403);
        }
        for (const [method, path] of config) assert.equal((await call(method, path, { ...agent, authorization: { ...agent.authorization, effectivePermissionKeys: ['knowledge:config:manage'] } })).status, 403);
        assert.equal(calls.length, 0);
        for (const [method, path] of [...cards, ...config]) assert.equal((await call(method, path, root)).status, 200);
        assert.equal(calls.length, 8);
    } finally { await new Promise(resolve => server.close(resolve)); }
});
