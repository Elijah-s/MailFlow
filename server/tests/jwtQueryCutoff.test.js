const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

const {
    authMiddleware,
    JWT_SECRET,
    isPrimaryJwtQueryAllowed,
    resolvePrimaryJwtQueryCutoffAt,
} = require('../middleware/auth');
const { User } = require('../models');
const authorizationService = require('../authorization/authorizationService');

const originalFindByPk = User.findByPk;
const originalGetAuthorizationSnapshot = authorizationService.getAuthorizationSnapshot;
const originalCutoff = process.env.PRIMARY_JWT_QUERY_CUTOFF_AT;
const originalNodeEnv = process.env.NODE_ENV;

test.afterEach(() => {
    User.findByPk = originalFindByPk;
    authorizationService.getAuthorizationSnapshot = originalGetAuthorizationSnapshot;
    if (originalCutoff === undefined) delete process.env.PRIMARY_JWT_QUERY_CUTOFF_AT;
    else process.env.PRIMARY_JWT_QUERY_CUTOFF_AT = originalCutoff;
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
});

function createResponse() {
    return {
        statusCode: 200,
        payload: null,
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.payload = payload; return this; },
    };
}

async function runAuth({ headers = {}, query = {} }) {
    const req = { headers, query };
    const res = createResponse();
    let nextCalled = false;
    await authMiddleware(req, res, () => { nextCalled = true; });
    return { req, res, nextCalled };
}

test('primary JWT query tokens are rejected after cutoff while Authorization remains valid', async () => {
    const token = jwt.sign({ id: 7 }, JWT_SECRET, { expiresIn: '1h' });
    process.env.PRIMARY_JWT_QUERY_CUTOFF_AT = new Date(Date.now() - 1_000).toISOString();
    User.findByPk = async () => ({ id: 7, isActive: true, role: 'agent', department: 'agent' });
    authorizationService.getAuthorizationSnapshot = async () => ({
        state: 'ready',
        userId: 7,
        isRoot: false,
        group: { kind: 'customer_service' },
        position: 'member',
        effectivePermissionKeys: ['email:view'],
        sources: [],
        authorizationVersion: '1',
    });

    const queryResult = await runAuth({ query: { token } });
    assert.equal(queryResult.nextCalled, false);
    assert.equal(queryResult.res.statusCode, 401);
    assert.deepEqual(queryResult.res.payload, { error: 'URL 登录令牌已停止支持' });

    const headerResult = await runAuth({ headers: { authorization: `Bearer ${token}` } });
    assert.equal(headerResult.nextCalled, true);
});

test('production rejects query JWT compatibility without a valid cutoff configuration', () => {
    assert.equal(isPrimaryJwtQueryAllowed(Date.now(), { NODE_ENV: 'production' }), false);
    assert.equal(isPrimaryJwtQueryAllowed(Date.now(), {
        NODE_ENV: 'production',
        PRIMARY_JWT_QUERY_CUTOFF_AT: 'not-a-date',
    }), false);
});

test('query JWT cutoff rejects ambiguous or date-only values', () => {
    assert.equal(resolvePrimaryJwtQueryCutoffAt('42'), null);
    assert.equal(resolvePrimaryJwtQueryCutoffAt('2026-07-10'), null);
    assert.equal(resolvePrimaryJwtQueryCutoffAt('2026-07-10 12:00:00Z'), null);
    assert.equal(resolvePrimaryJwtQueryCutoffAt('2026-02-30T00:00:00Z'), null);
    assert.equal(resolvePrimaryJwtQueryCutoffAt('2026-07-10T12:00:00Z'), Date.parse('2026-07-10T12:00:00Z'));
    assert.equal(resolvePrimaryJwtQueryCutoffAt('2026-07-10T12:00:00+08:00'), Date.parse('2026-07-10T12:00:00+08:00'));
});

test('ordinary authentication rejects inactive users and tokens signed with a different secret', async () => {
    const token = jwt.sign({ id: 7 }, JWT_SECRET, { expiresIn: '1h' });
    User.findByPk = async () => ({ id: 7, isActive: false });
    const inactiveResult = await runAuth({ headers: { authorization: `Bearer ${token}` } });
    assert.equal(inactiveResult.res.statusCode, 401);
    assert.deepEqual(inactiveResult.res.payload, { error: '用户已被停用' });

    const wrongSecretToken = jwt.sign({ id: 7 }, 'wrong-secret-key', { expiresIn: '1h' });
    const wrongResult = await runAuth({ headers: { authorization: `Bearer ${wrongSecretToken}` } });
    assert.equal(wrongResult.res.statusCode, 401);
    assert.deepEqual(wrongResult.res.payload, { error: 'Token 无效' });
});
