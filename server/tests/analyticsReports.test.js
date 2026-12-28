const test = require('node:test');
const assert = require('node:assert/strict');
const { Op } = require('sequelize');
const router = require('../routes/analytics');
const { findRoute } = require('./helpers/routeStack');
const { AnalyticsReport, Email, MailAccount, sequelize } = require('../models');
const { advisoryLockKeyParts } = require('../services/dbLocks');

const period = { accountId: 3, dateRangeStart: '2026-06-01', dateRangeEnd: '2026-06-07' };
const updatedAt = '2026-06-09T01:00:00.000Z';
const account = { id: 3, email: 'support@example.com' };
const futureExpiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
const saved = {
    ...period,
    id: 7,
    account,
    updatedAt,
    analysis: '原文',
    editedAnalysis: '人工版',
    shareToken: 'a'.repeat(22),
    shareExpiresAt: futureExpiry,
    shareRevokedAt: null,
};
const draft = {
    ...period,
    analysis: '新报告',
    reportData: {
        overallDedupe: {
            current: { uniqueSenders: 3, repeatSenderCount: 0, extraRepeatEmails: 0 },
            previous: { uniqueSenders: 2, repeatSenderCount: 0, extraRepeatEmails: 0 },
        },
    },
    snapshotMeta: { snapshotVersion: 1 },
};

const rootUser = {
    id: 8,
    employeeId: 'E0008',
    authorization: { state: 'ready', isRoot: true, effectivePermissionKeys: ['analytics:view', 'analytics:manage'] },
};

async function call(method, path, req) {
    const handler = findRoute(router, method, path).route.stack.at(-1).handle;
    const res = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
    };
    await handler({ user: rootUser, params: { id: '7' }, query: {}, ...req }, res);
    return res;
}
const post = body => call('post', '/save-report', { body });
const put = body => call('put', '/report/:id', { body });

function mockWrites(t, existing = saved) {
    const transaction = { LOCK: { UPDATE: 'UPDATE' } };
    const report = existing && { ...existing, updatedAt: new Date(updatedAt), update: t.mock.fn(async values => {
        Object.assign(report, values, { updatedAt: '2026-06-10T00:00:00.000Z' });
    }) };
    t.mock.method(MailAccount, 'findByPk', async () => account);
    t.mock.method(sequelize, 'transaction', async run => run(transaction));
    t.mock.method(sequelize, 'getDialect', () => 'postgres');
    const query = t.mock.method(sequelize, 'query', async () => []);
    const find = t.mock.method(AnalyticsReport, 'findOne', async () => report);
    const byId = t.mock.method(AnalyticsReport, 'findByPk', async () => report);
    const create = t.mock.method(AnalyticsReport, 'create', async values => ({ ...values, id: 9, updatedAt }));
    return { report, transaction, find, byId, create, query };
}

test('save and edit reject invalid bodies and malformed version or confirmation fields before writes', async t => {
    const { report } = mockWrites(t);
    for (const text of ['', '  ', null, 1, {}, '生成分析失败，请重试。', ' 生成分析失败，请重试 ']) {
        assert.equal((await post({ ...draft, analysis: text })).statusCode, 400);
        assert.equal((await post({ ...draft, editedAnalysis: text })).statusCode, 400);
        assert.equal((await put({ editedAnalysis: text })).statusCode, 400);
    }
    for (const invalid of [{ expectedReportId: '7' }, { replaceEditedAnalysis: 'true' }, { expectedUpdatedAt: 'yesterday' }]) {
        assert.equal((await post({ ...draft, ...invalid })).statusCode, 400);
    }
    assert.equal((await put({ editedAnalysis: '正文', expectedUpdatedAt: 42 })).statusCode, 400);
    assert.equal(report.update.mock.callCount(), 0);
});

test('save checks identity and version before asking for confirmation', async t => {
    const { report } = mockWrites(t);
    for (const expected of [{ expectedReportId: null }, { expectedReportId: 9 }, { expectedUpdatedAt: '2026-06-08T00:00:00Z' }]) {
        const res = await post({ ...draft, ...expected, replaceEditedAnalysis: true });
        assert.equal(res.statusCode, 409);
        assert.equal(res.body.code, 'REPORT_CONFLICT');
        assert.deepEqual(res.body.currentReport, { id: 7, updatedAt: report.updatedAt, hasEditedAnalysis: true });
    }
    const res = await post(draft);
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'EDITED_ANALYSIS_CONFIRM_REQUIRED');
    assert.equal(res.body.hasEditedAnalysis, true);
    assert.equal(res.body.updatedAt, report.updatedAt);
    assert.equal(report.update.mock.callCount(), 0);
});

