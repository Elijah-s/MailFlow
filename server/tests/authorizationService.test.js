const test = require('node:test');
const assert = require('node:assert/strict');

const {
    AUTHORIZATION_STATE,
    getAuthorizationSnapshot,
    hasPermission,
    explainEffectivePermissions,
} = require('../authorization/authorizationService');
const { GROUP_KINDS } = require('../authorization/permissionCatalog');
const personnelService = require('../authorization/personnelAuthorizationService');

function makeModels({ user, membership, control = { revision: '7' }, additionalAccesses = [], overrides = [], findUserError = null } = {}) {
    return {
        User: {
            async findByPk() {
                if (findUserError) throw findUserError;
                return user || null;
            },
        },
        PersonnelAuthorizationControl: {
            async findByPk() {
                return control;
            },
        },
        PersonnelGroupMembership: {
            async findOne() {
                return membership || null;
            },
        },
        PersonnelGroup: {},
        PersonnelGroupPermission: {},
        PersonnelAdditionalGroupAccess: {
            async findAll() {
                return additionalAccesses;
            },
        },
        PersonnelPermissionOverride: {
            async findAll() {
                return overrides;
            },
        },
    };
}

function makeUser(overrides = {}) {
    return {
        id: 7,
        username: 'agent-a',
        displayName: 'Agent A',
        role: 'agent',
        department: 'agent',
        employeeId: 'E007',
        isActive: true,
        ...overrides,
    };
}

function makeMembership({ kind = 'customer_service', position = 'member', permissions = [] } = {}) {
    return {
        userId: 7,
        groupId: '10',
        position,
        group: {
            id: '10',
            key: `${kind}-group`,
            kind,
            name: `${kind} group`,
            isActive: true,
            permissions: permissions.map(([permissionKey, tier = 'base']) => ({ permissionKey, tier })),
        },
    };
}

function makeAdditionalAccess({ groupKind = 'support', permissions = [['email:view', 'base']] } = {}) {
    return {
        id: '501',
        userId: 7,
        groupId: '20',
        accessType: 'support_base',
        isActive: true,
        group: {
            id: '20',
            key: 'support',
            kind: groupKind,
            name: '支持组',
            isSystem: true,
            isActive: true,
            permissions: permissions.map(([permissionKey, tier = 'base']) => ({ permissionKey, tier })),
        },
    };
}

test('stored retired and unknown grants and overrides are ignored without losing current permissions', async () => {
    const membership = makeMembership({ permissions: [
        ['email:view'], ['auto-reply:view'], ['unknown:permission'],
    ] });
    const snapshot = await getAuthorizationSnapshot(7, {
        models: makeModels({
            user: makeUser(),
            membership,
            additionalAccesses: [makeAdditionalAccess({ permissions: [
                ['email:view'], ['email:write'], ['auto-reply:manage'],
            ] })],
            overrides: [
                { permissionKey: 'auto-reply:view', effect: 'grant' },
                { permissionKey: 'auto-reply:manage', effect: 'deny' },
                { permissionKey: 'unknown:override', effect: 'grant' },
            ],
        }),
    });

    assert.equal(snapshot.state, AUTHORIZATION_STATE.READY);
    assert.deepEqual(snapshot.effectivePermissionKeys, ['email:view', 'email:write']);
    assert.equal(hasPermission(snapshot, 'auto-reply:view'), false);
    assert.equal(snapshot.sources.some(source => source.key.startsWith('auto-reply:')), false);
    assert.deepEqual(personnelService._internal.serializeGroup(membership.group).permissions,
        [{ key: 'email:view', tier: 'base' }]);
    assert.throws(() => personnelService._internal.normalizeGrantPayload(
        GROUP_KINDS.SUPPORT, ['email:view', 'auto-reply:view'], []
    ), error => error.code === 'INVALID_PERMISSION_SET');
});

test('authorization service grants every catalog key to superadmin root', async () => {
    const snapshot = await getAuthorizationSnapshot(1, {
        models: makeModels({ user: makeUser({ id: 1, role: 'superadmin', department: null }) }),
    });

    assert.equal(snapshot.state, AUTHORIZATION_STATE.READY);
    assert.equal(snapshot.isRoot, true);
    assert.equal(snapshot.authorizationVersion, '7');
    assert.equal(hasPermission(snapshot, 'knowledge:config:manage'), true);
    assert.equal(hasPermission({ authorization: snapshot }, 'personnel:policy:manage'), true);
    assert.equal(hasPermission(snapshot, 'unknown:permission'), false);
});

