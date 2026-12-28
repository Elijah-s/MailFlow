const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
const jwt = require('jsonwebtoken');

const personnelAuthorizationRoutes = require('../routes/personnelAuthorization');
const usersRoutes = require('../routes/users');
const { createApp: createProductionApp } = require('../app');
const personnelService = require('../authorization/personnelAuthorizationService');
const authorizationService = require('../authorization/authorizationService');
const { JWT_SECRET } = require('../middleware/auth');
const models = require('../models');
const { User } = models;

const originalFindByPk = User.findByPk;
const originalQuery = models.sequelize.query;
const originalGetAuthorizationSnapshot = authorizationService.getAuthorizationSnapshot;
const originalServiceMethods = {
    listGroups: personnelService.listGroups,
    listAdditionalSupportAccesses: personnelService.listAdditionalSupportAccesses,
    getGroup: personnelService.getGroup,
    moveUserMembership: personnelService.moveUserMembership,
    setAdditionalSupportAccess: personnelService.setAdditionalSupportAccess,
    updateGroup: personnelService.updateGroup,
    replaceGroupPermissions: personnelService.replaceGroupPermissions,
};

test.afterEach(() => {
    User.findByPk = originalFindByPk;
    models.sequelize.query = originalQuery;
    authorizationService.getAuthorizationSnapshot = originalGetAuthorizationSnapshot;
    personnelService.listGroups = originalServiceMethods.listGroups;
    personnelService.listAdditionalSupportAccesses = originalServiceMethods.listAdditionalSupportAccesses;
    personnelService.getGroup = originalServiceMethods.getGroup;
    personnelService.moveUserMembership = originalServiceMethods.moveUserMembership;
    personnelService.setAdditionalSupportAccess = originalServiceMethods.setAdditionalSupportAccess;
    personnelService.updateGroup = originalServiceMethods.updateGroup;
    personnelService.replaceGroupPermissions = originalServiceMethods.replaceGroupPermissions;
});

function installAuthMocks(permissionKeys) {
    User.findByPk = async id => ({
        id,
        username: 'root',
        displayName: 'Root',
        role: 'superadmin',
        department: null,
        isActive: true,
    });
    authorizationService.getAuthorizationSnapshot = async userId => ({
        state: 'ready',
        userId,
        isRoot: false,
        group: { id: '1', key: 'support', kind: 'support', name: 'Support' },
        position: null,
        effectivePermissionKeys: permissionKeys,
        sources: permissionKeys.map(key => ({ key, source: 'test' })),
        authorizationVersion: '1',
    });
}

function createApp(permissionKeys, includeUsersRouter = false) {
    installAuthMocks(permissionKeys);

    const app = express();
    app.use((req, res, next) => {
        req.id = 'req-test';
        next();
    });
    app.use(express.json());
    app.use('/api', personnelAuthorizationRoutes);
    if (includeUsersRouter) app.use('/api/users', usersRoutes);
    app.use((req, res) => res.status(404).json({ error: 'Not Found', code: 'HTTP_NOT_FOUND', requestId: req.id || null }));
    return app;
}

async function request(app, method, path, body = null, extraHeaders = {}) {
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const token = jwt.sign({ id: 1, userId: 1, username: 'root' }, JWT_SECRET, { expiresIn: '5m' });

    try {
        return await new Promise((resolve, reject) => {
            const payload = body == null ? null : JSON.stringify(body);
            const req = http.request({
                hostname: '127.0.0.1',
                port,
                path,
                method,
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json',
                    'Content-Length': payload ? Buffer.byteLength(payload) : 0,
                    ...extraHeaders,
                },
            }, (res) => {
                let raw = '';
                res.setEncoding('utf8');
                res.on('data', chunk => { raw += chunk; });
                res.on('end', () => resolve({
                    statusCode: res.statusCode,
                    body: raw ? JSON.parse(raw) : null,
                }));
            });
            req.on('error', reject);
            req.end(payload);
        });
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
}

