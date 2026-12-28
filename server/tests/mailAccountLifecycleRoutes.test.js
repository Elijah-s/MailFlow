const test = require('node:test');
const assert = require('node:assert/strict');

const models = require('../models');
const apiRouter = require('../routes/api');
const { findRoute } = require('./helpers/routeStack');
const emailSender = require('../services/emailSender');
const imapIdleService = require('../services/imapIdleService');
const imapSync = require('../services/imapSync');

function routeHandler(method, path) {
    const layer = findRoute(apiRouter, method, path);
    assert.ok(layer, `missing ${method.toUpperCase()} ${path}`);
    return layer.route.stack.at(-1).handle;
}

function routeMiddleware(method, path, name) {
    const layer = findRoute(apiRouter, method, path);
    assert.ok(layer, `missing ${method.toUpperCase()} ${path}`);
    const middleware = layer.route.stack.find(item => item.handle.name === name);
    assert.ok(middleware, `missing middleware ${name} for ${method.toUpperCase()} ${path}`);
    return middleware.handle;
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
        externalCode: 'SUPPORT',
        removedAt: null,
        removedBy: null,
        imapHost: '1.1.1.1',
        smtpHost: '1.0.0.1',
        username: 'support@example.com',
        password: 'secret',
        isActive: true,
        async update(values) {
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

const completeInput = {
    email: ' Support@Example.com ',
    imapHost: '1.1.1.1',
    imapPort: 993,
    smtpHost: '1.0.0.1',
    smtpPort: 465,
    username: 'support@example.com',
    password: 'new-secret',
    externalCode: 'SUPPORT',
};

test('POST /accounts returns typed restore metadata for a removed identity', async () => {
    const removed = account({ removedAt: new Date('2026-07-25T00:00:00Z') });
    const transaction = { LOCK: { UPDATE: 'UPDATE' } };
    const res = responseRecorder();

    await withStubs([
        {
            target: models.sequelize,
            key: 'transaction',
            value: async callback => callback(transaction),
        },
        {
            target: models.sequelize,
            key: 'getDialect',
            value: () => 'sqlite',
        },
        { target: models.MailAccount, key: 'findOne', value: async () => removed },
    ], async () => {
        await routeHandler('post', '/accounts')({ body: completeInput }, res);
    });

    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'ACCOUNT_RESTORE_CONFIRMATION_REQUIRED');
    assert.deepEqual(res.body.details.account, {
        id: 7,
        email: 'support@example.com',
        externalCode: 'SUPPORT',
    });
});

test('POST /accounts restores the existing identity with fresh credentials', async () => {
    const events = [];
    const removed = account({
        removedAt: new Date('2026-07-25T00:00:00Z'),
        removedBy: 3,
        imapHost: null,
        smtpHost: null,
        username: null,
        password: null,
        isActive: false,
        async update(values) {
            events.push('update');
            Object.assign(this, values);
            return this;
        },
    });
    const transaction = { LOCK: { UPDATE: 'UPDATE' } };
    let idleAccount = null;
    const res = responseRecorder();
    const lockConnection = {
        async query(sql) {
            if (sql.includes('pg_advisory_unlock')) {
                events.push('unlock');
                return { rows: [{ unlocked: true }] };
            }
            events.push('lock');
            assert.match(sql, /pg_advisory_lock\(/);
            assert.doesNotMatch(sql, /_shared/);
            return { rows: [] };
        },
    };

    await withStubs([
        {
            target: models.sourceMutationSequelize,
            key: 'getDialect',
            value: () => 'postgres',
        },
        {
            target: models.sourceMutationSequelize,
            key: 'connectionManager',
            value: {
                getConnection: async () => lockConnection,
                releaseConnection: async connection => assert.equal(connection, lockConnection),
                destroyConnection: async () => assert.fail('restore lock connection must not be destroyed'),
            },
        },
        {
            target: models.sequelize,
            key: 'transaction',
            value: async callback => {
                events.push('transaction');
                return callback(transaction);
            },
        },
        {
            target: models.MailAccount,
            key: 'findOne',
            value: async () => {
                events.push('discover');
                return removed;
            },
        },
        {
            target: models.MailAccount,
            key: 'findByPk',
            value: async (id, options) => {
                events.push('reread');
                assert.equal(id, removed.id);
                assert.equal(options.transaction, transaction);
                assert.equal(options.lock, transaction.LOCK.UPDATE);
                return removed;
            },
        },
        {
            target: imapIdleService,
            key: 'syncAccount',
            value: async value => {
                idleAccount = value;
            },
        },
    ], async () => {
        await routeHandler('post', '/accounts')({
            body: { ...completeInput, restore: true },
        }, res);
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.restored, true);
    assert.equal(res.body.account.id, 7);
    assert.equal(removed.removedAt, null);
    assert.equal(removed.removedBy, null);
    assert.equal(removed.email, 'support@example.com');
    assert.equal(idleAccount, removed);
    assert.deepEqual(events, [
        'transaction',
        'discover',
        'lock',
        'transaction',
        'reread',
        'update',
        'unlock',
    ]);
});

test('POST /accounts re-reads the winner after a normalized email create race', async () => {
    const uniqueError = new Error('duplicate key');
    uniqueError.parent = { constraint: 'mail_account_normalized_email_unique_idx' };
    const removedWinner = account({ removedAt: new Date('2026-07-25T00:00:00Z') });
    const res = responseRecorder();

    await withStubs([
        {
            target: models.sequelize,
            key: 'transaction',
            value: async () => {
                throw uniqueError;
            },
        },
        { target: models.MailAccount, key: 'findOne', value: async () => removedWinner },
    ], async () => {
        await routeHandler('post', '/accounts')({ body: completeInput }, res);
    });

    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'ACCOUNT_RESTORE_CONFIRMATION_REQUIRED');
    assert.equal(res.body.details.account.id, 7);
});

test('POST /accounts retries only a derived external-code race', async () => {
    const uniqueError = new Error('duplicate key');
    uniqueError.parent = { constraint: 'mail_account_normalized_external_code_unique_idx' };
    const created = account({ id: 9, externalCode: 'SUPPORT2' });
    let attempts = 0;
    let synced = false;
    const res = responseRecorder();

    await withStubs([
        {
            target: models.sequelize,
            key: 'transaction',
            value: async () => {
                attempts += 1;
                if (attempts === 1) throw uniqueError;
                return created;
            },
        },
        {
            target: imapIdleService,
            key: 'syncAccount',
            value: async () => {
                synced = true;
            },
        },
    ], async () => {
        await routeHandler('post', '/accounts')({
            body: { ...completeInput, externalCode: '' },
        }, res);
    });

    assert.equal(attempts, 2);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.account.id, 9);
    assert.equal(synced, true);
});

test('removed accounts reject update and stored-credential connectivity tests', async () => {
    const removed = account({ removedAt: new Date('2026-07-25T00:00:00Z') });
    const updateRes = responseRecorder();
    const testRes = responseRecorder();

    await withStubs([
        {
            target: models.sequelize,
            key: 'transaction',
            value: async callback => callback({ LOCK: { UPDATE: 'UPDATE' } }),
        },
        { target: models.MailAccount, key: 'findByPk', value: async () => removed },
        { target: models.sourceMutationSequelize, key: 'getDialect', value: () => 'sqlite' },
    ], async () => {
        await routeHandler('put', '/accounts/:id')({
            params: { id: '7' },
            body: completeInput,
        }, updateRes);
        await routeHandler('post', '/accounts/test')({
            body: { accountId: 7 },
        }, testRes);
    });

    assert.equal(updateRes.statusCode, 409);
    assert.equal(updateRes.body.code, 'ACCOUNT_REMOVED');
    assert.equal(testRes.statusCode, 409);
    assert.equal(testRes.body.code, 'ACCOUNT_REMOVED');
});

test('connection update invalidates old IDLE and SMTP pools before restarting IDLE', async () => {
    const target = account({ imapPort: 993, smtpPort: 465 });
    const transaction = { LOCK: { UPDATE: 'UPDATE' } };
    const events = [];
    const res = responseRecorder();

    await withStubs([
        {
            target: models.sourceMutationSequelize,
            key: 'getDialect',
            value: () => 'sqlite',
        },
        {
            target: models.sequelize,
            key: 'transaction',
            value: async callback => callback(transaction),
        },
        { target: models.MailAccount, key: 'findByPk', value: async () => target },
        { target: models.AnalyticsAccountScopeGrant, key: 'destroy', value: async () => 0 },
        { target: models.MailAccount, key: 'findOne', value: async () => null },
        {
            target: imapIdleService,
            key: 'removeAccount',
            value: id => events.push(['idle-remove', id]),
        },
        {
            target: emailSender,
            key: 'evictPooledTransporter',
            value: id => events.push(['smtp-evict', id]),
        },
        {
            target: imapIdleService,
            key: 'syncAccount',
            value: async updated => events.push(['idle-sync', updated.id]),
        },
    ], async () => {
        await routeHandler('put', '/accounts/:id')({
            params: { id: '7' },
            body: { ...completeInput, password: 'rotated-secret' },
        }, res);
    });

    assert.equal(res.statusCode, 200);
    assert.deepEqual(events, [
        ['idle-remove', 7],
        ['smtp-evict', 7],
        ['idle-sync', 7],
    ]);
    assert.equal(target.password, 'rotated-secret');
});

test('stored-credential connectivity test acquires source lock before reading credentials', async () => {
    const removed = account({ removedAt: new Date('2026-07-25T00:00:00Z') });
    const events = [];
    const res = responseRecorder();

    await withStubs([
        {
            target: models.sourceMutationSequelize,
            key: 'getDialect',
            value: () => {
                events.push('lock');
                return 'sqlite';
            },
        },
        {
            target: models.MailAccount,
            key: 'findByPk',
            value: async () => {
                events.push('credentials');
                return removed;
            },
        },
    ], async () => {
        await routeHandler('post', '/accounts/test')({
            body: { accountId: 7 },
        }, res);
    });

    assert.deepEqual(events, ['lock', 'credentials']);
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'ACCOUNT_REMOVED');
});