test('authorization service computes customer-service leader union from group grants', async () => {
    const snapshot = await getAuthorizationSnapshot(7, {
        models: makeModels({
            user: makeUser(),
            membership: makeMembership({
                position: 'leader',
                permissions: [
                    ['email:view', 'base'],
                    ['email:write', 'base'],
                    ['analytics:view', 'base'],
                    ['quality-review:view', 'leader_extra'],
                    ['external-api:view', 'leader_extra'],
                    ['token-usage:view', 'leader_extra'],
                ],
            }),
        }),
    });

    assert.equal(snapshot.group.kind, 'customer_service');
    assert.equal(snapshot.position, 'leader');
    assert.equal(hasPermission(snapshot, 'email:write'), true);
    assert.equal(hasPermission(snapshot, 'quality-review:view'), true);
    assert.equal(hasPermission(snapshot, 'quality-review:manage'), false);

    const explanation = explainEffectivePermissions(snapshot);
    assert.deepEqual(explanation.effectivePermissionKeys, snapshot.effectivePermissionKeys);
    assert.equal(explanation.authorizationVersion, '7');
});

test('authorization service rejects missing membership and invalid grants', async () => {
    await assert.rejects(
        () => getAuthorizationSnapshot(7, { models: makeModels({ user: makeUser() }) }),
        /missing personnel group membership/
    );

    await assert.rejects(
        () => getAuthorizationSnapshot(7, {
            models: makeModels({
                user: makeUser(),
                membership: makeMembership({
                    permissions: [['quality-review:manage', 'base']],
                }),
            }),
        }),
        /not grantable|missing prerequisite/
    );
});

test('authorization service rejects corrupt raw group and grant state', async () => {
    await assert.rejects(
        () => getAuthorizationSnapshot(7, {
            models: makeModels({
                user: makeUser(),
                membership: makeMembership({
                    kind: 'unknown',
                    position: null,
                    permissions: [['email:view', 'base']],
                }),
            }),
        }),
        /Unknown personnel group kind/
    );

    await assert.rejects(
        () => getAuthorizationSnapshot(7, {
            models: makeModels({
                user: makeUser(),
                membership: makeMembership({
                    permissions: [['email:view', 'invalid']],
                }),
            }),
        }),
        /Invalid permission tier/
    );

    await assert.rejects(
        () => getAuthorizationSnapshot(7, {
            models: makeModels({
                user: makeUser(),
                membership: makeMembership({
                    permissions: [['personnel:policy:manage', 'base']],
                }),
            }),
        }),
        /Root-only permission/
    );

    await assert.rejects(
        () => getAuthorizationSnapshot(7, {
            models: makeModels({
                user: makeUser({ department: 'support' }),
                membership: makeMembership({
                    kind: 'support',
                    position: null,
                    permissions: [['quality-review:view', 'leader_extra']],
                }),
            }),
        }),
        /leader-extra/i
    );

    await assert.rejects(
        () => getAuthorizationSnapshot(7, {
            models: makeModels({
                user: makeUser({ department: 'support' }),
                membership: makeMembership({
                    kind: 'support',
                    position: null,
                    permissions: [['quality-review:manage', 'base']],
                }),
            }),
        }),
        /without prerequisite/
    );

    await assert.rejects(
        () => getAuthorizationSnapshot(7, {
            models: makeModels({
                user: makeUser(),
                membership: makeMembership({
                    position: 'leader',
                    permissions: [
                        ['email:view', 'base'],
                        ['email:view', 'leader_extra'],
                    ],
                }),
            }),
        }),
        /duplicates base grant/
    );
});

test('authorization service ignores customer-service leader-extra grants for members', async () => {
    const snapshot = await getAuthorizationSnapshot(7, {
        models: makeModels({
            user: makeUser(),
            membership: makeMembership({
                position: 'member',
                permissions: [
                    ['email:view', 'base'],
                    ['quality-review:view', 'leader_extra'],
                ],
            }),
        }),
    });

    assert.equal(hasPermission(snapshot, 'email:view'), true);
    assert.equal(hasPermission(snapshot, 'quality-review:view'), false);
});

