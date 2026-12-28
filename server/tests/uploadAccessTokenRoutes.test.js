const test = require('node:test');
const assert = require('node:assert/strict');

const uploadRouter = require('../routes/upload');
const {
    SCOPED_ACCESS_PURPOSES,
    authenticateScopedAccessToken,
    issueScopedAccessToken,
} = require('../services/scopedAccessTokens');
const { User } = require('../models');
const authorizationService = require('../authorization/authorizationService');

const originalFindByPk = User.findByPk;
const originalNodeEnv = process.env.NODE_ENV;
const originalGetAuthorizationSnapshot = authorizationService.getAuthorizationSnapshot;

test.afterEach(() => {
    User.findByPk = originalFindByPk;
    authorizationService.getAuthorizationSnapshot = originalGetAuthorizationSnapshot;
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
});

test.beforeEach(() => {
    authorizationService.getAuthorizationSnapshot = async userId => ({
        state: 'ready',
        userId,
        isRoot: false,
        group: { id: '1', key: 'support', kind: 'support', name: 'Support' },
        position: null,
        effectivePermissionKeys: ['email:view', 'email:write'],
        sources: [{ key: 'email:write', source: 'test' }],
        authorizationVersion: '1',
    });
});

function getTokenRoute(path) {
    const layer = uploadRouter.stack.find(item => item.route?.path === path && item.route.methods.post);
    assert.ok(layer, `POST ${path} route should exist`);
    return layer.route.stack;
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

test('authenticated user can obtain a resource-bound upload token', async () => {
    const routeStack = getTokenRoute('/uploads/:filename/access-token');
    assert.equal(routeStack.length, 3, 'route requires EMAIL_VIEW authorization');

    const req = {
        params: { filename: 'example.png' },
        user: { id: 7, username: 'ops', department: 'operations', role: 'agent' },
    };
    const res = createResponse();
    routeStack.at(-1).handle(req, res);

    User.findByPk = async () => ({ ...req.user, isActive: true });
    const claims = await authenticateScopedAccessToken(res.payload.token, {
        purpose: SCOPED_ACCESS_PURPOSES.UPLOAD_FILE,
        resource: 'example.png',
    });
    assert.equal(claims.userId, 7);
});

test('download token uses a separate purpose from inline upload access', async () => {
    const routeStack = getTokenRoute('/download/:filename/access-token');
    const req = {
        params: { filename: 'example.pdf' },
        user: { id: 7, username: 'ops', department: 'operations', role: 'agent' },
    };
    const res = createResponse();
    routeStack.at(-1).handle(req, res);

    User.findByPk = async () => ({ ...req.user, isActive: true });
    const claims = await authenticateScopedAccessToken(res.payload.token, {
        purpose: SCOPED_ACCESS_PURPOSES.DOWNLOAD_FILE,
        resource: 'example.pdf',
    });
    assert.equal(claims.userId, 7);

    await assert.rejects(
        () => authenticateScopedAccessToken(res.payload.token, {
            purpose: SCOPED_ACCESS_PURPOSES.UPLOAD_FILE,
            resource: 'example.pdf',
        }),
        error => error.status === 403
    );
});

test('upload scoped token succeeds for active authorized user in production and development', async () => {
    process.env.NODE_ENV = 'production';
    const user = { id: 7, username: 'same-user', role: 'agent', department: 'operations', isActive: true };
    User.findByPk = async () => user;

    const req = {
        query: {
            access_token: issueScopedAccessToken(user, {
                purpose: SCOPED_ACCESS_PURPOSES.UPLOAD_FILE,
                resource: 'example.png',
            }),
        },
        headers: {},
    };
    const res = createResponse();
    let succeeded = false;

    await uploadRouter._internal.authenticateUploadFileAccess(
        req,
        res,
        'example.png',
        SCOPED_ACCESS_PURPOSES.UPLOAD_FILE,
        () => { succeeded = true; }
    );

    assert.equal(res.statusCode, 200);
    assert.equal(succeeded, true);
    assert.equal(req.user.id, user.id);
    assert.equal(req.user.authorization.state, 'ready');
});

test('upload access rejects mixed primary and scoped query tokens', async () => {
    const req = {
        query: { access_token: 'scoped-token', token: 'primary-token' },
        headers: {},
    };
    const res = createResponse();
    let succeeded = false;

    await uploadRouter._internal.authenticateUploadFileAccess(
        req,
        res,
        'example.png',
        SCOPED_ACCESS_PURPOSES.UPLOAD_FILE,
        () => { succeeded = true; }
    );

    assert.equal(res.statusCode, 401);
    assert.equal(succeeded, false);
});

test('upload scoped token fails closed for inactive user', async () => {
    process.env.NODE_ENV = 'production';
    const user = { id: 7, username: 'inactive-user', role: 'agent', department: 'operations', isActive: false };
    User.findByPk = async () => user;
    const req = {
        query: {
            access_token: issueScopedAccessToken(user, {
                purpose: SCOPED_ACCESS_PURPOSES.UPLOAD_FILE,
                resource: 'example.png',
            }),
        },
        headers: {},
    };
    const res = createResponse();
    let succeeded = false;

    await uploadRouter._internal.authenticateUploadFileAccess(
        req,
        res,
        'example.png',
        SCOPED_ACCESS_PURPOSES.UPLOAD_FILE,
        () => { succeeded = true; }
    );

    assert.equal(res.statusCode, 401);
    assert.equal(succeeded, false);
});
