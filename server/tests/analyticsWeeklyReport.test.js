const test = require('node:test');
const assert = require('node:assert/strict');
const { Op } = require('sequelize');

const router = require('../routes/analytics');
const { findRoute: findRouteLayer } = require('./helpers/routeStack');
const { Email, EmailCategory, MailAccount } = require('../models');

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

test('weekly-report counts all INBOX incoming emails and groups daily trend in Asia/Shanghai', async (t) => {
    const countCalls = [];
    const findAllCalls = [];

    mockMethod(t, MailAccount, 'findByPk', async () => ({
        id: 1,
        email: 'contact@alpha.example.com',
        externalCode: 'ALPHA',
        removedAt: null,
    }));
    mockMethod(t, EmailCategory, 'findAll', async () => []);
    mockMethod(t, Email, 'count', async (options) => {
        countCalls.push(options);
        return countCalls.length === 1 ? 1882 : 1905;
    });
    mockMethod(t, Email, 'findAll', async (options) => {
        findAllCalls.push(options);
        if (options.attributes?.[0]?.[1] === 'date') {
            return [{ date: '2026-11-01', count: '60' }];
        }
        return [];
    });

    const stack = findRoute('get', '/weekly-report');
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
            weekStart: '2026-11-01',
            weekEnd: '2026-11-02',
        },
        user: { id: 1, authorization: { state: 'ready', isRoot: true } },
    }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.summary.current.total, 1882);
    assert.equal(res.payload.summary.previous.total, 1905);

    // Totals must include all INBOX emails (no category NOT IN filter)
    assert.equal(countCalls.length, 2);
    assert.equal(countCalls[0].where.receivedAt[Op.gte].toISOString(), '2026-10-31T16:00:00.000Z');
    assert.equal(countCalls[0].where.receivedAt[Op.lt].toISOString(), '2026-11-02T16:00:00.000Z');
    assert.equal(countCalls[1].where.receivedAt[Op.lt].toISOString(), '2026-10-31T16:00:00.000Z');
    for (const call of countCalls) {
        assert.equal(call.where.category, undefined);
        assert.deepEqual(call.where.folder[Op.in], ['INBOX', '收件箱']);
    }

    // Daily trend must use single AT TIME ZONE 'Asia/Shanghai' (never double UTC -> Asia/Shanghai)
    const trendCall = findAllCalls.find(call => call.attributes?.[0]?.[1] === 'date');
    assert.ok(trendCall, 'dailyTrend query should run');
    assert.equal(trendCall.attributes[0][0].val, `DATE("receivedAt" AT TIME ZONE 'Asia/Shanghai')`);
    assert.equal(trendCall.group[0].val, `DATE("receivedAt" AT TIME ZONE 'Asia/Shanghai')`);

    // Sender stats queries must also include all INBOX emails (no category filter)
    const senderCalls = findAllCalls.filter(call =>
        Array.isArray(call.attributes) && call.attributes.length === 1 && call.attributes[0] === 'from'
    );
    assert.equal(senderCalls.length, 2);
    for (const call of senderCalls) {
        assert.equal(call.where.category, undefined);
    }

    assert.deepEqual(
        res.payload.dailyTrend.map(point => ({ date: point.date, count: point.count })),
        [
            { date: '2026-11-01', count: 60 },
            { date: '2026-11-02', count: 0 },
        ],
    );
});