test('confirmed regeneration locks the period and row, clears old edits and keeps legacy links', async t => {
    const { report, transaction, find, query } = mockWrites(t);
    const res = await post({ ...draft, expectedUpdatedAt: updatedAt, expectedReportId: 7, replaceEditedAnalysis: true });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(query.mock.calls[0].arguments, ['SELECT pg_advisory_xact_lock($1, $2)', {
        bind: advisoryLockKeyParts('analytics-report:3:2026-06-01:2026-06-07'), transaction,
    }]);
    assert.equal(find.mock.calls[0].arguments[0].lock, 'UPDATE');
    assert.equal(find.mock.calls[0].arguments[0].transaction, transaction);
    assert.equal(report.update.mock.callCount(), 1);
    assert.equal(report.update.mock.calls[0].arguments[1].transaction, transaction);
    assert.equal(report.editedAnalysis, null);
    assert.equal(report.analysis, draft.analysis);
    assert.deepEqual(report.reportData, draft.reportData);
    assert.deepEqual(report.snapshotMeta, draft.snapshotMeta);
    assert.equal(res.body.id, 7);
    assert.equal(res.body.updatedAt, report.updatedAt);
    assert.equal(res.body.hasEditedAnalysis, false);
    assert.equal(res.body.shareToken, saved.shareToken);
    assert.equal(res.body.shareUrl, '/share/' + saved.shareToken);
    assert.equal(res.body.shareState.active, true);
    assert.equal(res.body.editedAnalysisCleared, true);
});

test('save writes new manual content and generated snapshot together', async t => {
    const { report } = mockWrites(t);
    const res = await post({ ...draft, editedAnalysis: '自由格式', replaceEditedAnalysis: true });
    assert.equal(res.body.hasEditedAnalysis, true);
    assert.equal(res.body.editedAnalysisCleared, false);
    assert.equal(report.update.mock.callCount(), 1);
    assert.equal(report.analysis, draft.analysis);
    assert.equal(report.editedAnalysis, '自由格式');
});

test('save refuses a deleted version and creates a new draft once without auto-sharing', async t => {
    const { create, transaction } = mockWrites(t, null);
    const conflict = await post({ ...draft, expectedReportId: 7 });
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.body.code, 'REPORT_CONFLICT');
    assert.equal(conflict.body.currentReport, null);
    const res = await post({ ...draft, expectedReportId: null, editedAnalysis: '人工版' });
    assert.equal(res.body.shareToken, null);
    assert.equal(res.body.shareState.active, false);
    assert.equal(res.body.hasEditedAnalysis, true);
    assert.equal(create.mock.callCount(), 1);
    assert.equal(create.mock.calls[0].arguments[1].transaction, transaction);
});

test('edit locks the report before comparing timestamps and accepts plain text', async t => {
    const { byId, transaction, report } = mockWrites(t);
    const stale = await put({ editedAnalysis: '旧', expectedUpdatedAt: '2026-06-01T00:00:00Z' });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.body.code, 'REPORT_CONFLICT');
    assert.equal(report.update.mock.callCount(), 0);
    const res = await put({ editedAnalysis: '任意正文', expectedUpdatedAt: updatedAt });
    assert.equal(byId.mock.calls[0].arguments[1].lock.of, AnalyticsReport);
    assert.equal(report.update.mock.calls[0].arguments[1].transaction, transaction);
    assert.equal(res.body.editedAnalysis, '任意正文');
    assert.equal(res.body.updatedAt, report.updatedAt);
});

test('delete checks the displayed version under a report-only lock and accepts legacy requests', async t => {
    const { byId, transaction, report } = mockWrites(t);
    report.destroy = t.mock.fn(async () => {});
    const remove = req => call('delete', '/report/:id', req);
    assert.equal((await remove({ query: { expectedUpdatedAt: 'invalid' } })).statusCode, 400);
    assert.equal((await remove({ body: { expectedUpdatedAt: null } })).statusCode, 400);
    assert.equal(byId.mock.callCount(), 0);
    const stale = await remove({ body: { expectedUpdatedAt: '2026-06-01T00:00:00Z' } });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.body.code, 'REPORT_CONFLICT');
    assert.equal(stale.body.currentReport.id, 7);
    assert.equal(report.destroy.mock.callCount(), 0);
    const options = byId.mock.calls[0].arguments[1];
    assert.equal(options.transaction, transaction);
    assert.deepEqual(options.lock, { level: 'UPDATE', of: AnalyticsReport });
    assert.equal((await remove({ query: { expectedUpdatedAt: updatedAt } })).body.success, true);
    assert.equal(report.destroy.mock.calls[0].arguments[0].transaction, transaction);
    assert.equal((await remove({})).statusCode, 200);
    assert.equal(report.destroy.mock.callCount(), 2);
});

