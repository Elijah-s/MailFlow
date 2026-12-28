const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
const jwt = require('jsonwebtoken');

const models = require('../models');
const authorizationService = require('../authorization/authorizationService');
const { JWT_SECRET } = require('../middleware/auth');
const analyticsScopeService = require('../services/analyticsScopeService');
const {
    SHARE_TOKEN_LENGTH,
    DEFAULT_SHARE_EXPIRY_DAYS,
    generateSecureShareToken,
    parseShareExpiryDays,
    buildShareState,
    sanitizeSharedReportData,
    sanitizeSharedSnapshotMeta,
} = require('../services/analyticsShareSerializer');
const replyAuditService = require('../services/replyAuditService');
const chatTools = require('../services/chatTools');

function makeUser({
    id = 10,
    username = 'ops_user',
    role = 'agent',
    employeeId = 'E1001',
    isActive = true,
    isRoot = false,
    groupId = 3,
    additionalGroups = [],
    permissions = ['analytics:view', 'analytics:manage', 'dispute:view', 'dispute:query', 'external-api:view', 'external-api:manage', 'ai:config:view'],
} = {}) {
    return {
        id,
        username,
        displayName: username,
        role: isRoot ? 'superadmin' : role,
        department: isRoot ? null : 'operations',
        employeeId,
        isActive,
        authorization: {
            state: 'ready',
            isRoot,
            group: isRoot ? null : (groupId == null ? null : { id: String(groupId), key: 'operations', name: '运营组', kind: 'operations' }),
            position: null,
            effectivePermissionKeys: permissions,
            sources: [],
            additionalGroups,
            authorizationVersion: '1',
        },
    };
}

function createFakeScopeModels({
    accounts = [
        { id: 1, email: 'alpha@example.com', externalCode: 'ALPHA', isActive: true, removedAt: null },
        { id: 3, email: 'gamma@example.com', externalCode: 'GAMMA', isActive: true, removedAt: null },
        { id: 9, email: 'removed@example.com', externalCode: 'OLD', isActive: false, removedAt: new Date('2026-10-01T00:00:00Z') },
    ],
    grants = [],
} = {}) {
    const grantRows = grants.map((g, i) => ({ id: i + 1, ...g }));
    return {
        grantRows,
        MailAccount: {
            async findAll({ where } = {}) {
                return accounts.filter(acc => {
                    if (where?.removedAt === null && acc.removedAt !== null) return false;
                    return true;
                });
            },
            async findByPk(id) {
                return accounts.find(a => Number(a.id) === Number(id)) || null;
            },
        },
        AnalyticsAccountScopeGrant: {
            async findAll({ where } = {}) {
                return grantRows.filter(row => {
                    if (where?.accountId) {
                        const allowed = where.accountId[Object.getOwnPropertySymbols(where.accountId)[0]];
                        if (Array.isArray(allowed) && !allowed.includes(Number(row.accountId))) return false;
                    }
                    const orSym = Object.getOwnPropertySymbols(where || {}).find(s => String(s).includes('or'));
                    if (orSym && Array.isArray(where[orSym])) {
                        return where[orSym].some(cond => {
                            if (cond.userId !== undefined) return Number(row.userId) === Number(cond.userId);
                            if (cond.groupId !== undefined) {
                                const inSym = Object.getOwnPropertySymbols(cond.groupId)[0];
                                const gids = inSym ? cond.groupId[inSym] : [cond.groupId];
                                return row.groupId != null && gids.includes(Number(row.groupId));
                            }
                            return false;
                        });
                    }
                    return true;
                });
            },
            async findOne(opts) {
                const list = await this.findAll(opts);
                return list.find(row => {
                    if (opts?.where?.accountId !== undefined && Number(row.accountId) !== Number(opts.where.accountId)) {
                        return false;
                    }
                    return true;
                }) || null;
            },
        },
    };
}

