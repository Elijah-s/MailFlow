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

function userWithPermissions(keys, overrides = {}) {
    return {
        role: overrides.role || 'agent',
        department: overrides.department || null,
        authorization: {
            state: 'ready',
            isRoot: overrides.isRoot === true,
            group: overrides.group || null,
            position: overrides.position || null,
            effectivePermissionKeys: keys,
            sources: [],
            authorizationVersion: '1',
        },
    };
}

test('canUseReplyFaq and canManageReplyFaq follow agreed role boundaries', () => {
    assert.equal(permissions.canUseReplyFaq(userWithPermissions([], { role: 'superadmin', isRoot: true })), true);
    assert.equal(permissions.canUseReplyFaq(userWithPermissions(['reply-faq:use'])), true);
    assert.equal(permissions.canUseReplyFaq(userWithPermissions(['reply-faq:use'], { group: { kind: 'operations' } })), true);
    assert.equal(permissions.canUseReplyFaq(userWithPermissions(['reply-faq:use'], { group: { kind: 'support' } })), true);
    assert.equal(permissions.canUseReplyFaq({ role: 'admin', department: 'operations' }), false);

    assert.equal(permissions.canManageReplyFaq(userWithPermissions([], { role: 'superadmin', isRoot: true })), true);
    assert.equal(permissions.canManageReplyFaq(userWithPermissions(['reply-faq:manage'], { group: { kind: 'support' } })), true);
    assert.equal(permissions.canManageReplyFaq(userWithPermissions(['reply-faq:use'], { group: { kind: 'operations' } })), false);
    assert.equal(permissions.canManageReplyFaq(userWithPermissions(['reply-faq:use'])), false);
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
    const copyStack = findRoute('post', '/reply-faqs/manage/copy');
    const deleteStack = findRoute('delete', '/reply-faqs/manage/:id');
    const revisionsStack = findRoute('get', '/reply-faqs/manage/:id/revisions');
    const rollbackStack = findRoute('post', '/reply-faqs/manage/:id/revisions/:revision/rollback');

    assert.equal(getStack[1].handle.name, 'requireReplyFaqManage');
    assert.equal(postStack[1].handle.name, 'requireReplyFaqManage');
    assert.equal(copyStack[0].handle.name, 'authMiddleware');
    assert.equal(copyStack[1].handle.name, 'requireReplyFaqManage');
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
        email: 'alpha@example.com',
        externalCode: 'ALPHA',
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
        email: 'support@gamma.example.com',
        externalCode: 'GAMMA',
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

test('POST /reply-faqs/manage/copy copies selected FAQs with replacements, advisory lock, dedupe, and revision history', async () => {
    const stack = findRoute('post', '/reply-faqs/manage/copy');
    const handler = stack.at(-1).handle;

    const queryCalls = [];
    const bulkCreateFaqCalls = [];
    const bulkCreateRevisionCalls = [];
    let findAllStep = 0;

    const restores = [
        stubMethod(models.MailAccount, 'findByPk', async (id) => {
            if (Number(id) === 1) {
                return { id: 1, email: 'contact@alpha.example.com', externalCode: 'ALPHA', removedAt: null };
            }
            if (Number(id) === 13) {
                return { id: 13, email: 'support@delta.example.com', externalCode: 'DELTA', removedAt: null };
            }
            return null;
        }),
        stubMethod(models.sequelize, 'transaction', async (fn) => fn({ _tx: true })),
        stubMethod(models.sequelize, 'query', async (sql, opts) => {
            queryCalls.push({ sql, opts });
            return [];
        }),
        stubMethod(models.ReplyFaq, 'findAll', async () => {
            findAllStep += 1;
            if (findAllStep === 1) {
                // Source FAQs
                return [
                    {
                        id: 101,
                        accountId: 1,
                        category: '退款',
                        title: 'ALPHA 退款政策',
                        body: '感谢您支持 ALPHA，请访问 https://alpha.example.com/user-center 或联系 contact@alpha.example.com（价值 $10）。',
                        bodyZh: 'ALPHA 中文备注',
                        keywords: ['ALPHA', '退款'],
                        sortOrder: 0,
                        enabled: false,
                    },
                    {
                        id: 102,
                        accountId: 1,
                        category: '退款',
                        title: '已存在同名标题',
                        body: '这条在目标业务线已存在，应跳过',
                        bodyZh: null,
                        keywords: [],
                        sortOrder: 1,
                        enabled: true,
                    },
                ];
            }
            if (findAllStep === 2) {
                // Existing target FAQs
                return [
                    { id: 501, title: '已存在同名标题', sortOrder: 4 },
                ];
            }
            // Reloaded created FAQs
            return bulkCreateFaqCalls[0].map((row, idx) => ({
                ...row,
                id: 900 + idx,
                createdAt: '2026-12-10T03:00:00.000Z',
                updatedAt: '2026-12-10T03:00:00.000Z',
                account: { id: 13, email: 'support@delta.example.com', externalCode: 'DELTA' },
                creator: { id: 7, displayName: 'Alice' },
                updater: { id: 7, displayName: 'Alice' },
            }));
        }),
        stubMethod(models.ReplyFaq, 'bulkCreate', async (rows) => {
            bulkCreateFaqCalls.push(rows);
            return rows.map((row, idx) => ({ ...row, id: 900 + idx }));
        }),
        stubMethod(models.ReplyFaqRevision, 'bulkCreate', async (rows) => {
            bulkCreateRevisionCalls.push(rows);
            return rows;
        }),
    ];

    const req = {
        body: {
            sourceAccountId: 1,
            targetAccountId: 13,
            faqIds: [101, 102],
            replacements: [
                { from: 'ALPHA', to: 'DELTA' },
                { from: 'alpha.example.com', to: 'delta.example.com' },
                { from: 'contact@alpha.example.com', to: 'support@delta.example.com' },
                { from: '$10', to: '$&20' },
            ],
            duplicateMode: 'skip',
            targetEnabledMode: 'enable',
        },
        user: { id: 7, role: 'agent' },
    };
    const res = createResponse();

    try {
        await handler(req, res, error => { throw error; });
    } finally {
        for (const restore of restores.reverse()) restore();
    }

    assert.equal(res.statusCode, 201);
    assert.equal(res.body.createdCount, 1);
    assert.equal(res.body.skippedCount, 1);
    assert.equal(res.body.skipped[0].sourceFaqId, 102);

    // Advisory lock acquired for targetAccountId=13
    assert.equal(queryCalls.length, 1);
    assert.match(queryCalls[0].sql, /pg_advisory_xact_lock/);
    assert.equal(queryCalls[0].opts.replacements.accountId, 13);

    // Created row has single-pass longest-first replacement, literal $& preservation, sortOrder=5, enabled=true
    const createdRow = bulkCreateFaqCalls[0][0];
    assert.equal(createdRow.accountId, 13);
    assert.equal(createdRow.title, 'DELTA 退款政策');
    assert.equal(
        createdRow.body,
        '感谢您支持 DELTA，请访问 https://delta.example.com/user-center 或联系 support@delta.example.com（价值 $&20）。',
    );
    assert.equal(createdRow.bodyZh, 'DELTA 中文备注');
    assert.deepEqual(createdRow.keywords, ['DELTA', '退款']);
    assert.equal(createdRow.sortOrder, 5);
    assert.equal(createdRow.enabled, true);
    assert.equal(createdRow.metadata.copiedFrom.accountId, 1);
    assert.equal(createdRow.metadata.copiedFrom.faqId, 101);

    // Revision created with revision=1 and copy summary
    assert.equal(bulkCreateRevisionCalls.length, 1);
    assert.equal(bulkCreateRevisionCalls[0][0].revision, 1);
    assert.equal(bulkCreateRevisionCalls[0][0].changeType, 'create');
    assert.equal(bulkCreateRevisionCalls[0][0].changeSummary, '从 ALPHA 搬运创建');
});

test('POST /reply-faqs/manage/copy supports keep duplicate suffix, preserve enabled, and rejects invalid requests', async () => {
    const stack = findRoute('post', '/reply-faqs/manage/copy');
    const handler = stack.at(-1).handle;

    // 1. Same source & target rejected
    const sameRes = createResponse();
    await handler({ body: { sourceAccountId: 1, targetAccountId: 1, faqIds: [1] }, user: { id: 1 } }, sameRes, e => { throw e; });
    assert.equal(sameRes.statusCode, 400);
    assert.match(sameRes.body.error, /不能相同/);

    // 2. Non-positive / malformed faqIds rejected
    const badIdRes = createResponse();
    await handler({ body: { sourceAccountId: 1, targetAccountId: 2, faqIds: ['12abc'] }, user: { id: 1 } }, badIdRes, e => { throw e; });
    assert.equal(badIdRes.statusCode, 400);

    // 3. Keep mode appends safe suffix <= 200 chars & preserve mode keeps source enabled=false
    const longTitle = 'A'.repeat(198);
    const bulkRows = [];
    let step = 0;
    const restores = [
        stubMethod(models.MailAccount, 'findByPk', async (id) => ({
            id: Number(id),
            email: `a${id}@example.com`,
            externalCode: `B${id}`,
            removedAt: null,
        })),
        stubMethod(models.sequelize, 'transaction', async (fn) => fn({ _tx: true })),
        stubMethod(models.sequelize, 'query', async () => []),
        stubMethod(models.ReplyFaq, 'findAll', async () => {
            step += 1;
            if (step === 1) {
                return [{
                    id: 10,
                    accountId: 1,
                    category: null,
                    title: longTitle,
                    body: 'hello',
                    bodyZh: null,
                    keywords: [],
                    sortOrder: 0,
                    enabled: false,
                }];
            }
            if (step === 2) {
                return [{ id: 20, title: longTitle, sortOrder: 0 }];
            }
            return bulkRows[0].map((r, i) => ({ ...r, id: 700 + i }));
        }),
        stubMethod(models.ReplyFaq, 'bulkCreate', async (rows) => {
            bulkRows.push(rows);
            return rows.map((r, i) => ({ ...r, id: 700 + i }));
        }),
        stubMethod(models.ReplyFaqRevision, 'bulkCreate', async (rows) => rows),
    ];
    const keepRes = createResponse();
    try {
        await handler({
            body: {
                sourceAccountId: 1,
                targetAccountId: 2,
                faqIds: [10],
                duplicateMode: 'keep',
                targetEnabledMode: 'preserve',
            },
            user: { id: 3 },
        }, keepRes, e => { throw e; });
    } finally {
        for (const restore of restores.reverse()) restore();
    }

    assert.equal(keepRes.statusCode, 201);
    assert.equal(bulkRows[0][0].enabled, false);
    assert.ok(Array.from(bulkRows[0][0].title).length <= 200);
    assert.match(bulkRows[0][0].title, /\(副本\)$/);

    // 4. Missing / cross-account source FAQ rejected cleanly
    const missingRestores = [
        stubMethod(models.MailAccount, 'findByPk', async (id) => ({
            id: Number(id),
            email: `a${id}@example.com`,
            externalCode: `B${id}`,
            removedAt: null,
        })),
        stubMethod(models.sequelize, 'transaction', async (fn) => fn({ _tx: true })),
        stubMethod(models.sequelize, 'query', async () => []),
        stubMethod(models.ReplyFaq, 'findAll', async () => []),
    ];
    const missingRes = createResponse();
    try {
        await handler({
            body: { sourceAccountId: 1, targetAccountId: 2, faqIds: [999] },
            user: { id: 3 },
        }, missingRes, e => { throw e; });
    } finally {
        for (const restore of missingRestores.reverse()) restore();
    }
    assert.equal(missingRes.statusCode, 400);
    assert.match(missingRes.body.error, /不存在/);
});