test('authorization service unions support base grants without changing customer-service identity', async () => {
    const snapshot = await getAuthorizationSnapshot(7, {
        models: makeModels({
            user: makeUser(),
            membership: makeMembership({
                permissions: [['email:view', 'base']],
            }),
            additionalAccesses: [makeAdditionalAccess({
                permissions: [
                    ['email:view', 'base'],
                    ['mail-account:manage', 'base'],
                ],
            })],
        }),
    });

    assert.equal(snapshot.group.kind, GROUP_KINDS.CUSTOMER_SERVICE);
    assert.equal(snapshot.position, 'member');
    assert.equal(hasPermission(snapshot, 'mail-account:manage'), true);
    assert.deepEqual(snapshot.additionalGroups, [{
        id: '20',
        key: 'support',
        kind: 'support',
        name: '支持组',
        accessType: 'support_base',
        source: 'support:additional:base',
    }]);
    assert.deepEqual(snapshot.sources.filter(source => source.key === 'mail-account:manage'), [
        { key: 'mail-account:manage', source: 'support:additional:base' },
    ]);
});

test('authorization service rejects invalid additional support sources and incomplete prerequisites', async () => {
    await assert.rejects(
        () => getAuthorizationSnapshot(7, {
            models: makeModels({
                user: makeUser(),
                membership: makeMembership({ permissions: [['email:view', 'base']] }),
                additionalAccesses: [makeAdditionalAccess({
                    permissions: [['mail-account:manage', 'base']],
                })],
            }),
        }),
        /without prerequisite/
    );

    await assert.rejects(
        () => getAuthorizationSnapshot(7, {
            models: makeModels({
                user: makeUser(),
                membership: makeMembership({ permissions: [['email:view', 'base']] }),
                additionalAccesses: [makeAdditionalAccess({ groupKind: 'customer_service' })],
            }),
        }),
        /invalid additional support group access/
    );
});

test('authorization service fails closed for missing snapshots and legacy permission aliases', async () => {
    assert.equal(hasPermission(null, 'email:write'), false);
    assert.equal(hasPermission({ role: 'superadmin' }, 'email:write'), false);

    const snapshot = await getAuthorizationSnapshot(7, {
        models: makeModels({
            user: makeUser({ department: 'operations' }),
            membership: makeMembership({
                kind: 'operations',
                position: null,
                permissions: [
                    ['email:view', 'base'],
                    ['analytics:view', 'base'],
                    ['mail-account:manage', 'base'],
                    ['announcement:manage', 'base'],
                ],
            }),
        }),
    });

    assert.equal(hasPermission(snapshot, 'system:config'), true);
    assert.equal(hasPermission(snapshot, 'email:write'), false);
});

test('permission overrides: deny removes, grant needs prerequisites, root ignores', async () => {
    const withChat = makeMembership({ kind: 'operations', position: null, permissions: [['email:view'], ['knowledge:chat:use']] });
    const withoutChat = makeMembership({ kind: 'operations', position: null, permissions: [['email:view']] });
    const noEmail = makeMembership({ kind: 'operations', position: null, permissions: [['analytics:view']] });
    const snap = (membership, overrides, user = makeUser({ department: 'operations' })) =>
        getAuthorizationSnapshot(7, { models: makeModels({ user, membership, overrides }) });

    const denied = await snap(withChat, [{ permissionKey: 'knowledge:chat:use', effect: 'deny' }]);
    assert.equal(hasPermission(denied, 'knowledge:chat:use'), false);
    assert.equal(denied.sources.some(source => source.key === 'knowledge:chat:use'), false);

    const granted = await snap(withoutChat, [{ permissionKey: 'knowledge:chat:use', effect: 'grant' }]);
    assert.equal(hasPermission(granted, 'knowledge:chat:use'), true);
    assert.deepEqual(granted.sources.find(source => source.key === 'knowledge:chat:use'), { key: 'knowledge:chat:use', source: 'user:override' });

    const ungrantable = await snap(noEmail, [{ permissionKey: 'knowledge:chat:use', effect: 'grant' }]);
    assert.equal(hasPermission(ungrantable, 'knowledge:chat:use'), false);

    const ignoredKey = await snap(withoutChat, [{ permissionKey: 'personnel:view', effect: 'grant' }]);
    assert.equal(hasPermission(ignoredKey, 'personnel:view'), false);

    const root = await snap(withChat, [{ permissionKey: 'knowledge:chat:use', effect: 'deny' }], makeUser({ role: 'superadmin', department: null }));
    assert.equal(hasPermission(root, 'knowledge:chat:use'), true);
});
