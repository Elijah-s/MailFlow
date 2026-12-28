const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');

const realAudit = require('../utils/audit');
const auditPath = require.resolve('../utils/audit');
const authPath = require.resolve('../routes/auth');
const previousAudit = require.cache[auditPath];
const previousAuth = require.cache[authPath];

const auditCalls = [];
let rejectAudit = false;
require.cache[auditPath] = {
    id: auditPath,
    filename: auditPath,
    loaded: true,
    exports: {
        ...realAudit,
        logAudit: (...args) => {
            auditCalls.push(args);
            if (rejectAudit) return Promise.reject(new Error('audit store unavailable'));
            return Promise.resolve(null);
        },
    },
};
delete require.cache[authPath];
const authRoutes = require('../routes/auth');

const { User } = require('../models');
const original = {
    findOne: User.findOne,
    compare: bcrypt.compare,
    nodeEnv: process.env.NODE_ENV,
};
const originalConsoleError = console.error;

test.after(() => {
    User.findOne = original.findOne;
    bcrypt.compare = original.compare;
    if (original.nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = original.nodeEnv;
    console.error = originalConsoleError;
    if (previousAuth) require.cache[authPath] = previousAuth;
    else delete require.cache[authPath];
    if (previousAudit) require.cache[auditPath] = previousAudit;
    else delete require.cache[auditPath];
});

test.beforeEach(() => {
    auditCalls.length = 0;
    rejectAudit = false;
    process.env.NODE_ENV = 'test';
    console.error = originalConsoleError;
});

function loginHandler() {
    const layer = authRoutes.stack.find(item => item.route?.path === '/login' && item.route.methods.post);
    assert.ok(layer, 'POST /login must be registered');
    return layer.route.stack.at(-1).handle;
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

async function login(username, password) {
    const req = { body: { username, password }, headers: {}, query: {} };
    const res = createResponse();
    await loginHandler()(req, res);
    return res;
}

test('unknown username writes LOGIN_FAILURE with the object signature', async () => {
    User.findOne = async () => null;

    const res = await login('missing@example.com', 'wrong');

    assert.equal(res.statusCode, 401);
    assert.equal(auditCalls.length, 1);
    assert.equal(auditCalls[0].length, 1, 'logAudit must receive one options object');
    assert.equal(auditCalls[0][0].action, realAudit.AuditActions.LOGIN_FAILURE);
    assert.equal(auditCalls[0][0].username, 'missing@example.com');
    assert.deepEqual(auditCalls[0][0].details, { reason: 'user_not_found' });
    assert.equal(auditCalls[0][0].success, false);
});

test('invalid password writes LOGIN_FAILURE for the matched user', async () => {
    User.findOne = async () => ({ id: 7, username: 'agent@example.com', password: '$2b$10$mockhash', isActive: true });
    bcrypt.compare = async () => false;

    const res = await login('agent@example.com', 'wrong');

    assert.equal(res.statusCode, 401);
    assert.equal(auditCalls.length, 1);
    assert.equal(auditCalls[0][0].action, realAudit.AuditActions.LOGIN_FAILURE);
    assert.equal(auditCalls[0][0].userId, 7);
    assert.deepEqual(auditCalls[0][0].details, { reason: 'invalid_password' });
});

test('disabled users write LOGIN_FAILURE without checking the password', async () => {
    User.findOne = async () => ({ id: 7, username: 'agent@example.com', isActive: false });
    bcrypt.compare = async () => assert.fail('disabled users must not authenticate');

    const res = await login('agent@example.com', 'unused');

    assert.equal(res.statusCode, 401);
    assert.equal(auditCalls.length, 1);
    assert.equal(auditCalls[0][0].action, realAudit.AuditActions.LOGIN_FAILURE);
    assert.equal(auditCalls[0][0].userId, 7);
    assert.deepEqual(auditCalls[0][0].details, { reason: 'inactive_user' });
    assert.equal(auditCalls[0][0].success, false);
});

test('successful login writes LOGIN_SUCCESS with the object signature', async () => {
    User.findOne = async () => ({ id: 7, username: 'agent@example.com', password: '$2b$10$mockhash', isActive: true });
    bcrypt.compare = async () => true;

    const res = await login('agent@example.com', 'correct');

    assert.equal(res.statusCode, 200);
    assert.ok(res.payload.token);
    assert.equal(auditCalls.length, 1);
    assert.equal(auditCalls[0].length, 1);
    assert.equal(auditCalls[0][0].action, realAudit.AuditActions.LOGIN_SUCCESS);
    assert.equal(auditCalls[0][0].userId, 7);
    assert.deepEqual(auditCalls[0][0].details, { method: 'password' });
    assert.equal(auditCalls[0][0].success, true);
});

test('a rejected audit write is logged without changing the login response', async () => {
    User.findOne = async () => null;
    rejectAudit = true;
    const errors = [];
    console.error = (...args) => errors.push(args);

    const res = await login('missing@example.com', 'wrong');
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(res.statusCode, 401);
    assert.equal(errors.length, 1);
    assert.match(String(errors[0][0]), /Login audit write failed/);
});