test('DELETE /accounts/:id scrubs credentials and evicts runtime work', async () => {
    const target = account();
    const transaction = { LOCK: { UPDATE: 'UPDATE' } };
    const evicted = [];
    const res = responseRecorder();

    await withStubs([
        {
            target: models.sequelize,
            key: 'transaction',
            value: async callback => callback(transaction),
        },
        {
            target: models.sequelize,
            key: 'query',
            value: async (sql, options) => {
                assert.equal(sql, 'SELECT pg_advisory_xact_lock(7716, 1)');
                assert.equal(options.transaction, transaction);
                return [[]];
            },
        },
        {
            target: models.sourceMutationSequelize,
            key: 'getDialect',
            value: () => 'sqlite',
        },
        { target: models.MailAccount, key: 'findByPk', value: async () => target },
        { target: models.AnalyticsAccountScopeGrant, key: 'destroy', value: async () => 0 },
        {
            target: imapIdleService,
            key: 'removeAccount',
            value: id => evicted.push(['idle', id]),
        },
        {
            target: imapSync,
            key: 'removeAccount',
            value: id => evicted.push(['sync', id]),
        },
        {
            target: emailSender,
            key: 'evictPooledTransporter',
            value: id => evicted.push(['smtp', id]),
        },
    ], async () => {
        await routeHandler('delete', '/accounts/:id')({
            params: { id: '7' },
            user: { id: 4 },
        }, res);
    });

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, {
        success: true,
        state: 'removed',
        alreadyRemoved: false,
    });
    assert.equal(target.isActive, false);
    assert.equal(target.imapHost, null);
    assert.equal(target.smtpHost, null);
    assert.equal(target.username, null);
    assert.equal(target.password, null);
    assert.equal(target.removedBy, 4);
    assert.deepEqual(evicted, [['idle', 7], ['sync', 7], ['smtp', 7]]);
});

