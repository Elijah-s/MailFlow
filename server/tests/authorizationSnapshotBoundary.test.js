const test = require('node:test');
const assert = require('node:assert/strict');

const {
    AUTHORIZATION_STATE,
    getAuthorizationSnapshot,
    getAuthorizationScopeGroupIds,
    hasPermission,
    explainEffectivePermissions,
} = require('../authorization/authorizationService');

function fixture() {
    const state = {
        user: { id: 7, role: 'agent', isActive: true, department: 'agent' },
        control: { revision: '9007199254740993' },
        membership: {
            groupId: '10',
            position: 'member',
            group: {
                id: '10', kind: 'customer_service', isActive: true,
                permissions: [{ permissionKey: 'email:view', tier: 'base' }],
            },
        },
        additional: [],
        overrides: [],
    };
    const calls = [];
    const read = key => async (...args) => {
        calls.push({ key, args });
        return state[key];
    };
    const models = {
        User: { findByPk: read('user') },
        PersonnelAuthorizationControl: { findByPk: read('control') },
        PersonnelGroupMembership: { findOne: read('membership') },
        PersonnelGroup: {},
        PersonnelGroupPermission: {},
        PersonnelAdditionalGroupAccess: { findAll: read('additional') },
        PersonnelPermissionOverride: { findAll: read('overrides') },
    };
    return { state, models, calls, load: options => getAuthorizationSnapshot(7, { models, ...options }) };
}

test('missing and inactive users deny even root before reading authorization state', async (t) => {
    for (const user of [null, { id: 7, role: 'superadmin', isActive: false }]) {
        await t.test(user ? 'inactive root' : 'missing user', async () => {
            const f = fixture();
            f.state.user = user;
            const snapshot = await f.load();

            assert.equal(snapshot.state, AUTHORIZATION_STATE.DENIED);
            assert.equal(snapshot.reason, 'inactive-or-missing-user');
            assert.equal(hasPermission(snapshot, 'email:view'), false);
            assert.deepEqual(explainEffectivePermissions(snapshot).effectivePermissionKeys, []);
            assert.deepEqual(f.calls.map(call => call.key), ['user']);
        });
    }
});

test('missing control row rejects both root and ordinary authorization', async (t) => {
    for (const role of ['agent', 'superadmin']) {
        await t.test(role, async () => {
            const f = fixture();
            f.state.user.role = role;
            f.state.control = null;
            await assert.rejects(f.load(), error => error.code === 'AUTH_STATE_INVALID'
                && /control row is missing/.test(error.message));
            assert.deepEqual(f.calls.map(call => call.key), ['user', 'control']);
        });
    }
});

test('legacy role, missing group, inactive group and invalid position cannot produce grants', async (t) => {
    const cases = [
        ['legacy admin', f => { f.state.user.role = 'admin'; }, /non-canonical role/],
        ['missing group', f => { f.state.membership.group = null; }, /missing personnel group membership/],
        ['inactive group', f => { f.state.membership.group.isActive = false; }, /inactive personnel group/],
        ['missing customer-service position', f => { f.state.membership.position = null; }, /invalid position/],
        ['support with leader position', f => { f.state.membership.group.kind = 'support'; f.state.membership.position = 'leader'; }, /must not have a position/],
    ];
    for (const [name, mutate, message] of cases) {
        await t.test(name, async () => {
            const f = fixture();
            mutate(f);
            await assert.rejects(f.load(), error => error.code === 'AUTH_STATE_INVALID'
                && message.test(error.message));
            assert.equal(f.calls.some(call => call.key === 'additional'), false);
            assert.equal(f.calls.some(call => call.key === 'overrides'), false);
        });
    }
});

test('every authorization read failure propagates without producing a legacy permission fallback', async (t) => {
    const reads = [
        ['User', 'findByPk'],
        ['PersonnelAuthorizationControl', 'findByPk'],
        ['PersonnelGroupMembership', 'findOne'],
        ['PersonnelAdditionalGroupAccess', 'findAll'],
        ['PersonnelPermissionOverride', 'findAll'],
    ];
    for (const [model, method] of reads) {
        await t.test(model, async () => {
            const f = fixture();
            const failure = new Error(`${model} unavailable`);
            f.models[model][method] = async () => { throw failure; };
            await assert.rejects(f.load(), error => error === failure);
        });
    }
});