test('personnel authorization routes return 403 with stable permission denial code', async () => {
    const app = createApp(['personnel:view']);

    const response = await request(app, 'GET', '/api/personnel-groups');

    assert.equal(response.statusCode, 403);
    assert.deepEqual(response.body, {
        error: '权限不足',
        code: 'AUTH_PERMISSION_DENIED',
        requiredAnyPermission: [
            'personnel:policy:manage',
            'personnel:membership:manage',
            'personnel:account:manage',
            'personnel:effective-access:view',
        ],
        requestId: 'req-test',
    });
});

test('personnel authorization routes filter permission catalog by client keyset version', async () => {
    const app = createApp(['personnel:view']);

    const oldClient = await request(app, 'GET', '/api/permissions/catalog');
    assert.equal(oldClient.statusCode, 200);
    assert.equal(oldClient.body.catalog.some(item => item.key === 'notification:manage'), false);

    models.sequelize.query = async () => [[
        { permissionKey: 'email:view' },
        { permissionKey: 'notification:manage' },
    ]];
    const v2Client = await request(app, 'GET', '/api/permissions/catalog', null, {
        'X-Authorization-Keyset-Version': '2',
    });
    assert.equal(v2Client.statusCode, 200);
    assert.equal(v2Client.body.catalog.some(item => item.key === 'notification:manage'), true);
});

test('personnel authorization group responses hide grants outside the client keyset', async () => {
    const app = createApp(['personnel:policy:manage']);
    personnelService.listGroups = async () => [{
        id: '2',
        key: 'support',
        version: 4,
        permissions: [
            { key: 'email:view', tier: 'base' },
            { key: 'notification:manage', tier: 'base' },
        ],
    }];

    const response = await request(app, 'GET', '/api/personnel-groups');

    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.body.groups[0].permissions, [{ key: 'email:view', tier: 'base' }]);
    assert.equal(response.body.groups[0].version, 4);
});

test('membership mutation response filters nested group and effective permissions by client keyset', async () => {
    const app = createApp(['personnel:membership:manage']);
    personnelService.moveUserMembership = async () => ({
        membership: {
            userId: '7',
            group: {
                id: '2',
                key: 'support',
                permissions: [
                    { key: 'email:view', tier: 'base' },
                    { key: 'notification:manage', tier: 'base' },
                ],
            },
        },
        effectiveAuthorization: {
            state: 'ready',
            effectivePermissionKeys: ['email:view', 'notification:manage'],
            sources: [
                { key: 'email:view', source: 'group' },
                { key: 'notification:manage', source: 'group' },
            ],
        },
    });

    const oldClient = await request(app, 'PUT', '/api/users/7/group-membership', {
        groupId: 2,
        position: null,
    });
    assert.equal(oldClient.statusCode, 200);
    assert.deepEqual(oldClient.body.membership.group.permissions, [{ key: 'email:view', tier: 'base' }]);
    assert.deepEqual(oldClient.body.effectiveAuthorization.effectivePermissionKeys, ['email:view']);
    assert.deepEqual(oldClient.body.effectiveAuthorization.sources, [{ key: 'email:view', source: 'group' }]);

    models.sequelize.query = async () => [[
        { permissionKey: 'email:view' },
        { permissionKey: 'notification:manage' },
    ]];
    const v2Client = await request(app, 'PUT', '/api/users/7/group-membership', {
        groupId: 2,
        position: null,
    }, {
        'X-Authorization-Keyset-Version': '2',
    });
    assert.equal(v2Client.statusCode, 200);
    assert.equal(v2Client.body.membership.group.permissions.some(item => item.key === 'notification:manage'), true);
    assert.equal(v2Client.body.effectiveAuthorization.effectivePermissionKeys.includes('notification:manage'), true);
});

test('personnel group read routes allow membership managers without policy management', async () => {
    const app = createApp(['personnel:membership:manage']);
    personnelService.listGroups = async () => [];

    const response = await request(app, 'GET', '/api/personnel-groups');

    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.body, { groups: [] });
});