test('direct email mutations return ACCOUNT_REMOVED before route writes', async () => {
    const email = { id: 11, accountId: 7 };
    const removed = account({ removedAt: new Date('2026-07-25T00:00:00Z') });
    const res = responseRecorder();
    let nextCalled = false;

    await withStubs([
        { target: models.Email, key: 'findByPk', value: async () => email },
        { target: models.MailAccount, key: 'findByPk', value: async () => removed },
    ], async () => {
        await routeMiddleware('patch', '/emails/:id', 'requireMutableOperationalEmail')(
            { params: { id: '11' } },
            res,
            () => {
                nextCalled = true;
            },
        );
    });

    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'ACCOUNT_REMOVED');
    assert.equal(nextCalled, false);
});

test('reply returns ACCOUNT_REMOVED when removal wins after the route guard', async () => {
    const active = account();
    const removed = account({ removedAt: new Date('2026-07-25T00:00:00Z') });
    const originalEmail = {
        id: 11,
        accountId: 7,
        from: 'customer@example.com',
        subject: 'Question',
        messageId: '<original@example.com>',
        MailAccount: active,
    };
    let accountReads = 0;
    let createCalled = false;
    const res = responseRecorder();

    await withStubs([
        { target: models.Email, key: 'findByPk', value: async () => originalEmail },
        {
            target: models.Email,
            key: 'create',
            value: async () => {
                createCalled = true;
            },
        },
        {
            target: models.MailAccount,
            key: 'findByPk',
            value: async () => {
                accountReads += 1;
                return accountReads === 1 ? active : removed;
            },
        },
        {
            target: models.sourceMutationSequelize,
            key: 'getDialect',
            value: () => 'sqlite',
        },
    ], async () => {
        await routeHandler('post', '/emails/:id/reply')({
            params: { id: '11' },
            body: { content: 'Reply' },
            user: { id: 4 },
        }, res);
    });

    assert.equal(accountReads, 2);
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.body, {
        error: '该邮箱已解除接入，无法执行此操作',
        code: 'ACCOUNT_REMOVED',
    });
    assert.equal(createCalled, false);
});

