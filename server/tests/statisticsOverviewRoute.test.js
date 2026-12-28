const test = require('node:test');
const assert = require('node:assert/strict');
const { Op } = require('sequelize');

const router = require('../routes/tickets');
const { findRoute: findRouteLayer } = require('./helpers/routeStack');
const { Email, EmailCategory, EmailTicket, MailAccount, sequelize } = require('../models');

function findRoute(method, path) {
    const layer = findRouteLayer(router, method, path);
    assert.ok(layer, `${method.toUpperCase()} ${path} should be registered`);
    return layer.route.stack;
}

function mockMethod(t, object, key, replacement) {
    const original = object[key];
    object[key] = replacement;
    t.after(() => {
        object[key] = original;
    });
}

test('statistics overview summary totals follow requested date range', async (t) => {
    const countWheres = [];
    mockMethod(t, Email, 'count', async ({ where }) => {
        countWheres.push(where);
        return countWheres.length;
    });
    mockMethod(t, Email, 'findAll', async () => []);
    mockMethod(t, EmailCategory, 'findAll', async () => []);
    mockMethod(t, EmailTicket, 'findAll', async () => []);
    mockMethod(t, MailAccount, 'findByPk', async () => ({ id: 1, removedAt: null }));
    mockMethod(t, sequelize, 'query', async () => []);

    const stack = findRoute('get', '/statistics/overview');
    const handler = stack.at(-1).handle;
    const res = {
        statusCode: 200,
        payload: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.payload = payload;
            return this;
        },
    };

    await handler({
        query: {
            accountId: '1',
            startDate: '2026-06-01',
            endDate: '2026-06-30',
        },
        user: { id: 1, authorization: { state: 'ready', isRoot: true } },
    }, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.payload.summary, {
        totalReceived: 1,
        totalSent: 2,
        todayNew: 3,
        pending: 4,
    });

    const [receivedWhere, sentWhere, , pendingWhere] = countWheres;
    const expectedStart = new Date('2026-06-01T00:00:00+08:00').toISOString();
    const expectedEnd = new Date('2026-06-30T23:59:59+08:00').toISOString();

    for (const where of [receivedWhere, sentWhere, pendingWhere]) {
        const scopedWhere = where[Op.and][0];
        assert.deepEqual(scopedWhere.accountId, { [Op.in]: [1] });
        assert.equal(scopedWhere.receivedAt[Op.gte].toISOString(), expectedStart);
        assert.equal(scopedWhere.receivedAt[Op.lte].toISOString(), expectedEnd);
    }

    assert.deepEqual(receivedWhere[Op.and][0].folder[Op.in], ['INBOX', '收件箱']);
    assert.deepEqual(pendingWhere[Op.and][0].folder[Op.in], ['INBOX', '收件箱']);
});

test('statistics overview uses INBOX folders and Asia/Shanghai timezone for trend, category, status, and hourly stats', async (t) => {
    const findAllCalls = [];
    let hourlyQuery = null;

    mockMethod(t, Email, 'count', async () => 0);
    mockMethod(t, Email, 'findAll', async (options) => {
        findAllCalls.push(options);
        return [];
    });
    mockMethod(t, EmailCategory, 'findAll', async () => []);
    mockMethod(t, EmailTicket, 'findAll', async () => []);
    mockMethod(t, MailAccount, 'findByPk', async () => ({ id: 1, removedAt: null }));
    mockMethod(t, sequelize, 'query', async (sql, options) => {
        hourlyQuery = { sql, options };
        return [];
    });

    const stack = findRoute('get', '/statistics/overview');
    const handler = stack.at(-1).handle;
    const res = { statusCode: 200, payload: null, status(c) { this.statusCode = c; return this; }, json(p) { this.payload = p; return this; } };

    await handler({
        query: { accountId: '1', startDate: '2026-11-01', endDate: '2026-11-30' },
        user: { id: 1, authorization: { state: 'ready', isRoot: true } },
    }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(findAllCalls.length, 3);
    const [trendCall, categoryCall, statusCall] = findAllCalls;
    assert.equal(trendCall.attributes[0][0].val, `DATE("receivedAt" AT TIME ZONE 'Asia/Shanghai')`);
    assert.deepEqual(categoryCall.where[Op.and][0].folder[Op.in], ['INBOX', '收件箱']);
    assert.deepEqual(statusCall.where[Op.and][0].folder[Op.in], ['INBOX', '收件箱']);
    assert.match(hourlyQuery.sql, /AT TIME ZONE 'Asia\/Shanghai'/);
    assert.deepEqual(hourlyQuery.options.replacements.inboxFolders, ['INBOX', '收件箱']);
});