test('additional support access read is available to effective viewers but mutation requires membership management', async () => {
    const app = createApp(['personnel:effective-access:view'], true);
    personnelService.listAdditionalSupportAccesses = async () => ({ accesses: [], authorizationVersion: '7' });

    const readable = await request(app, 'GET', '/api/users/additional-support-access');
    assert.equal(readable.statusCode, 200);
    assert.deepEqual(readable.body, { accesses: [], authorizationVersion: '7' });

    const denied = await request(app, 'PUT', '/api/users/7/additional-support-access', {
        enabled: true,
        expectedAuthorizationVersion: '7',
    });
    assert.equal(denied.statusCode, 403);
    assert.equal(denied.body.code, 'AUTH_PERMISSION_DENIED');
});

test('production app route order serves additional support access before the users id route', async () => {
    installAuthMocks(['personnel:effective-access:view']);
    const app = createProductionApp({ runtimeState: { ready: true, bootstrappedAt: null, lastBootstrapError: null, backgroundTasks: { enabled: false, startedAt: null, reason: null } } });
    personnelService.listAdditionalSupportAccesses = async () => ({ accesses: [], authorizationVersion: '7' });

    const response = await request(app, 'GET', '/api/users/additional-support-access');

    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.body, { accesses: [], authorizationVersion: '7' });
});

test('additional support access mutation forwards revision payload and preserves source metadata', async () => {
    const app = createApp(['personnel:membership:manage']);
    let received = null;
    personnelService.setAdditionalSupportAccess = async args => {
        received = args;
        return {
            success: true,
            changed: true,
            user: { id: 7, username: 'agent', displayName: 'Agent', role: 'agent', department: 'agent', isActive: true },
            access: null,
            effectiveAuthorization: {
                state: 'ready',
                isRoot: false,
                group: { id: '10', key: 'customer_service', kind: 'customer_service', name: '客服组' },
                position: 'member',
                effectivePermissionKeys: ['email:view'],
                sources: [{ key: 'email:view', source: 'support:additional:base' }],
                additionalGroups: [{
                    id: '20',
                    key: 'support',
                    kind: 'support',
                    name: '支持组',
                    accessType: 'support_base',
                    source: 'support:additional:base',
                }],
                authorizationVersion: '8',
            },
        };
    };

    const response = await request(app, 'PUT', '/api/users/7/additional-support-access', {
        enabled: true,
        expectedAuthorizationVersion: '7',
    });

    assert.equal(response.statusCode, 200);
    assert.deepEqual(received, {
        actorUserId: 1,
        requestId: 'req-test',
        userId: '7',
        enabled: true,
        expectedAuthorizationVersion: '7',
    });
    assert.deepEqual(response.body.effectiveAuthorization.additionalGroups, [{
        id: '20',
        key: 'support',
        kind: 'support',
        name: '支持组',
        accessType: 'support_base',
        source: 'support:additional:base',
    }]);
});

test('personnel authorization routes preserve service 404, 409, and 503 contracts', async () => {
    const app = createApp(['personnel:policy:manage']);
    personnelService.getGroup = async () => {
        const error = new Error('分组不存在');
        error.status = 404;
        error.code = 'GROUP_NOT_FOUND';
        throw error;
    };
    personnelService.updateGroup = async () => {
        const error = new Error('分组版本已变化，请刷新后重试');
        error.status = 409;
        error.code = 'GROUP_VERSION_CONFLICT';
        throw error;
    };
    personnelService.listGroups = async () => {
        const error = new Error('授权控制状态不可用');
        error.status = 503;
        error.code = 'AUTHORIZATION_UNAVAILABLE';
        throw error;
    };

    const missing = await request(app, 'GET', '/api/personnel-groups/999');
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.body.code, 'GROUP_NOT_FOUND');
    assert.equal(missing.body.requestId, 'req-test');

    const conflict = await request(app, 'PATCH', '/api/personnel-groups/1', { version: 1, name: 'New' });
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.body.code, 'GROUP_VERSION_CONFLICT');

    const unavailable = await request(app, 'GET', '/api/personnel-groups');
    assert.equal(unavailable.statusCode, 503);
    assert.equal(unavailable.body.code, 'AUTHORIZATION_UNAVAILABLE');
});