test('forward returns ACCOUNT_REMOVED when removal wins after the route guard', async () => {
    const active = account();
    const removed = account({ removedAt: new Date('2026-07-25T00:00:00Z') });
    const originalEmail = {
        id: 11,
        accountId: 7,
        from: 'customer@example.com',
        fromName: 'Customer',
        to: 'support@example.com',
        subject: 'Question',
        receivedAt: new Date('2026-07-25T00:00:00Z'),
        MailAccount: active,
    };
    let createCalled = false;
    const res = responseRecorder();

    await withStubs([
        { target: models.Email, key: 'findByPk', value: async () => originalEmail },
        {
            target: models.Email,
            key: 'create',
            value: async () => {
                createCalled = true;
            },
        },
        { target: models.MailAccount, key: 'findByPk', value: async () => removed },
        {
            target: models.sourceMutationSequelize,
            key: 'getDialect',
            value: () => 'sqlite',
        },
    ], async () => {
        await routeHandler('post', '/emails/:id/forward')({
            params: { id: '11' },
            body: { to: 'other@example.com' },
            user: { id: 4 },
        }, res);
    });

    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.body, {
        error: '该邮箱已解除接入，无法执行此操作',
        code: 'ACCOUNT_REMOVED',
    });
    assert.equal(createCalled, false);
});