async function requestJson(app, { method = 'GET', path, token, body } = {}) {
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
        const headers = {};
        if (token) headers.Authorization = `Bearer ${token}`;
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        const res = await fetch(`http://127.0.0.1:${port}${path}`, {
            method,
            headers,
            body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch { /* non-json */ }
        return { status: res.status, headers: res.headers, json, text };
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
}

test('analyticsShareSerializer generates 24-char base62 tokens, validates 1/7/30d expiry, and computes shareState cleanly', () => {
    const token1 = generateSecureShareToken();
    const token2 = generateSecureShareToken();
    assert.equal(token1.length, SHARE_TOKEN_LENGTH);
    assert.match(token1, /^[A-Za-z0-9]{24}$/);
    assert.notEqual(token1, token2);

    assert.equal(parseShareExpiryDays(undefined), DEFAULT_SHARE_EXPIRY_DAYS);
    assert.equal(parseShareExpiryDays(1), 1);
    assert.equal(parseShareExpiryDays(7), 7);
    assert.equal(parseShareExpiryDays(30), 30);
    assert.throws(() => parseShareExpiryDays(0), /1 天、7 天或 30 天/);
    assert.throws(() => parseShareExpiryDays(14), /1 天、7 天或 30 天/);
    assert.throws(() => parseShareExpiryDays(365), /1 天、7 天或 30 天/);

    const now = new Date('2026-12-16T08:00:00.000Z');
    const activeReport = {
        shareToken: token1,
        shareExpiresAt: '2026-12-23T08:00:00.000Z',
        shareRevokedAt: null,
    };
    const managerView = buildShareState(activeReport, { canManage: true, now });
    assert.equal(managerView.active, true);
    assert.equal(managerView.expired, false);
    assert.equal(managerView.shareToken, token1);
    assert.equal(managerView.shareUrl, `/share/${token1}`);

    // Read-only analytics:view user MUST NOT receive shareToken/shareUrl
    const viewerView = buildShareState(activeReport, { canManage: false, now });
    assert.equal(viewerView.active, true);
    assert.equal(viewerView.shareToken, null);
    assert.equal(viewerView.shareUrl, null);

    // Expired link preserves expiresAt and marks expired=true, while hiding token value
    const expiredReport = {
        shareToken: null,
        shareExpiresAt: '2026-12-15T08:00:00.000Z',
        shareRevokedAt: null,
    };
    const expiredView = buildShareState(expiredReport, { canManage: true, now });
    assert.equal(expiredView.active, false);
    assert.equal(expiredView.expired, true);
    assert.equal(expiredView.expiresAt, '2026-12-15T08:00:00.000Z');
    assert.equal(expiredView.shareToken, null);

    // Revoked link hides token and marks active=false, expired=false
    const revokedView = buildShareState({
        shareToken: null,
        shareExpiresAt: null,
        shareRevokedAt: '2026-12-16T07:00:00.000Z',
    }, { canManage: true, now });
    assert.equal(revokedView.active, false);
    assert.equal(revokedView.expired, false);
    assert.equal(revokedView.revokedAt, '2026-12-16T07:00:00.000Z');
    assert.equal(revokedView.shareToken, null);
});

test('sanitizeSharedReportData & sanitizeSharedSnapshotMeta strictly drop customer emails, subjects, bodies, emailIds, and unknown fields', () => {
    const dirtySnapshot = {
        currentTotal: 42,
        previousTotal: 30,
        changeRate: '+40.0%',
        kpi: { totalEmails: 42, change: '+40.0%', avgDaily: 6, peakDay: '2026-12-10', secretNote: 'leak-kpi' },
        dailyTrend: [{ date: '2026-12-10', count: 12, sampleSender: 'sample1@example.com' }],
        overallDedupe: {
            current: {
                uniqueSenders: 35,
                repeatSenderCount: 4,
                extraRepeatEmails: 7,
                topRepeatSenders: [{ sender: 'secret.vip@example.com', count: 5 }],
            },
            previous: {
                uniqueSenders: 28,
                repeatSenderCount: 2,
                extraRepeatEmails: 3,
                topRepeatSenders: [{ sender: 'prev.vip@example.com', count: 3 }],
            },
            topRepeatSenders: [{ sender: 'another@example.com', count: 2 }],
        },
        categoryStats: [{
            category: 'account_refund',
            displayName: '退款问题',
            current: 15,
            previous: 10,
            change: '+5',
            changeRate: '+50.0%',
            samples: [{ emailId: 9999, from: 'buyer@example.org', subject: 'Refund my order #123', body: 'Private credit card info' }],
            dedupeStats: {
                currentUniqueSenders: 12,
                previousUniqueSenders: 9,
                currentRepeatSenderCount: 2,
                previousRepeatSenderCount: 1,
                currentEmailsFromRepeatSenders: 5,
                previousEmailsFromRepeatSenders: 2,
                currentExtraRepeatEmails: 3,
                previousExtraRepeatEmails: 1,
                currentTopRepeatSenders: [{ sender: 'refund.sender@example.net', count: 3 }],
                previousTopRepeatSenders: [{ sender: 'old.sender@example.net', count: 2 }],
            },
            retentionStats: {
                totalUsers: 12,
                directDisputeUsers: 2,
                retainableUsers: 10,
                retainedUsers: 7,
                lostUsers: 3,
                retentionRate: '70.0%',
                userEmails: ['retained@example.com'],
            },
        }],
        emails: [{ id: 101, from: 'leaked@example.com', subject: 'Secret subject', body: 'Secret body' }],
        emailId: 7777,
    };

    const clean = sanitizeSharedReportData(dirtySnapshot);
    const serialized = JSON.stringify(clean);

    assert.equal(clean.currentTotal, 42);
    assert.deepEqual(clean.overallDedupe, {
        current: { uniqueSenders: 35, repeatSenderCount: 4, extraRepeatEmails: 7 },
        previous: { uniqueSenders: 28, repeatSenderCount: 2, extraRepeatEmails: 3 },
    });
    assert.equal(clean.categoryStats[0].dedupeStats.currentUniqueSenders, 12);
    assert.equal(clean.categoryStats[0].retentionStats.retentionRate, '70.0%');

    for (const forbidden of [
        'secret.vip@example.com',
        'prev.vip@example.com',
        'another@example.com',
        'refund.sender@example.net',
        'old.sender@example.net',
        'buyer@example.org',
        'leaked@example.com',
        'sample1@example.com',
        'retained@example.com',
        'Refund my order #123',
        'Private credit card info',
        'Secret subject',
        'Secret body',
        'currentTopRepeatSenders',
        'previousTopRepeatSenders',
        'topRepeatSenders',
        'leak-kpi',
        '9999',
        '7777',
    ]) {
        assert.equal(serialized.includes(forbidden), false, `leaked forbidden field/value: ${forbidden}`);
    }

    const cleanMeta = sanitizeSharedSnapshotMeta({
        generatedAt: '2026-12-16T08:00:00.000Z',
        baseline: { currentTotal: 42, previousTotal: 30, rawSql: 'SELECT *' },
        secretFilter: 'do-not-expose',
    });
    assert.deepEqual(cleanMeta, {
        generatedAt: '2026-12-16T08:00:00.000Z',
        baseline: { currentTotal: 42, previousTotal: 30 },
    });
});

test('analyticsScopeService enforces fail-closed non-root access, normalizes string additionalGroup IDs, and grants root all operational accounts', async () => {
    const fakeModels = createFakeScopeModels({
        grants: [
            { accountId: 1, groupId: 3, userId: null },
            { accountId: 3, groupId: 2, userId: null },
            { accountId: 9, groupId: 3, userId: null }, // removed account -> must be excluded
        ],
    });

    // Root gets all operational accounts (1 and 3, NOT removed 9)
    const rootUser = makeUser({ id: 1, isRoot: true });
    assert.deepEqual(await analyticsScopeService.getAuthorizedAnalyticsAccountIds(rootUser, { models: fakeModels }), [1, 3]);

    // Non-root with group 3 gets only account 1
    const opsUser = makeUser({ id: 10, groupId: 3 });
    assert.deepEqual(await analyticsScopeService.getAuthorizedAnalyticsAccountIds(opsUser, { models: fakeModels }), [1]);
    await assert.doesNotReject(() => analyticsScopeService.assertAnalyticsAccountAccess(opsUser, 1, { models: fakeModels }));
    await assert.rejects(
        () => analyticsScopeService.assertAnalyticsAccountAccess(opsUser, 3, { models: fakeModels }),
        err => err.statusCode === 403 && err.code === 'ANALYTICS_ACCOUNT_SCOPE_DENIED',
    );

    // Non-root with additionalGroups containing string ID "2" gets BOTH 1 and 3
    const dualUser = makeUser({ id: 11, groupId: 3, additionalGroups: [{ id: '2', name: '支持组' }] });
    assert.deepEqual(await analyticsScopeService.getAuthorizedAnalyticsAccountIds(dualUser, { models: fakeModels }), [1, 3]);

    // Non-root with no grants is strictly fail-closed ([])
    const ungrantedUser = makeUser({ id: 12, groupId: 99 });
    assert.deepEqual(await analyticsScopeService.getAuthorizedAnalyticsAccountIds(ungrantedUser, { models: fakeModels }), []);
});

test('GET /api/analytics/share/:token enforces strict error contract, no-store/noindex headers, mailbox scope, and allowlist scrubbing', async () => {
    const origUserFindByPk = models.User.findByPk;
    const origGetSnapshot = authorizationService.getAuthorizationSnapshot;
    const origReportFindOne = models.AnalyticsReport.findOne;
    const origGrantFindOne = models.AnalyticsAccountScopeGrant.findOne;
    const origEmailCount = models.Email.count;
    const origEmailMax = models.Email.max;
    const origEmailFindOne = models.Email.findOne;

    const activeToken = 'AbCdEf1234567890GhIjKlMn';
    let currentUser = null;
    let currentReport = null;
    let currentGrant = null;

    models.User.findByPk = async () => currentUser;
    authorizationService.getAuthorizationSnapshot = async () => currentUser?.authorization;
    models.AnalyticsReport.findOne = async ({ where }) => (
        where?.shareToken === activeToken ? currentReport : null
    );
    models.AnalyticsAccountScopeGrant.findOne = async () => currentGrant;
    models.Email.count = async () => 10;
    models.Email.max = async () => null;
    models.Email.findOne = async () => ({ count: 10, maxUpdatedAt: null });

    const app = express();
    app.use(express.json());
    app.use('/api/analytics', require('../routes/analytics'));

    try {
        // 1. Missing token -> 401 AUTH_REQUIRED + no-store + noindex
        const r401 = await requestJson(app, { path: `/api/analytics/share/${activeToken}` });
        assert.equal(r401.status, 401);
        assert.equal(r401.json.code, 'AUTH_REQUIRED');
        assert.equal(r401.headers.get('cache-control'), 'no-store, private');
        assert.equal(r401.headers.get('x-robots-tag'), 'noindex, nofollow, noarchive');
        assert.equal(r401.text.includes(activeToken), false);

        // 2. Expired JWT -> 401 AUTH_REQUIRED
        const expiredJwt = jwt.sign({ userId: 10 }, JWT_SECRET, { expiresIn: -10 });
        const rExpJwt = await requestJson(app, { path: `/api/analytics/share/${activeToken}`, token: expiredJwt });
        assert.equal(rExpJwt.status, 401);
        assert.equal(rExpJwt.json.code, 'AUTH_REQUIRED');

        const validJwt = jwt.sign({ userId: 10 }, JWT_SECRET, { expiresIn: '1h' });

        // 3. Missing analytics:view -> 403 AUTH_PERMISSION_DENIED
        currentUser = makeUser({ id: 10, permissions: ['email:view'] });
        const rNoPerm = await requestJson(app, { path: `/api/analytics/share/${activeToken}`, token: validJwt });
        assert.equal(rNoPerm.status, 403);
        assert.equal(rNoPerm.json.code, 'AUTH_PERMISSION_DENIED');
        assert.equal(rNoPerm.headers.get('cache-control'), 'no-store, private');

        // 4. Expired share token -> 404 SHARE_LINK_UNAVAILABLE
        currentUser = makeUser({ id: 10, employeeId: null, permissions: ['analytics:view'] });
        currentReport = {
            id: 55,
            accountId: 3,
            account: { id: 3, email: 'gamma@example.com', removedAt: null },
            dateRangeStart: '2026-12-07',
            dateRangeEnd: '2026-12-13',
            shareToken: activeToken,
            shareExpiresAt: new Date(Date.now() - 60_000),
            shareRevokedAt: null,
            analysis: '## 概览\n测试内容，客户 vip.buyer@example.com 多次反馈退款。',
            editedAnalysis: null,
            reportData: {
                currentTotal: 10,
                overallDedupe: {
                    current: { uniqueSenders: 5, repeatSenderCount: 1, extraRepeatEmails: 2, topRepeatSenders: [{ sender: 'secret@example.org', count: 2 }] },
                    previous: { uniqueSenders: 4, repeatSenderCount: 0, extraRepeatEmails: 0 },
                },
            },
            snapshotMeta: { generatedAt: '2026-12-16T00:00:00.000Z', baseline: { currentTotal: 10, previousTotal: 8 } },
            model: 'gemini',
            createdAt: new Date(),
            updatedAt: new Date(),
        };
        const rExpired = await requestJson(app, { path: `/api/analytics/share/${activeToken}`, token: validJwt });
        assert.equal(rExpired.status, 404);
        assert.equal(rExpired.json.code, 'SHARE_LINK_UNAVAILABLE');
        assert.equal(rExpired.text.includes(activeToken), false);

        // 6. Active share token, user lacks mailbox scope -> identical 404 SHARE_LINK_UNAVAILABLE (zero token oracle!)
        currentReport.shareExpiresAt = new Date(Date.now() + 7 * 86400_000);
        currentGrant = null;
        const rOutScope = await requestJson(app, { path: `/api/analytics/share/${activeToken}`, token: validJwt });
        assert.equal(rOutScope.status, 404);
        assert.equal(rOutScope.json.code, 'SHARE_LINK_UNAVAILABLE');
        assert.deepEqual(rOutScope.json, rExpired.json);

        // 7. Active share token + authorized scope -> 200 with reportData allowlisted & prose emails scrubbed
        currentGrant = { id: 1, accountId: 3, groupId: 3 };
        const rOk = await requestJson(app, { path: `/api/analytics/share/${activeToken}`, token: validJwt });
        assert.equal(rOk.status, 200);
        assert.equal(rOk.headers.get('cache-control'), 'no-store, private');
        assert.equal(rOk.headers.get('x-robots-tag'), 'noindex, nofollow, noarchive');
        assert.equal(rOk.json.id, 55);
        assert.ok(rOk.json.shareExpiresAt);
        assert.deepEqual(rOk.json.reportData.overallDedupe, {
            current: { uniqueSenders: 5, repeatSenderCount: 1, extraRepeatEmails: 2 },
            previous: { uniqueSenders: 4, repeatSenderCount: 0, extraRepeatEmails: 0 },
        });
        assert.equal(rOk.text.includes('secret@example.org'), false);
        assert.equal(rOk.text.includes('vip.buyer@example.com'), false);
        assert.equal(rOk.json.analysis.includes('[已脱敏邮箱]'), true);
        assert.equal(rOk.text.includes('topRepeatSenders'), false);
    } finally {
        models.User.findByPk = origUserFindByPk;
        authorizationService.getAuthorizationSnapshot = origGetSnapshot;
        models.AnalyticsReport.findOne = origReportFindOne;
        models.AnalyticsAccountScopeGrant.findOne = origGrantFindOne;
        models.Email.count = origEmailCount;
        models.Email.max = origEmailMax;
        models.Email.findOne = origEmailFindOne;
    }
});

test('POST /api/dispute-check, GET /api/ai-config, GET /api/analytics/default-prompt, DELETE /api/external-api-logs, replyAudit, and chatTools enforce mailbox scope', async () => {
    const origUserFindByPk = models.User.findByPk;
    const origGetSnapshot = authorizationService.getAuthorizationSnapshot;
    const origAccountFindByPk = models.MailAccount.findByPk;
    const origAccountFindAll = models.MailAccount.findAll;
    const origGrantFindAll = models.AnalyticsAccountScopeGrant.findAll;
    const origGrantFindOne = models.AnalyticsAccountScopeGrant.findOne;
    const origExtLogDestroy = models.ExternalApiLog.destroy;
    const origEmailFindByPk = models.Email.findByPk;

    const currentUser = makeUser({ id: 20, groupId: 3 });
    let destroyCalls = [];

    models.User.findByPk = async () => currentUser;
    authorizationService.getAuthorizationSnapshot = async () => currentUser.authorization;
    models.MailAccount.findAll = async () => [
        { id: 1, email: 'alpha@example.com', externalCode: 'ALPHA', removedAt: null },
        { id: 3, email: 'gamma@example.com', externalCode: 'GAMMA', removedAt: null },
    ];
    models.MailAccount.findByPk = async (id) => (
        Number(id) === 1
            ? { id: 1, email: 'alpha@example.com', externalCode: 'ALPHA', removedAt: null }
            : Number(id) === 3
                ? { id: 3, email: 'gamma@example.com', externalCode: 'GAMMA', removedAt: null }
                : null
    );
    models.AnalyticsAccountScopeGrant.findAll = async () => [{ accountId: 1, groupId: 3 }];
    models.AnalyticsAccountScopeGrant.findOne = async ({ where }) => (
        Number(where?.accountId) === 1 ? { id: 1, accountId: 1, groupId: 3 } : null
    );
    models.ExternalApiLog.destroy = async (opts) => {
        destroyCalls.push(opts);
        return 4;
    };
    models.Email.findByPk = async () => ({
        id: 88,
        accountId: 3,
        subject: 'Out of scope email',
        MailAccount: { id: 3, email: 'gamma@example.com', removedAt: null },
    });

    const app = express();
    app.use(express.json());
    app.use('/api/analytics', require('../routes/analytics'));
    app.use('/api', require('../routes/api/dispute'));
    app.use('/api', require('../routes/api/externalApi'));
    app.use('/api', require('../routes/ai/config'));

    const validJwt = jwt.sign({ userId: 20 }, JWT_SECRET, { expiresIn: '1h' });

    try {
        // 1. POST /api/dispute-check missing accountId for non-root -> 400 ACCOUNT_ID_REQUIRED
        const dMissing = await requestJson(app, {
            method: 'POST',
            path: '/api/dispute-check',
            token: validJwt,
            body: { email: 'customer@example.com' },
        });
        assert.equal(dMissing.status, 400);
        assert.equal(dMissing.json.code, 'ACCOUNT_ID_REQUIRED');

        // 2. POST /api/dispute-check unauthorized accountId -> 403 ANALYTICS_ACCOUNT_SCOPE_DENIED
        const dDenied = await requestJson(app, {
            method: 'POST',
            path: '/api/dispute-check',
            token: validJwt,
            body: { email: 'customer@example.com', accountId: 3 },
        });
        assert.equal(dDenied.status, 403);
        assert.equal(dDenied.json.code, 'ANALYTICS_ACCOUNT_SCOPE_DENIED');

        // 3. GET /api/analytics/default-prompt unauthorized accountId -> 403
        const pDenied = await requestJson(app, {
            path: '/api/analytics/default-prompt?accountId=3',
            token: validJwt,
        });
        assert.equal(pDenied.status, 403);
        assert.equal(pDenied.json.code, 'ANALYTICS_ACCOUNT_SCOPE_DENIED');

        // 4. GET /api/ai-config omits customPrompts
        const aiCfg = await requestJson(app, { path: '/api/ai-config', token: validJwt });
        assert.equal(aiCfg.status, 200);
        assert.equal('customPrompts' in aiCfg.json, false);

        // 5. DELETE /api/external-api-logs for non-root NEVER passes truncate: true
        destroyCalls = [];
        const delScoped = await requestJson(app, {
            method: 'DELETE',
            path: '/api/external-api-logs',
            token: validJwt,
        });
        assert.equal(delScoped.status, 200);
        assert.equal(delScoped.json.deletedCount, 4);
        assert.equal(destroyCalls.length, 1);
        assert.equal(destroyCalls[0].truncate, undefined);

        // Empty non-root scope returns deletedCount: 0 without touching DB
        models.AnalyticsAccountScopeGrant.findAll = async () => [];
        destroyCalls = [];
        const delEmpty = await requestJson(app, {
            method: 'DELETE',
            path: '/api/external-api-logs',
            token: validJwt,
        });
        assert.equal(delEmpty.status, 200);
        assert.equal(delEmpty.json.deletedCount, 0);
        assert.equal(destroyCalls.length, 0);

        // 6. replyAuditService returns empty immediately for empty authorizedAccountIds
        const emptySummary = await replyAuditService.getReplyAuditSummary({}, { authorizedAccountIds: [] });
        assert.equal(emptySummary.total, 0);
        assert.deepEqual(emptySummary.accountRanking, []);
        const emptyMsgs = await replyAuditService.getReplyAuditMessages({}, { authorizedAccountIds: [] });
        assert.equal(emptyMsgs.total, 0);
        assert.deepEqual(emptyMsgs.items, []);

        // 7. chatTools blocks out-of-scope email detail
        const deniedDetail = await chatTools.executeTool('get_email_detail', { emailId: 88 }, { authorizedAccountIds: [1] });
        assert.equal(deniedDetail.code, 'ANALYTICS_ACCOUNT_SCOPE_DENIED');
    } finally {
        models.User.findByPk = origUserFindByPk;
        authorizationService.getAuthorizationSnapshot = origGetSnapshot;
        models.MailAccount.findByPk = origAccountFindByPk;
        models.MailAccount.findAll = origAccountFindAll;
        models.AnalyticsAccountScopeGrant.findAll = origGrantFindAll;
        models.AnalyticsAccountScopeGrant.findOne = origGrantFindOne;
        models.ExternalApiLog.destroy = origExtLogDestroy;
        models.Email.findByPk = origEmailFindByPk;
    }
});