test('personnel authorization routes preserve 400 validation contract', async () => {
    const app = createApp(['personnel:policy:manage']);
    personnelService.replaceGroupPermissions = async () => {
        const error = new Error('未知权限：bad:key');
        error.status = 400;
        error.code = 'INVALID_PERMISSION_SET';
        throw error;
    };

    const response = await request(app, 'PUT', '/api/personnel-groups/1/permissions', {
        version: 1,
        base: ['bad:key'],
        leaderExtra: [],
    });

    assert.equal(response.statusCode, 400);
    assert.deepEqual(response.body, {
        error: '未知权限：bad:key',
        code: 'INVALID_PERMISSION_SET',
        requestId: 'req-test',
    });
});

test('personnel authorization router does not intercept unknown api paths', async () => {
    const app = createApp(['personnel:policy:manage']);

    const response = await request(app, 'GET', '/api/not-a-personnel-route');

    assert.equal(response.statusCode, 404);
    assert.deepEqual(response.body, {
        error: 'Not Found',
        code: 'HTTP_NOT_FOUND',
        requestId: 'req-test',
    });
});

test('permission override route requires policy management, forwards input and maps service errors', async () => {
    const denied = await request(createApp(['personnel:membership:manage']), 'PUT', '/api/users/7/permission-overrides/knowledge:chat:use', { effect: 'deny' });
    assert.equal(denied.statusCode, 403);
    assert.equal(denied.body.requiredPermission, 'personnel:policy:manage');

    const app = createApp(['personnel:policy:manage']);
    const original = personnelService.setPermissionOverride;
    try {
        let received = null;
        personnelService.setPermissionOverride = async args => {
            received = args;
            return { userId: 7, permissionKey: args.permissionKey, effect: args.effect };
        };
        const ok = await request(app, 'PUT', '/api/users/7/permission-overrides/knowledge:chat:use', { effect: 'deny' });
        assert.equal(ok.statusCode, 200);
        assert.deepEqual(ok.body, { userId: 7, permissionKey: 'knowledge:chat:use', effect: 'deny' });
        assert.deepEqual(received, {
            actorUserId: 1, requestId: 'req-test', userId: '7', permissionKey: 'knowledge:chat:use', effect: 'deny',
        });

        personnelService.setPermissionOverride = original;
        const invalidKey = await request(app, 'PUT', '/api/users/7/permission-overrides/personnel:view', { effect: 'deny' });
        assert.equal(invalidKey.statusCode, 400);
        assert.equal(invalidKey.body.code, 'PERMISSION_NOT_OVERRIDABLE');
    } finally {
        personnelService.setPermissionOverride = original;
    }
});

test('users list and detail include permissionOverrides', async () => {
    const app = createApp(['personnel:view'], true);
    const seen = [];
    const originalFindAll = User.findAll;
    User.findAll = async options => { seen.push(options); return [{ id: 7, permissionOverrides: [{ permissionKey: 'knowledge:chat:use', effect: 'deny' }] }]; };
    User.findByPk = async (id, options) => {
        if (options?.include) seen.push(options);
        return { id, role: 'superadmin', isActive: true, permissionOverrides: [{ permissionKey: 'knowledge:chat:use', effect: 'grant' }], toJSON() { return this; } };
    };
    try {
        const list = await request(app, 'GET', '/api/users');
        assert.equal(list.statusCode, 200);
        assert.deepEqual(list.body.users[0].permissionOverrides, [{ permissionKey: 'knowledge:chat:use', effect: 'deny' }]);
        const detail = await request(app, 'GET', '/api/users/7');
        assert.equal(detail.statusCode, 200);
        assert.deepEqual(detail.body.permissionOverrides, [{ permissionKey: 'knowledge:chat:use', effect: 'grant' }]);
        assert.equal(seen.length, 2);
        assert.equal(seen.every(options => options.include?.[0]?.as === 'permissionOverrides'), true);
    } finally {
        User.findAll = originalFindAll;
    }
});