test('delete distinguishes a concurrently removed report from an unknown legacy ID', async t => {
    mockWrites(t, null);
    const missing = await call('delete', '/report/:id', { query: { expectedUpdatedAt: updatedAt } });
    assert.equal(missing.statusCode, 409);
    assert.equal(missing.body.code, 'REPORT_CONFLICT');
    assert.equal(missing.body.currentReport, null);
    assert.equal((await call('delete', '/report/:id', {})).statusCode, 404);
});

test('share reads retain both token lengths and block legacy failure text', async t => {
    t.mock.method(Email, 'findOne', async () => ({ count: 2 }));
    const find = t.mock.method(AnalyticsReport, 'findOne', async ({ where }) => ({
        ...saved, reportData: { ...draft.reportData, categoryStats: [{ category: 'account_refund' }] }, editedAnalysis: where.shareToken === 'badvalue' ? '生成分析失败，请重试。' : '手写版',
    }));
    const refunds = t.mock.method(Email, 'findAll', async () => []);
    const read = (token, user) => call('get', '/share/:token', { params: { token }, user });
    for (const token of ['abc12345', saved.shareToken]) {
        const res = await read(token, rootUser);
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.analysis, '手写版');
        assert.equal(res.body.reportData.overallDedupe.current.uniqueSenders, 3);
        assert.equal(find.mock.calls.at(-1).arguments[0].where.shareToken, token);
    }
    const range = refunds.mock.calls[0].arguments[0].where.receivedAt;
    assert.equal(range[Op.gte].toISOString(), '2026-05-31T16:00:00.000Z');
    assert.equal(range[Op.lt].toISOString(), '2026-06-07T16:00:00.000Z');
    assert.equal((await read('badvalue', rootUser)).statusCode, 404);
});

test('summary pages omit bodies and compare duplicate periods against one shared live baseline per request', async t => {
    t.mock.method(MailAccount, 'findByPk', async () => account);
    const rows = [saved, { ...saved, id: 6, editedAnalysis: ' ', snapshotMeta: { baseline: { currentTotal: 4 } } }];
    const aggregates = t.mock.method(Email, 'findOne', async () => ({ count: 2 }));
    const page = t.mock.method(AnalyticsReport, 'findAndCountAll', async () => ({ rows, count: 5 }));
    const res = await call('get', '/reports', { query: { accountId: '3', summaryOnly: '1', limit: '2', offset: '2' } });
    assert.deepEqual({ ...res.body, items: undefined }, { items: undefined, total: 5, limit: 2, offset: 2, hasMore: true });
    const options = page.mock.calls[0].arguments[0];
    assert.equal(options.limit, 2);
    assert.equal(options.offset, 2);
    assert.deepEqual(options.order, [['createdAt', 'DESC'], ['id', 'DESC']]);
    assert.equal(aggregates.mock.callCount(), 2);
    for (const field of ['analysis', 'editedAnalysis', 'reportData']) {
        assert.ok(!options.attributes.includes(field));
        assert.ok(!(field in res.body.items[0]));
    }
    assert.deepEqual(res.body.items.map(item => item.hasEditedAnalysis), [true, false]);
    assert.deepEqual(res.body.items.map(item => item.staleness.isStale), [false, true]);
    t.mock.method(AnalyticsReport, 'findAll', async () => rows);
    const legacy = await call('get', '/reports', { query: { accountId: '3' } });
    assert.deepEqual(legacy.body.map(item => item.analysis), ['人工版', '原文']);
    assert.equal(aggregates.mock.callCount(), 4);
    assert.equal((await call('get', '/reports', { query: { accountId: '3', offset: '-1' } })).statusCode, 400);
});

test('saved and exact-ID detail return version, effective content and snapshot and reject unavailable detail', async t => {
    t.mock.method(MailAccount, 'findByPk', async () => account);
    t.mock.method(Email, 'findOne', async () => ({ count: 2 }));
    t.mock.method(AnalyticsReport, 'findOne', async () => ({ ...saved, reportData: draft.reportData }));
    t.mock.method(AnalyticsReport, 'findByPk', async id => Number(id) === 7 ? { ...saved, reportData: draft.reportData }
        : { ...saved, account: { ...account, removedAt: new Date() } });
    for (const res of [await call('get', '/saved-report', { query: period }), await call('get', '/report/:id', {})]) {
        assert.equal(res.body.hasEditedAnalysis, true);
        assert.equal(res.body.updatedAt, updatedAt);
        assert.equal(res.body.analysis, '人工版');
        assert.deepEqual(res.body.reportData, draft.reportData);
    }
    assert.equal((await call('get', '/report/:id', { query: { accountId: '4' } })).statusCode, 404);
    assert.equal((await call('get', '/report/:id', { params: { id: '8' } })).body.code, 'ACCOUNT_REMOVED');
});
