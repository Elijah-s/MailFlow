const test = require('node:test');
const assert = require('node:assert/strict');

const models = require('../models');
const apiRouter = require('../routes/api');
const { findRoute } = require('./helpers/routeStack');
const imapIdleService = require('../services/imapIdleService');

function routeHandler(method, path) {
    const layer = findRoute(apiRouter, method, path);
    assert.ok(layer, `missing ${method.toUpperCase()} ${path}`);
    return layer.route.stack.at(-1).handle;
}

function responseRecorder() {
    return {
        statusCode: 200,
        body: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(body) {
            this.body = body;
            return this;
        },
    };
}

function account(overrides = {}) {
    return {
        id: 7,
        email: 'support@example.com',
        imapHost: 'imap.example.com',
        imapPort: 993,
        smtpHost: 'smtp.example.com',
        smtpPort: 465,
        username: 'support@example.com',
        password: 'plain-secret',
        isActive: true,
        folders: ['INBOX'],
        externalCode: 'SUPPORT',
        aiReplySignatureName: null,
        removedAt: null,
        async update(values, options = {}) {
            this.lastUpdateOptions = options;
            Object.assign(this, values);
            return this;
        },
        ...overrides,
    };
}

async function withStubs(stubs, callback) {
    const originals = stubs.map(({ target, key }) => ({ target, key, value: target[key] }));
    for (const { target, key, value } of stubs) target[key] = value;
    try {
        return await callback();
    } finally {
        for (const { target, key, value } of originals) target[key] = value;
    }
}

function completeUpdate(signature = 'AlphaApp(AlphaBrand)') {
    return {
        email: 'support@example.com',
        imapHost: 'imap.example.com',
        imapPort: 993,
        smtpHost: 'smtp.example.com',
        smtpPort: 465,
        username: 'support@example.com',
        isActive: true,
        externalCode: 'SUPPORT',
        aiReplySignatureName: signature,
    };
}

test('signature-only account update is audited, safely serialized, and does not reconnect IMAP', async () => {
    const target = account();
    const transaction = { id: 'tx', LOCK: { UPDATE: 'UPDATE' } };
    const auditCalls = [];
    let syncCalls = 0;
    const res = responseRecorder();

    await withStubs([
        { target: models.sourceMutationSequelize, key: 'getDialect', value: () => 'sqlite' },
        { target: models.sequelize, key: 'transaction', value: async callback => callback(transaction) },
        { target: models.MailAccount, key: 'findByPk', value: async () => target },
        { target: models.MailAccount, key: 'findOne', value: async () => target },
        {
            target: models.AuditLog,
            key: 'create',
            value: async (values, options) => auditCalls.push({ values, options }),
        },
        {
            target: imapIdleService,
            key: 'syncAccount',
            value: async () => {
                syncCalls += 1;
            },
        },
    ], async () => {
        await routeHandler('put', '/accounts/:id')({
            params: { id: '7' },
            body: completeUpdate(),
            user: { id: 4, username: 'manager' },
            headers: { 'user-agent': 'test-agent' },
            ip: '127.0.0.1',
        }, res);
    });

    assert.equal(res.statusCode, 200);
    assert.equal(target.aiReplySignatureName, 'AlphaApp(AlphaBrand)');
    assert.equal(syncCalls, 0);
    assert.equal(auditCalls.length, 1);
    assert.equal(auditCalls[0].options.transaction, transaction);
    assert.equal(auditCalls[0].values.resourceId, 7);
    assert.equal(res.body.account.effectiveAiReplySignatureName, 'AlphaApp(AlphaBrand)');
    assert.equal(Object.hasOwn(res.body.account, 'password'), false);
});

test('connection-field account update still reconnects IMAP', async () => {
    const target = account();
    const transaction = { id: 'tx', LOCK: { UPDATE: 'UPDATE' } };
    let syncCalls = 0;
    const res = responseRecorder();

    await withStubs([
        { target: models.sourceMutationSequelize, key: 'getDialect', value: () => 'sqlite' },
        { target: models.sequelize, key: 'transaction', value: async callback => callback(transaction) },
        { target: models.MailAccount, key: 'findByPk', value: async () => target },
        { target: models.MailAccount, key: 'findOne', value: async () => target },
        { target: models.AuditLog, key: 'create', value: async () => ({}) },
        { target: imapIdleService, key: 'syncAccount', value: async () => { syncCalls += 1; } },
    ], async () => {
        await routeHandler('put', '/accounts/:id')({
            params: { id: '7' },
            body: { ...completeUpdate(null), imapHost: '1.1.1.1' },
            user: { id: 4 },
            headers: {},
        }, res);
    });

    assert.equal(res.statusCode, 200);
    assert.equal(syncCalls, 1);
});

test('invalid signature is rejected before starting an account transaction', async () => {
    let transactionCalls = 0;
    const res = responseRecorder();

    await withStubs([
        {
            target: models.sequelize,
            key: 'transaction',
            value: async () => {
                transactionCalls += 1;
            },
        },
    ], async () => {
        await routeHandler('put', '/accounts/:id')({
            params: { id: '7' },
            body: completeUpdate('AlphaApp\nAlphaBrand'),
            headers: {},
        }, res);
    });

    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, 'INVALID_AI_REPLY_SIGNATURE_NAME');
    assert.equal(transactionCalls, 0);
});

test('audit failure rolls back a signature update and returns an error', async () => {
    const target = account();
    const snapshot = { ...target };
    const transaction = { id: 'tx', LOCK: { UPDATE: 'UPDATE' } };
    const res = responseRecorder();

    await withStubs([
        { target: models.sourceMutationSequelize, key: 'getDialect', value: () => 'sqlite' },
        {
            target: models.sequelize,
            key: 'transaction',
            value: async callback => {
                try {
                    return await callback(transaction);
                } catch (error) {
                    Object.assign(target, snapshot);
                    throw error;
                }
            },
        },
        { target: models.MailAccount, key: 'findByPk', value: async () => target },
        { target: models.MailAccount, key: 'findOne', value: async () => target },
        {
            target: models.AuditLog,
            key: 'create',
            value: async () => {
                throw new Error('audit unavailable');
            },
        },
    ], async () => {
        await routeHandler('put', '/accounts/:id')({
            params: { id: '7' },
            body: completeUpdate(),
            user: { id: 4 },
            headers: {},
        }, res);
    });

    assert.equal(res.statusCode, 500);
    assert.equal(target.aiReplySignatureName, null);
});