test('GET /api/auth/me reports canManageAdminRole from the owner config', async () => {
    const authRoutes = require('../routes/auth');
    const originalEnv = process.env.PERSONNEL_ROLE_OWNER_USER_IDS;
    installAuthMocks(['email:view']);
    const app = express();
    app.use(express.json());
    app.use('/api/auth', authRoutes);
    models.sequelize.query = async () => [[{ permissionKey: 'email:view' }]];
    try {
        process.env.PERSONNEL_ROLE_OWNER_USER_IDS = '1';
        const owner = await request(app, 'GET', '/api/auth/me');
        assert.equal(owner.statusCode, 200);
        assert.equal(owner.body.canManageAdminRole, true);
        process.env.PERSONNEL_ROLE_OWNER_USER_IDS = '2';
        const other = await request(app, 'GET', '/api/auth/me');
        assert.equal(other.body.canManageAdminRole, false);
    } finally {
        if (originalEnv === undefined) delete process.env.PERSONNEL_ROLE_OWNER_USER_IDS;
        else process.env.PERSONNEL_ROLE_OWNER_USER_IDS = originalEnv;
    }
});

test('PUT /api/users/:id/email-assignment requires personnel:membership:manage and forwards payload cleanly', async () => {
    const originalSet = personnelService.setUserEmailAssignment;
    const originalListWithVersion = personnelService.listGroupMembersWithVersion;
    try {
        const deniedApp = createApp(['personnel:view'], true);
        const denied = await request(deniedApp, 'PUT', '/api/users/27/email-assignment', {
            enabled: true,
            expectedAuthorizationVersion: '10',
        });
        assert.equal(denied.statusCode, 403);
        assert.equal(denied.body.code, 'AUTH_PERMISSION_DENIED');

        const allowedApp = createApp(['personnel:membership:manage']);
        let captured = null;
        personnelService.setUserEmailAssignment = async args => {
            captured = args;
            return {
                success: true,
                changed: true,
                userId: 27,
                allowEmailAssignment: true,
                authorizationVersion: '11',
            };
        };
        const response = await request(allowedApp, 'PUT', '/api/users/27/email-assignment', {
            enabled: true,
            expectedAuthorizationVersion: '10',
        });
        assert.equal(response.statusCode, 200);
        assert.deepEqual(captured, {
            actorUserId: 1,
            requestId: 'req-test',
            userId: '27',
            enabled: true,
            expectedAuthorizationVersion: '10',
        });
        assert.deepEqual(response.body, {
            success: true,
            changed: true,
            userId: 27,
            allowEmailAssignment: true,
            authorizationVersion: '11',
        });

        personnelService.listGroupMembersWithVersion = async () => ({
            members: [{ userId: 27, position: null, allowEmailAssignment: true, user: { id: 27 } }],
            authorizationVersion: '11',
        });
        const membersRes = await request(allowedApp, 'GET', '/api/personnel-groups/2/members');
        assert.equal(membersRes.statusCode, 200);
        assert.equal(membersRes.body.authorizationVersion, '11');
        assert.equal(membersRes.body.members[0].allowEmailAssignment, true);
    } finally {
        personnelService.setUserEmailAssignment = originalSet;
        personnelService.listGroupMembersWithVersion = originalListWithVersion;
    }
});

test('batch members use the restricted member operation, preserve revision and precede dynamic IDs',async t=>{
    const snapshot={authorizationVersion:'9007199254740993',groups:[{groupId:'2',version:3,members:[]}]};
    const list=t.mock.method(personnelService,'listAllGroupMembers',async()=>snapshot);
    for(const permission of ['personnel:policy:manage','personnel:membership:manage','personnel:account:manage']) {
        const result=await request(createApp([permission],true),'GET','/api/personnel-groups/members');
        assert.equal(result.statusCode,200);assert.deepEqual(result.body,snapshot);
    }
    for(const permission of ['personnel:effective-access:view','personnel:audit:view','email:view']) {
        const result=await request(createApp([permission],true),'GET','/api/personnel-groups/members');
        assert.equal(result.statusCode,403);
    }
    assert.equal(list.mock.callCount(),3);
});
