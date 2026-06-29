const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

const { authMiddleware, JWT_SECRET } = require('../middleware/auth');
const { User } = require('../models');

const originalFindByPk = User.findByPk;

test.afterEach(() => {
    User.findByPk = originalFindByPk;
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

test('authMiddleware uses fresh database role data instead of stale token data', async () => {
    User.findByPk = async () => ({
        id: 7,
        username: 'agent@example.com',
        displayName: '客服',
        role: 'admin',
        department: 'operations',
        employeeId: 'E007',
    });

    const result = await runMiddleware(makeToken({ role: 'agent', department: 'support' }));

    assert.equal(result.nextCalled, true);
    assert.equal(result.req.user.id, 7);
    assert.equal(result.req.user.role, 'admin');
    assert.equal(result.req.user.department, 'operations');
    assert.equal(result.req.user.displayName, '客服');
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