test('forward persistence uses the locked sender identity and ignores legacy event-sync failure', async () => {
    const active = account({ email: 'old@example.com' });
    const originalEmail = {
        id: 12,
        accountId: 7,
        from: 'customer@example.com',
        fromName: 'Customer',
        to: 'old@example.com',
        subject: 'Question',
        receivedAt: new Date('2026-07-25T00:00:00Z'),
        MailAccount: active,
        update: async () => {},
    };
    let createdFields = null;
    const res = responseRecorder();

    await withStubs([
        { target: models.sequelize, key: 'transaction', value: async fn => fn({ LOCK: { UPDATE: 'UPDATE' } }) },
        { target: models.sequelize, key: 'query', value: async () => [] },
        { target: models.Email, key: 'findByPk', value: async () => originalEmail },
        {
            target: models.Email,
            key: 'findOrCreate',
            value: async ({ defaults }) => {
                createdFields = defaults;
                return [{ id: 88, ...defaults }, true];
            },
        },
        {
            target: models.Email,
            key: 'create',
            value: async fields => {
                createdFields = fields;
                return { id: 88, ...fields };
            },
        },
        { target: models.MailAccount, key: 'findByPk', value: async () => active },
        {
            target: models.EmailTicket,
            key: 'findAll',
            value: async () => {
                throw new Error('event store unavailable');
            },
        },
        {
            target: emailSender,
            key: 'sendForward',
            value: async () => ({
                messageId: '<forwarded@example.com>',
                response: 'queued',
                senderEmail: 'rotated@example.com',
            }),
        },
    ], async () => {
        await routeHandler('post', '/emails/:id/forward')({
            params: { id: '12' },
            body: { to: 'other@example.com' },
            user: { id: 4 },
        }, res);
    });

    assert.equal(res.statusCode, 200);
    assert.equal(active.email, 'old@example.com');
    assert.equal(createdFields.from, 'rotated@example.com');
    assert.equal(createdFields.fromName, 'rotated');
});

test('new external API keys reject removed account IDs without creating a key', async () => {
    const removed = account({ removedAt: new Date('2026-07-25T00:00:00Z') });
    let createCalled = false;
    const res = responseRecorder();

    await withStubs([
        { target: models.MailAccount, key: 'findByPk', value: async () => removed },
        {
            target: models.ExternalApiKey,
            key: 'create',
            value: async () => {
                createCalled = true;
            },
        },
    ], async () => {
        await routeHandler('post', '/external-api-keys')({
            body: { name: 'removed-line', accountId: 7 },
            user: { id: 3 },
        }, res);
    });

    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'ACCOUNT_REMOVED');
    assert.equal(createCalled, false);
});

test('external API key management list hides removed account integrations', async () => {
    let queryOptions = null;
    const res = responseRecorder();

    await withStubs([
        {
            target: models.MailAccount,
            key: 'findAll',
            value: async () => [{ id: 1 }],
        },
        {
            target: models.ExternalApiKey,
            key: 'findAll',
            value: async options => {
                queryOptions = options;
                return [];
            },
        },
    ], async () => {
        await routeHandler('get', '/external-api-keys')({
            user: { id: 1, authorization: { state: 'ready', isRoot: true } },
            query: {},
        }, res);
    });

    const accountInclude = queryOptions.include.find(include => include.as === 'account');
    assert.deepEqual(accountInclude.where, { removedAt: null });
    assert.equal(accountInclude.required, true);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { keys: [] });
});

test('account-scoped dispute routes reject removed accounts', async () => {
    const removed = account({ removedAt: new Date('2026-07-25T00:00:00Z') });
    const res = responseRecorder();

    await withStubs([
        { target: models.MailAccount, key: 'findByPk', value: async () => removed },
    ], async () => {
        await routeHandler('get', '/dispute-logs')({
            query: { accountId: '7' },
        }, res);
    });

    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'ACCOUNT_REMOVED');
});
