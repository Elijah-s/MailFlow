const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

const { authMiddleware, authenticatePrimaryRequest, JWT_SECRET } = require('../middleware/auth');
const { User } = require('../models');
const authorizationService = require('../authorization/authorizationService');
const { issueScopedAccessToken, SCOPED_ACCESS_PURPOSES } = require('../services/scopedAccessTokens');

const originalFindByPk = User.findByPk;
const originalGetAuthorizationSnapshot = authorizationService.getAuthorizationSnapshot;

test.afterEach(() => {
    User.findByPk = originalFindByPk;
    authorizationService.getAuthorizationSnapshot = originalGetAuthorizationSnapshot;
});

function makeToken(payload = {}) {
    return jwt.sign({
        userId: 7,
        role: 'agent',
        department: 'support',
        ...payload,
    }, JWT_SECRET, { expiresIn: '1h' });
}

function createResponse() {
    return {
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
}

async function runMiddleware(token) {
    const req = {
        headers: token ? { authorization: `Bearer ${token}` } : {},
        query: {},
    };
    const res = createResponse();
    let nextCalled = false;

    await authMiddleware(req, res, () => {
        nextCalled = true;
    });

    return { req, res, nextCalled };
}

test('locked primary authentication shares its caller transaction with user and authorization reads', async () => {
    const transaction = { id: 'synthetic-authority-transaction' };
    User.findByPk = async (_id, options) => {
        assert.equal(options.transaction, transaction);
        return { id: 7, role: 'superadmin', isActive: true };
    };
    authorizationService.getAuthorizationSnapshot = async (_id, options) => {
        assert.equal(options.transaction, transaction);
        return { state: 'ready', isRoot: true, authorizationVersion: '3' };
    };
    const req = { headers: { authorization: `Bearer ${makeToken()}` }, query: {} };
    let accepted = false;
    await authenticatePrimaryRequest(req, createResponse(), () => { accepted = true; }, { transaction });
    assert.equal(accepted, true);
    assert.equal(req.user.authorization.isRoot, true);
    assert.equal(authMiddleware.length, 3, 'Express must keep treating ordinary authentication as request middleware');
});

test('authMiddleware uses fresh database role data instead of stale token data', async () => {
    User.findByPk = async () => ({
        id: 7,
        username: 'agent@example.com',
        displayName: '客服',
        role: 'admin',
        department: 'operations',
        employeeId: 'E007',
        isActive: true,
    });
    authorizationService.getAuthorizationSnapshot = async userId => ({
        state: 'ready',
        userId,
        isRoot: false,
        group: { kind: 'operations' },
        position: null,
        effectivePermissionKeys: ['email:view'],
        sources: [],
        authorizationVersion: '3',
    });

    const result = await runMiddleware(makeToken({ role: 'agent', department: 'support' }));

    assert.equal(result.nextCalled, true);
    assert.equal(result.req.user.id, 7);
    assert.equal(result.req.user.role, 'admin');
    assert.equal(result.req.user.department, 'operations');
    assert.equal(result.req.user.displayName, '客服');
    assert.equal(result.req.user.authorization.authorizationVersion, '3');
});

test('authMiddleware fails closed when authorization snapshot cannot load', async () => {
    const originalError = console.error;
    console.error = () => {};
    User.findByPk = async () => ({
        id: 7,
        username: 'agent@example.com',
        displayName: '客服',
        role: 'agent',
        department: 'support',
        employeeId: 'E007',
        isActive: true,
    });
    authorizationService.getAuthorizationSnapshot = async () => {
        throw new Error('authorization tables missing');
    };

    try {
        const result = await runMiddleware(makeToken());

        assert.equal(result.nextCalled, false);
        assert.equal(result.res.statusCode, 503);
        assert.deepEqual(result.res.payload, { error: '授权服务暂时不可用，请稍后重试' });
    } finally {
        console.error = originalError;
    }
});

test('authMiddleware fails closed when user lookup errors', async () => {
    const originalError = console.error;
    console.error = () => {};
    User.findByPk = async () => {
        throw new Error('connection lost');
    };

    try {
        const result = await runMiddleware(makeToken());

        assert.equal(result.nextCalled, false);
        assert.equal(result.res.statusCode, 503);
        assert.deepEqual(result.res.payload, { error: '认证服务暂时不可用，请稍后重试' });
    } finally {
        console.error = originalError;
    }
});

test('authMiddleware rejects tokens for deleted users', async () => {
    User.findByPk = async () => null;

    const result = await runMiddleware(makeToken());

    assert.equal(result.nextCalled, false);
    assert.equal(result.res.statusCode, 401);
    assert.deepEqual(result.res.payload, { error: '用户不存在或已被删除' });
});

test('authMiddleware still rejects invalid tokens', async () => {
    User.findByPk = async () => {
        throw new Error('should not be called');
    };

    const result = await runMiddleware('not-a-token');

    assert.equal(result.nextCalled, false);
    assert.equal(result.res.statusCode, 401);
    assert.deepEqual(result.res.payload, { error: 'Token 无效' });
});

test('authMiddleware rejects scoped URL access tokens', async () => {
    User.findByPk = async () => {
        throw new Error('should not be called');
    };

    const scopedToken = issueScopedAccessToken(
        { id: 7, username: 'agent@example.com' },
        { purpose: SCOPED_ACCESS_PURPOSES.UPLOAD_WS }
    );
    const result = await runMiddleware(scopedToken);

    assert.equal(result.nextCalled, false);
    assert.equal(result.res.statusCode, 401);
    assert.deepEqual(result.res.payload, { error: 'Token 无效' });
});
