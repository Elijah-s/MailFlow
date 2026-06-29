const test = require('node:test');
const assert = require('node:assert/strict');
const { Op } = require('sequelize');

const replyFaqRoutes = require('../routes/replyFaqs');
const permissions = require('../middleware/permissions');
const models = require('../models');

function stubMethod(object, key, replacement) {
    const original = object[key];
    object[key] = replacement;
    return () => {
        object[key] = original;
    };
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

function findRoute(method, path) {
    const layer = replyFaqRoutes.stack.find(item => item.route?.path === path && item.route.methods[method]);
    assert.ok(layer, `${method.toUpperCase()} ${path} should be registered`);
    return layer.route.stack;
}

test('canUseReplyFaq and canManageReplyFaq follow agreed role boundaries', () => {
    assert.equal(permissions.canUseReplyFaq({ role: 'superadmin' }), true);
    assert.equal(permissions.canUseReplyFaq({ role: 'admin', department: 'operations' }), true);
    assert.equal(permissions.canUseReplyFaq({ role: 'agent', department: 'agent' }), true);
    assert.equal(permissions.canUseReplyFaq({ role: 'agent', department: 'operations' }), true);
    assert.equal(permissions.canUseReplyFaq({ role: 'agent', department: 'support' }), true);

    assert.equal(permissions.canManageReplyFaq({ role: 'superadmin' }), true);
    assert.equal(permissions.canManageReplyFaq({ role: 'admin', department: 'operations' }), true);
    assert.equal(permissions.canManageReplyFaq({ role: 'agent', department: 'support' }), true);
    assert.equal(permissions.canManageReplyFaq({ role: 'agent', department: 'operations' }), false);
    assert.equal(permissions.canManageReplyFaq({ role: 'agent', department: 'agent' }), false);
});

test('available route is protected by auth and faq use middleware', () => {
    const stack = findRoute('get', '/reply-faqs/available');
    assert.equal(stack[0].handle.name, 'authMiddleware');
    assert.equal(stack[1].handle.name, 'requireReplyFaqUse');
    assert.equal(typeof stack.at(-1).handle, 'function');
});

test('manage routes are protected by faq manage middleware', () => {
    const getStack = findRoute('get', '/reply-faqs/manage');
    const postStack = findRoute('post', '/reply-faqs/manage');
    const deleteStack = findRoute('delete', '/reply-faqs/manage/:id');
    const revisionsStack = findRoute('get', '/reply-faqs/manage/:id/revisions');
    const rollbackStack = findRoute('post', '/reply-faqs/manage/:id/revisions/:revision/rollback');

    assert.equal(getStack[1].handle.name, 'requireReplyFaqManage');
    assert.equal(postStack[1].handle.name, 'requireReplyFaqManage');
    assert.equal(deleteStack[1].handle.name, 'requireReplyFaqManage');
    assert.equal(revisionsStack[1].handle.name, 'requireReplyFaqManage');
    assert.equal(rollbackStack[1].handle.name, 'requireReplyFaqManage');
});

test('available route resolves faq scope from email account instead of request accountId', async () => {
    const stack = findRoute('get', '/reply-faqs/available');
    const handler = stack.at(-1).handle;
    const req = {
        query: {
            emailId: '12',
            accountId: '999',
            q: 'refund',
        },
        user: { id: 1, role: 'agent', department: 'agent' },
    };
    const res = createResponse();
    const findAllCalls = [];

    const restoreEmail = stubMethod(models.Email, 'findByPk', async () => ({
        id: 12,
        accountId: 7,
    }));
    const restoreAccount = stubMethod(models.MailAccount, 'findByPk', async () => ({
        id: 7,
        email: 'support@example.com',
        externalCode: 'ACCOUNT_A',
    }));
    const restoreFaqs = stubMethod(models.ReplyFaq, 'findAll', async (options) => {
        findAllCalls.push(options);
        return [];
    });

    try {
        await handler(req, res, error => { throw error; });
    } finally {
        restoreEmail();
        restoreAccount();
        restoreFaqs();
    }

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.account.id, 7);
    assert.deepEqual(res.body.categories, []);
    assert.equal(findAllCalls[0].where.accountId, 7);
    assert.equal(findAllCalls[0].where.enabled, true);
    assert.equal(findAllCalls[1].where.accountId, 7);
    assert.equal(findAllCalls[1].where.enabled, true);
});

test('available route returns stable categories independent of current search and category filters', async () => {
    const stack = findRoute('get', '/reply-faqs/available');
    const handler = stack.at(-1).handle;
    const req = {
        query: {
            emailId: '12',
            accountId: '999',
            q: 'refund',
            category: '账号',
            enabled: 'false',
        },
        user: { id: 1, role: 'agent', department: 'agent' },
    };
    const res = createResponse();
    const findAllCalls = [];

    const restoreEmail = stubMethod(models.Email, 'findByPk', async () => ({
        id: 12,
        accountId: 7,
    }));
    const restoreAccount = stubMethod(models.MailAccount, 'findByPk', async () => ({
        id: 7,
        email: 'support@example-c.test',
        externalCode: 'ACCOUNT_C',
    }));
    const restoreFaqs = stubMethod(models.ReplyFaq, 'findAll', async (options) => {
        findAllCalls.push(options);
        if (findAllCalls.length === 1) {
            return [{
                id: 1,
                accountId: 7,
                category: '账号',
                title: '账号问题',
                body: 'body',
                keywords: [],
                sortOrder: 0,
                enabled: true,
                metadata: {},
            }];
        }

        return [
            { category: '退款' },
            { category: ' 账号 ' },
            { category: '' },
            { category: null },
            { category: '退款' },
            { category: '生成失败' },
        ];
    });

    try {
        await handler(req, res, error => { throw error; });
    } finally {
        restoreEmail();
        restoreAccount();
        restoreFaqs();
    }

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.account.id, 7);
    assert.equal(res.body.items.length, 1);
    assert.deepEqual(res.body.categories, ['生成失败', '退款', '账号']);

    const itemWhere = findAllCalls[0].where;
    assert.equal(itemWhere.accountId, 7);
    assert.equal(itemWhere.enabled, true);
    assert.equal(itemWhere.category, '账号');
    assert.ok(itemWhere[Op.and], 'item query should exclude soft-deleted rows and apply search');

    const categoryWhere = findAllCalls[1].where;
    assert.equal(categoryWhere.accountId, 7);
    assert.equal(categoryWhere.enabled, true);
    assert.equal(categoryWhere.category, undefined);
    assert.equal(categoryWhere.q, undefined);
    assert.ok(categoryWhere[Op.and], 'category query should exclude soft-deleted rows');
});