test('authorization snapshot reads share the caller transaction and preserve large revision strings', async () => {
    const f = fixture();
    const transaction = { id: 'authorization-transaction' };
    const snapshot = await f.load({ transaction });

    assert.equal(snapshot.authorizationVersion, '9007199254740993');
    assert.equal(f.calls.length, 5);
    for (const call of f.calls) {
        assert.equal(call.args.at(-1).transaction, transaction, call.key);
    }
    assert.deepEqual(f.calls.find(call => call.key === 'additional').args[0].where,
        { userId: 7, accessType: 'support_base', isActive: true });
    assert.deepEqual(f.calls.find(call => call.key === 'overrides').args[0].where, { userId: 7 });
});

test('next snapshot immediately reflects group policy and personal override revocation', async () => {
    const f = fixture();
    f.state.membership.group.permissions.push({ permissionKey: 'email:write', tier: 'base' });
    f.state.overrides = [{ permissionKey: 'knowledge:chat:use', effect: 'grant' }];
    const before = await f.load();
    assert.equal(hasPermission(before, 'email:write'), true);
    assert.equal(hasPermission(before, 'knowledge:chat:use'), true);

    f.state.control.revision = '9007199254740994';
    f.state.membership.group.permissions.pop();
    f.state.overrides = [{ permissionKey: 'knowledge:chat:use', effect: 'deny' }];
    const after = await f.load();

    assert.equal(after.authorizationVersion, '9007199254740994');
    assert.equal(hasPermission(after, 'email:write'), false);
    assert.equal(hasPermission(after, 'knowledge:chat:use'), false);
    assert.deepEqual(after.sources, [{ key: 'email:view', source: 'customer_service:base' }]);
    assert.equal(hasPermission(before, 'email:write'), true);
});

test('additional support policy changes and revocation take effect on the next snapshot', async () => {
    const f = fixture();
    const support = {
        id: '20', kind: 'support', isSystem: true, isActive: true,
        permissions: [
            { permissionKey: 'email:view', tier: 'base' },
            { permissionKey: 'mail-account:manage', tier: 'base' },
        ],
    };
    f.state.additional = [{ accessType: 'support_base', group: support }];
    assert.equal(hasPermission(await f.load(), 'mail-account:manage'), true);

    support.permissions.pop();
    assert.equal(hasPermission(await f.load(), 'mail-account:manage'), false);
    f.state.additional = [];
    const revoked = await f.load();
    assert.deepEqual(revoked.additionalGroups, []);
    assert.deepEqual(revoked.sources, [{ key: 'email:view', source: 'customer_service:base' }]);
    assert.equal(revoked.group.kind, 'customer_service');
    assert.equal(revoked.position, 'member');
});

test('corrupt additional support access fails closed for unsupported type, primary identity and group state', async (t) => {
    const cases = [
        ['unsupported type', (f, access) => { access.accessType = 'arbitrary'; }],
        ['support primary group', f => { f.state.membership.group.kind = 'support'; f.state.membership.position = null; }],
        ['missing group', (f, access) => { access.group = null; }],
        ['inactive group', (f, access) => { access.group.isActive = false; }],
        ['non-system group', (f, access) => { access.group.isSystem = false; }],
    ];
    for (const [name, mutate] of cases) {
        await t.test(name, async () => {
            const f = fixture();
            const access = { accessType: 'support_base', group: {
                id: '20', kind: 'support', isSystem: true, isActive: true, permissions: [],
            } };
            f.state.additional = [access];
            mutate(f, access);
            await assert.rejects(f.load(), error => error.code === 'AUTH_STATE_INVALID');
            assert.equal(f.calls.some(call => call.key === 'overrides'), false);
        });
    }
});

test('scope group IDs come from validated primary and additional groups and retain bigint precision', () => {
    const ids = getAuthorizationScopeGroupIds({
        state: 'ready', isRoot: false, group: { id: '9007199254740993' },
        additionalGroups: [{ id: '20' }, { id: '9007199254740993' }, { id: '9223372036854775807' }],
    });
    assert.deepEqual(ids, ['9007199254740993', '20', '9223372036854775807']);
    assert.equal(Object.isFrozen(ids), true);
    assert.deepEqual(getAuthorizationScopeGroupIds({ state: 'ready', isRoot: true, additionalGroups: [] }), []);
});

test('scope group IDs reject unavailable snapshots and non-canonical or out-of-range group IDs', () => {
    for (const snapshot of [null, { state: 'denied' }, { state: 'ready' },
        { state: 'ready', additionalGroups: [] }]) {
        assert.throws(() => getAuthorizationScopeGroupIds(snapshot), error => error.code === 'AUTH_STATE_INVALID');
    }
    for (const id of ['0', '-1', '01', ' 1', '1.5', '1e2', '9223372036854775808', undefined]) {
        assert.throws(() => getAuthorizationScopeGroupIds({
            state: 'ready', group: { id }, additionalGroups: [],
        }), error => error.code === 'AUTH_STATE_INVALID', String(id));
    }
});
