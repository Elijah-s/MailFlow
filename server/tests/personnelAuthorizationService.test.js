const test = require('node:test');
const assert = require('node:assert/strict');

const {
    GROUP_KINDS,
} = require('../authorization/permissionCatalog');
const service = require('../authorization/personnelAuthorizationService');
const models = require('../models');

const {
    normalizeGrantPayload,
    normalizePositionForGroup,
    normalizeAuditResourceId,
} = service._internal;

const originalMethods = {
    transaction: models.sequelize.transaction,
    query: models.sequelize.query,
    controlFindByPk: models.PersonnelAuthorizationControl.findByPk,
    mutationCreate: models.PersonnelAuthorizationMutation.create,
    auditCreate: models.AuditLog.create,
    identityCreate: models.EmployeeIdentity.create,
    identityCount: models.EmployeeIdentity.count,
    groupFindByPk: models.PersonnelGroup.findByPk,
    groupFindOne: models.PersonnelGroup.findOne,
    groupCreate: models.PersonnelGroup.create,
    userFindByPk: models.User.findByPk,
    userFindOne: models.User.findOne,
    userCreate: models.User.create,
    membershipFindByPk: models.PersonnelGroupMembership.findByPk,
    membershipFindOne: models.PersonnelGroupMembership.findOne,
    membershipCount: models.PersonnelGroupMembership.count,
    membershipCreate: models.PersonnelGroupMembership.create,
    membershipDestroy: models.PersonnelGroupMembership.destroy,
    membershipUpsert: models.PersonnelGroupMembership.upsert,
    permissionDestroy: models.PersonnelGroupPermission.destroy,
    permissionBulkCreate: models.PersonnelGroupPermission.bulkCreate,
    additionalAccessFindAll: models.PersonnelAdditionalGroupAccess.findAll,
    additionalAccessFindOne: models.PersonnelAdditionalGroupAccess.findOne,
    additionalAccessCreate: models.PersonnelAdditionalGroupAccess.create,
};

test.afterEach(() => {
    models.sequelize.transaction = originalMethods.transaction;
    models.sequelize.query = originalMethods.query;
    models.PersonnelAuthorizationControl.findByPk = originalMethods.controlFindByPk;
    models.PersonnelAuthorizationMutation.create = originalMethods.mutationCreate;
    models.AuditLog.create = originalMethods.auditCreate;
    models.EmployeeIdentity.create = originalMethods.identityCreate;
    models.EmployeeIdentity.count = originalMethods.identityCount;
    models.PersonnelGroup.findByPk = originalMethods.groupFindByPk;
    models.PersonnelGroup.findOne = originalMethods.groupFindOne;
    models.PersonnelGroup.create = originalMethods.groupCreate;
    models.User.findByPk = originalMethods.userFindByPk;
    models.User.findOne = originalMethods.userFindOne;
    models.User.create = originalMethods.userCreate;
    models.PersonnelGroupMembership.findByPk = originalMethods.membershipFindByPk;
    models.PersonnelGroupMembership.findOne = originalMethods.membershipFindOne;
    models.PersonnelGroupMembership.count = originalMethods.membershipCount;
    models.PersonnelGroupMembership.create = originalMethods.membershipCreate;
    models.PersonnelGroupMembership.destroy = originalMethods.membershipDestroy;
    models.PersonnelGroupMembership.upsert = originalMethods.membershipUpsert;
    models.PersonnelGroupPermission.destroy = originalMethods.permissionDestroy;
    models.PersonnelGroupPermission.bulkCreate = originalMethods.permissionBulkCreate;
    models.PersonnelAdditionalGroupAccess.findAll = originalMethods.additionalAccessFindAll;
    models.PersonnelAdditionalGroupAccess.findOne = originalMethods.additionalAccessFindOne;
    models.PersonnelAdditionalGroupAccess.create = originalMethods.additionalAccessCreate;
});

function setupMutationHarness({ revision = '10', transactionId = '201', defaultCustomerServiceGroupId = '1' } = {}) {
    const transaction = { LOCK: { UPDATE: 'UPDATE' } };
    const auditRows = [];
    const controlUpdates = [];

    models.sequelize.transaction = async callback => callback(transaction);
    models.sequelize.query = async () => [{ transactionId }];
    models.PersonnelAuthorizationControl.findByPk = async () => ({
        revision,
        defaultCustomerServiceGroupId,
        async update(values) {
            controlUpdates.push(values);
            Object.assign(this, values);
            return this;
        },
    });
    models.AuditLog.create = async values => {
        auditRows.push(values);
        return { id: 90 };
    };
    models.PersonnelAuthorizationMutation.create = async values => ({ ...values, id: '91' });
    models.PersonnelAdditionalGroupAccess.findAll = async () => [];

    return { transaction, auditRows, controlUpdates };
}

function makeGroup(overrides = {}) {
    return {
        id: overrides.id || '12',
        key: overrides.key || 'customer_service_custom',
        name: overrides.name || '客服一组',
        description: overrides.description ?? null,
        kind: overrides.kind || GROUP_KINDS.CUSTOMER_SERVICE,
        isSystem: overrides.isSystem === true,
        isActive: overrides.isActive !== false,
        version: overrides.version || 3,
        permissions: overrides.permissions || [],
        memberships: overrides.memberships || [],
        async update(values) {
            Object.assign(this, values);
            return this;
        },
        async destroy() {
            this.destroyed = true;
        },
        get() {
            return this;
        },
    };
}

function setupSerializedMutationHarness({ revision = 1 } = {}) {
    const transaction = { LOCK: { UPDATE: 'UPDATE' } };
    const auditRows = [];
    const controlUpdates = [];
    let currentRevision = BigInt(revision);
    let chain = Promise.resolve();

    models.sequelize.transaction = async callback => {
        const run = chain.then(() => callback(transaction));
        chain = run.catch(() => {});
        return run;
    };
    models.sequelize.query = async () => [{ transactionId: `tx-${currentRevision.toString()}` }];
    models.PersonnelAuthorizationControl.findByPk = async () => ({
        revision: currentRevision.toString(),
        defaultCustomerServiceGroupId: '1',
        async update(values) {
            controlUpdates.push(values);
            currentRevision = BigInt(String(values.revision));
            return this;
        },
    });
    models.AuditLog.create = async values => {
        auditRows.push(values);
        return { id: 100 + auditRows.length };
    };
    models.PersonnelAuthorizationMutation.create = async values => ({ ...values, id: String(200 + auditRows.length) });

    return { auditRows, controlUpdates };
}

function setupAdditionalSupportAccessHarness({ revision = '10' } = {}) {
    const harness = setupMutationHarness({ revision });
    const control = {
        revision,
        defaultCustomerServiceGroupId: '10',
        async update(values) {
            harness.controlUpdates.push(values);
            Object.assign(this, values);
            return this;
        },
    };
    models.PersonnelAuthorizationControl.findByPk = async () => control;
    const primaryGroup = makeGroup({
        id: '10',
        key: 'customer_service_default',
        kind: GROUP_KINDS.CUSTOMER_SERVICE,
        isSystem: true,
        permissions: [{ permissionKey: 'email:view', tier: 'base' }],
    });
    const supportGroup = makeGroup({
        id: '20',
        key: 'support',
        name: '支持组',
        kind: GROUP_KINDS.SUPPORT,
        isSystem: true,
        permissions: [
            { permissionKey: 'email:view', tier: 'base' },
            { permissionKey: 'mail-account:manage', tier: 'base' },
        ],
    });
    const user = {
        id: 8,
        username: 'customer-service-agent',
        displayName: '客服人员',
        role: 'agent',
        department: 'agent',
        employeeId: 'E008',
        isActive: true,
        async update(values) {
            Object.assign(this, values);
            return this;
        },
        get() {
            return this;
        },
    };
    const membership = {
        userId: 8,
        groupId: '10',
        position: 'member',
        group: primaryGroup,
    };
    let access = null;
    models.User.findByPk = async () => user;
    models.PersonnelGroupMembership.findByPk = async () => membership;
    models.PersonnelGroupMembership.findOne = async () => membership;
    models.PersonnelGroup.findByPk = async () => primaryGroup;
    models.PersonnelGroup.findOne = async () => supportGroup;
    models.PersonnelAdditionalGroupAccess.findOne = async () => access;
    models.PersonnelAdditionalGroupAccess.findAll = async () => access?.isActive ? [access] : [];
    models.PersonnelAdditionalGroupAccess.create = async values => {
        access = {
            id: '501',
            ...values,
            group: supportGroup,
            async update(nextValues) {
                Object.assign(this, nextValues);
                return this;
            },
            get() {
                return this;
            },
        };
        return access;
    };

    return { ...harness, user, membership, supportGroup, getAccess: () => access };
}

test('personnel authorization catalog exposes code-owned definitions without route-derived keys', () => {
    const catalog = service.serializeCatalog();
    assert.ok(catalog.length > 30);
    assert.equal(catalog.some(item => item.key === 'personnel:policy:manage'), true);
    assert.equal(catalog.some(item => item.key.includes('/api/')), false);
    assert.deepEqual(
        catalog.find(item => item.key === 'personnel:policy:manage').allowedKinds,
        []
    );
});

test('permission replacement rejects unknown, duplicate-tier, and missing prerequisite grants', () => {
    assert.throws(
        () => normalizeGrantPayload(GROUP_KINDS.CUSTOMER_SERVICE, ['unknown:permission'], []),
        /未知权限/
    );
    assert.throws(
        () => normalizeGrantPayload(GROUP_KINDS.CUSTOMER_SERVICE, ['email:view'], ['email:view']),
        /duplicates base grant/
    );
    assert.throws(
        () => normalizeGrantPayload(GROUP_KINDS.SUPPORT, ['quality-review:manage'], []),
        /without prerequisite/
    );
});

test('permission replacement enforces leader-extra only for customer-service groups', () => {
    assert.throws(
        () => normalizeGrantPayload(GROUP_KINDS.SUPPORT, ['email:view'], ['quality-review:view']),
        /非客服组不能配置组长补充权限/
    );

    const grants = normalizeGrantPayload(
        GROUP_KINDS.CUSTOMER_SERVICE,
        ['email:view', 'email:view'],
        ['quality-review:view']
    );
    assert.deepEqual(grants, [
        { permissionKey: 'email:view', tier: 'base' },
        { permissionKey: 'quality-review:view', tier: 'leader_extra' },
    ]);
});

test('membership move position validation follows group kind', () => {
    assert.equal(normalizePositionForGroup(GROUP_KINDS.CUSTOMER_SERVICE, 'member'), 'member');
    assert.equal(normalizePositionForGroup(GROUP_KINDS.CUSTOMER_SERVICE, 'leader'), 'leader');
    assert.equal(normalizePositionForGroup(GROUP_KINDS.SUPPORT, undefined), null);
    assert.equal(normalizePositionForGroup(GROUP_KINDS.OPERATIONS, null), null);

    assert.throws(
        () => normalizePositionForGroup(GROUP_KINDS.CUSTOMER_SERVICE, null),
        /客服组必须选择组员或组长/
    );
    assert.throws(
        () => normalizePositionForGroup(GROUP_KINDS.SUPPORT, 'leader'),
        /不区分组员\/组长/
    );
});

test('audit resource id stays within AuditLog integer field limits', () => {
    assert.equal(normalizeAuditResourceId('12'), 12);
    assert.equal(normalizeAuditResourceId(''), null);
    assert.equal(normalizeAuditResourceId('abc'), null);
    assert.equal(normalizeAuditResourceId('3000000000'), null);
});

test('permission replacement writes before/after authorization audit evidence in the mutation transaction', async () => {
    const transaction = { LOCK: { UPDATE: 'UPDATE' } };
    const controlUpdates = [];
    const auditRows = [];
    const groupFindCalls = [];
    const group = {
        id: '12',
        key: 'support',
        name: 'Support',
        description: null,
        kind: GROUP_KINDS.SUPPORT,
        isSystem: true,
        isActive: true,
        version: 3,
        permissions: [
            { permissionKey: 'email:view', tier: 'base' },
            { permissionKey: 'analytics:view', tier: 'base' },
        ],
        memberships: [],
        async update(values) {
            Object.assign(this, values);
            return this;
        },
        get() {
            return this;
        },
    };

    models.sequelize.transaction = async callback => callback(transaction);
    models.sequelize.query = async () => [{ transactionId: '101' }];
    models.PersonnelAuthorizationControl.findByPk = async () => ({
        revision: '7',
        async update(values) {
            controlUpdates.push(values);
            this.revision = values.revision;
            this.lastMutationId = values.lastMutationId;
            return this;
        },
    });
    models.AuditLog.create = async values => {
        auditRows.push(values);
        return { id: 55 };
    };
    models.PersonnelAuthorizationMutation.create = async values => ({ ...values, id: '66' });
    models.PersonnelGroup.findByPk = async (id, options) => {
        groupFindCalls.push({ id, options });
        return group;
    };
    models.PersonnelGroupPermission.destroy = async () => 2;
    models.PersonnelGroupPermission.bulkCreate = async rows => rows;

    const updated = await service.replaceGroupPermissions({
        actorUserId: 1,
        requestId: 'req-1',
        groupId: 12,
        version: 3,
        base: ['email:view', 'analytics:view', 'analytics:manage'],
        leaderExtra: [],
    });

    assert.equal(updated.version, 4);
    assert.equal(groupFindCalls[0].options.lock, transaction.LOCK.UPDATE);
    assert.equal(groupFindCalls[0].options.include, undefined);
    assert.equal(groupFindCalls[1].options.lock, undefined);
    assert.equal(groupFindCalls[1].options.transaction, transaction);
    assert.equal(groupFindCalls[1].options.include[0].as, 'permissions');
    assert.equal(controlUpdates[0].revision, '8');
    assert.equal(controlUpdates[0].lastMutationId, '66');
    assert.equal(auditRows.length, 1);
    assert.equal(auditRows[0].action, 'personnel.group.permissions.replace');
    assert.equal(auditRows[0].resource, service.AUTHZ_RESOURCE);
    assert.equal(auditRows[0].resourceId, 12);
    assert.equal(auditRows[0].details.actorUserId, 1);
    assert.equal(auditRows[0].details.requestId, 'req-1');
    assert.equal(auditRows[0].details.previousRevision, '7');
    assert.equal(auditRows[0].details.authorizationRevision, '8');
    assert.deepEqual(auditRows[0].details.target, {
        type: 'personnel_group',
        groupId: '12',
        key: 'support',
    });
    assert.deepEqual(auditRows[0].details.before.permissions, [
        { key: 'analytics:view', tier: 'base' },
        { key: 'email:view', tier: 'base' },
    ]);
    assert.deepEqual(auditRows[0].details.after.permissions, [
        { key: 'analytics:manage', tier: 'base' },
        { key: 'analytics:view', tier: 'base' },
        { key: 'email:view', tier: 'base' },
    ]);
});

test('permission replacement preserves grants outside the client writable keyset', async () => {
    const transaction = { LOCK: { UPDATE: 'UPDATE' } };
    const recreatedPermissions = [];
    const group = {
        id: '12',
        key: 'support',
        name: 'Support',
        description: null,
        kind: GROUP_KINDS.SUPPORT,
        isSystem: true,
        isActive: true,
        version: 3,
        permissions: [
            { permissionKey: 'email:view', tier: 'base' },
            { permissionKey: 'notification:manage', tier: 'base' },
        ],
        memberships: [],
        async update(values) {
            Object.assign(this, values);
            return this;
        },
        get() {
            return this;
        },
    };

    models.sequelize.transaction = async callback => callback(transaction);
    models.sequelize.query = async () => [{ transactionId: 'preserve-hidden' }];
    models.PersonnelAuthorizationControl.findByPk = async () => ({
        revision: '7',
        async update(values) {
            this.revision = values.revision;
            return this;
        },
    });
    models.AuditLog.create = async values => ({ ...values, id: 55 });
    models.PersonnelAuthorizationMutation.create = async values => ({ ...values, id: '66' });
    models.PersonnelGroup.findByPk = async () => group;
    models.PersonnelGroupPermission.destroy = async () => 2;
    models.PersonnelGroupPermission.bulkCreate = async rows => {
        recreatedPermissions.push(...rows);
        return rows;
    };

    const updated = await service.replaceGroupPermissions({
        actorUserId: 1,
        groupId: 12,
        version: 3,
        base: ['email:view', 'analytics:view'],
        leaderExtra: [],
        clientPermissionKeySet: new Set(['email:view', 'analytics:view']),
    });

    assert.equal(updated.version, 4);
    assert.deepEqual(
        recreatedPermissions.map(row => [row.permissionKey, row.tier]).sort(),
        [
            ['analytics:view', 'base'],
            ['email:view', 'base'],
            ['notification:manage', 'base'],
        ]
    );
});

test('permission replacement rejects payload keys outside the activated client keyset', async () => {
    assert.throws(
        () => normalizeGrantPayload(GROUP_KINDS.SUPPORT, ['notification:manage'], [], {
            writablePermissionKeySet: new Set(['email:view']),
        }),
        /未激活权限/
    );
});

test('membership move returns resulting membership and backend effective summary', async () => {
    const transaction = { LOCK: { UPDATE: 'UPDATE' } };
    const auditRows = [];
    const group = {
        id: '20',
        key: 'customer_service_default',
        name: '客服默认组',
        description: null,
        kind: GROUP_KINDS.CUSTOMER_SERVICE,
        isSystem: true,
        isActive: true,
        version: 1,
        permissions: [],
        memberships: [],
        get() {
            return this;
        },
    };
    const user = {
        id: 8,
        username: 'agent',
        displayName: 'Agent',
        role: 'agent',
        department: 'support',
        employeeId: 'E008',
        isActive: true,
        async update(values) {
            Object.assign(this, values);
            return this;
        },
        get() {
            return this;
        },
    };

    models.sequelize.transaction = async callback => callback(transaction);
    models.sequelize.query = async () => [{ transactionId: '102' }];
    models.PersonnelAuthorizationControl.findByPk = async () => ({
        revision: '8',
        async update(values) {
            this.revision = values.revision;
            return this;
        },
    });
    models.AuditLog.create = async values => {
        auditRows.push(values);
        return { id: 56 };
    };
    models.PersonnelAuthorizationMutation.create = async values => ({ ...values, id: '67' });
    models.PersonnelGroup.findByPk = async () => group;
    models.User.findByPk = async () => user;
    models.PersonnelGroupMembership.findByPk = async () => ({ groupId: '2', position: null });
    models.PersonnelGroupMembership.upsert = async values => values;
    models.PersonnelAdditionalGroupAccess.findAll = async () => [];

    const result = await service.moveUserMembership({
        actorUserId: 1,
        requestId: 'req-2',
        userId: 8,
        groupId: 20,
        position: 'leader',
        effectivePermissionsLoader: async id => ({
            state: 'ready',
            userId: Number(id),
            effectivePermissionKeys: ['email:view', 'quality-review:view'],
        }),
    });

    assert.equal(result.membership.position, 'leader');
    assert.equal(result.membership.group.id, '20');
    assert.deepEqual(result.effectiveAuthorization, {
        state: 'ready',
        userId: 8,
        effectivePermissionKeys: ['email:view', 'quality-review:view'],
    });
    assert.deepEqual(auditRows[0].details.target, { type: 'user', userId: 8 });
    assert.deepEqual(auditRows[0].details.before, {
        groupId: '2',
        position: null,
        allowEmailAssignment: false,
        department: 'support',
    });
    assert.deepEqual(auditRows[0].details.after, {
        groupId: '20',
        position: 'leader',
        allowEmailAssignment: false,
        department: 'agent',
    });
});

test('additional support access grant, revoke, and repeat grant are audited and immediately effective', async () => {
    const harness = setupAdditionalSupportAccessHarness();

    const granted = await service.setAdditionalSupportAccess({
        actorUserId: 1,
        requestId: 'grant-support',
        userId: 8,
        enabled: true,
        expectedAuthorizationVersion: '10',
    });

    assert.equal(granted.changed, true);
    assert.equal(harness.getAccess().isActive, true);
    assert.equal(harness.getAccess().grantedBy, 1);
    assert.equal(granted.effectiveAuthorization.group.kind, GROUP_KINDS.CUSTOMER_SERVICE);
    assert.equal(granted.effectiveAuthorization.position, 'member');
    assert.equal(granted.effectiveAuthorization.effectivePermissionKeys.includes('mail-account:manage'), true);
    assert.equal(harness.controlUpdates[0].revision, '11');
    assert.equal(harness.auditRows[0].action, 'personnel.additional_support_access.grant');

    const repeated = await service.setAdditionalSupportAccess({
        actorUserId: 1,
        requestId: 'grant-support-repeat',
        userId: 8,
        enabled: true,
        expectedAuthorizationVersion: '11',
    });
    assert.equal(repeated.changed, false);
    assert.equal(harness.auditRows.length, 1);
    assert.equal(harness.controlUpdates.length, 1);

    const revoked = await service.setAdditionalSupportAccess({
        actorUserId: 1,
        requestId: 'revoke-support',
        userId: 8,
        enabled: false,
        expectedAuthorizationVersion: '11',
    });
    assert.equal(revoked.changed, true);
    assert.equal(harness.getAccess().isActive, false);
    assert.equal(harness.getAccess().revokedBy, 1);
    assert.deepEqual(revoked.effectiveAuthorization.additionalGroups, []);
    assert.equal(harness.controlUpdates[1].revision, '12');
    assert.equal(harness.auditRows[1].action, 'personnel.additional_support_access.revoke');
});

test('additional support access rejects stale revisions and ineligible primary users before audit', async () => {
    const harness = setupAdditionalSupportAccessHarness({ revision: '10' });

    await assert.rejects(
        () => service.setAdditionalSupportAccess({
            actorUserId: 1,
            userId: 8,
            enabled: true,
            expectedAuthorizationVersion: '9',
        }),
        error => error.code === 'AUTHORIZATION_VERSION_CONFLICT'
    );
    assert.equal(harness.auditRows.length, 0);

    harness.user.role = 'agent';
    harness.membership.group = makeGroup({
        id: '30',
        key: 'support',
        kind: GROUP_KINDS.SUPPORT,
        isSystem: true,
    });
    models.PersonnelGroup.findByPk = async () => harness.membership.group;
    await assert.rejects(
        () => service.setAdditionalSupportAccess({
            actorUserId: 1,
            userId: 8,
            enabled: true,
            expectedAuthorizationVersion: '10',
        }),
        error => error.code === 'ADDITIONAL_ACCESS_TARGET_INVALID'
    );
    assert.equal(harness.auditRows.length, 0);
});

test('moving a customer-service user to support revokes additional support access in the same mutation', async () => {
    const harness = setupMutationHarness({ revision: '30' });
    const targetGroup = makeGroup({ id: '20', key: 'support', kind: GROUP_KINDS.SUPPORT, isSystem: true });
    const user = {
        id: 8,
        username: 'customer-service-agent',
        displayName: '客服人员',
        role: 'agent',
        department: 'agent',
        isActive: true,
        async update(values) { Object.assign(this, values); return this; },
        get() { return this; },
    };
    const access = {
        id: '501',
        userId: 8,
        groupId: '20',
        accessType: 'support_base',
        isActive: true,
        group: targetGroup,
        async update(values) { Object.assign(this, values); return this; },
        get() { return this; },
    };
    const upserts = [];
    models.PersonnelGroup.findByPk = async () => targetGroup;
    models.User.findByPk = async () => user;
    models.PersonnelGroupMembership.findByPk = async () => ({ groupId: '10', position: 'member' });
    models.PersonnelGroupMembership.upsert = async values => { upserts.push(values); return values; };
    models.PersonnelAdditionalGroupAccess.findAll = async () => [access];

    await service.moveUserMembership({
        actorUserId: 1,
        requestId: 'move-to-support',
        userId: 8,
        groupId: '20',
        position: null,
        effectivePermissionsLoader: async () => ({ state: 'ready', effectivePermissionKeys: [] }),
    });

    assert.equal(upserts.length, 1);
    assert.equal(access.isActive, false);
    assert.equal(access.revokedBy, 1);
    assert.deepEqual(harness.auditRows[0].details.additionalSupportAccess.after, []);
});

test('manual non-root creation requires explicit group and creates membership', async () => {
    const { auditRows } = setupMutationHarness({ revision: '22' });
    const group = makeGroup({ id: '60', kind: GROUP_KINDS.SUPPORT, key: 'support' });
    const writes = [];

    models.User.findOne = async () => null;
    models.PersonnelGroup.findByPk = async id => (String(id) === '60' ? group : null);
    models.User.create = async values => {
        writes.push(['user', values]);
        return {
            id: 88,
            ...values,
            get() { return this; },
        };
    };
    models.PersonnelGroupMembership.create = async values => {
        writes.push(['membership', values]);
        return values;
    };

    const user = await service.createManualUserAccount({
        actorUserId: 1,
        username: 'manual-agent',
        passwordHash: 'hashed',
        displayName: 'Manual Agent',
        role: 'agent',
        groupId: '60',
    });

    assert.equal(user.id, 88);
    assert.equal(writes[0][1].department, 'support');
    assert.equal(writes[1][1].position, null);
    assert.equal(auditRows[0].action, 'personnel.account.create');

    const harness = setupMutationHarness({ revision: '23' });
    models.User.findOne = async () => null;
    models.PersonnelGroup.findByPk = async () => null;
    await assert.rejects(
        () => service.createManualUserAccount({
            actorUserId: 1,
            username: 'manual-no-group',
            passwordHash: 'hashed',
            displayName: 'No Group',
            role: 'agent',
        }),
        error => error.code === 'GROUP_NOT_FOUND'
    );
    assert.equal(harness.auditRows.length, 0);
});

test('manual user lifecycle rejects legacy admin role writes', async () => {
    setupMutationHarness({ revision: '24' });

    await assert.rejects(
        () => service.createManualUserAccount({
            actorUserId: 1,
            username: 'legacy-admin-create',
            passwordHash: 'hashed',
            displayName: 'Legacy Admin Create',
            role: 'admin',
            groupId: '60',
        }),
        error => error.code === 'INVALID_ROLE'
    );

    await assert.rejects(
        () => service.updateUserAccountLifecycle({
            actorUserId: 1,
            userId: 90,
            role: 'admin',
        }),
        error => error.code === 'INVALID_ROLE'
    );
});

test('root promotion removes membership and demotion requires explicit target group', async () => {
    setupMutationHarness({ revision: '24' });
    const promoted = {
        id: 90,
        username: 'promote',
        displayName: 'Promote',
        role: 'agent',
        department: 'agent',
        isActive: true,
        async update(values) { Object.assign(this, values); return this; },
        get() { return this; },
    };
    const destroyed = [];
    models.User.findByPk = async () => promoted;
    models.EmployeeIdentity.count = async () => 1;
    models.PersonnelGroupMembership.findByPk = async () => ({ groupId: '50', position: 'member' });
    models.PersonnelGroupMembership.destroy = async options => {
        destroyed.push(options);
        return 1;
    };

    process.env.PERSONNEL_ROLE_OWNER_USER_IDS = '1';
    const root = await service.updateUserAccountLifecycle({
        actorUserId: 1,
        userId: 90,
        role: 'superadmin',
    });

    assert.equal(root.role, 'superadmin');
    assert.equal(root.department, null);
    assert.equal(destroyed.length, 1);

    const harness = setupMutationHarness({ revision: '25' });
    const demoted = {
        id: 91,
        username: 'demote',
        displayName: 'Demote',
        role: 'superadmin',
        department: null,
        isActive: true,
        async update(values) { Object.assign(this, values); return this; },
        get() { return this; },
    };
    const group = makeGroup({ id: '61', kind: GROUP_KINDS.CUSTOMER_SERVICE, key: 'customer_service_next' });
    const upserts = [];
    models.sequelize.query = async sql => {
        const text = String(sql);
        if (text.includes('COUNT(*)::int AS count')) return [{ count: 1 }];
        return [{ transactionId: 'tx-demote' }];
    };
    models.User.findByPk = async () => demoted;
    models.PersonnelGroup.findByPk = async () => group;
    models.PersonnelGroupMembership.findByPk = async () => null;
    models.PersonnelGroupMembership.upsert = async values => {
        upserts.push(values);
        return values;
    };

    const agent = await service.updateUserAccountLifecycle({
        actorUserId: 1,
        userId: 91,
        role: 'agent',
        groupId: '61',
        position: 'leader',
    });

    assert.equal(agent.role, 'agent');
    assert.equal(agent.department, 'agent');
    assert.equal(upserts[0].position, 'leader');
    assert.equal(harness.auditRows[0].details.after.membership.groupId, '61');

    const rejectedHarness = setupMutationHarness({ revision: '26' });
    models.User.findByPk = async () => ({
        id: 92,
        username: 'demote-no-group',
        displayName: 'Demote No Group',
        role: 'superadmin',
        department: null,
        isActive: true,
    });
    models.PersonnelGroup.findByPk = async () => null;
    await assert.rejects(
        () => service.updateUserAccountLifecycle({
            actorUserId: 1,
            userId: 92,
            role: 'agent',
        }),
        error => error.code === 'GROUP_NOT_FOUND'
    );
    assert.equal(rejectedHarness.auditRows.length, 0);
});

test('group create writes target and after-state audit evidence', async () => {
    const { auditRows, controlUpdates } = setupMutationHarness({ revision: '12' });
    models.PersonnelGroup.findOne = async () => null;
    models.PersonnelGroup.create = async values => makeGroup({ id: '31', ...values });

    const group = await service.createCustomerServiceGroup({
        actorUserId: 1,
        requestId: 'req-create',
        name: '客服新组',
        description: 'new group',
    });

    assert.equal(group.id, '31');
    assert.equal(controlUpdates.length, 1);
    assert.equal(controlUpdates[0].revision, '13');
    assert.equal(auditRows[0].details.requestId, 'req-create');
    assert.equal(auditRows[0].details.before, null);
    assert.equal(auditRows[0].details.after.name, '客服新组');
    assert.equal(auditRows[0].details.after.kind, GROUP_KINDS.CUSTOMER_SERVICE);
    assert.equal(auditRows[0].details.target.type, 'personnel_group');
    assert.match(auditRows[0].details.target.key, /^cs_/);
});

test('group update writes before and after audit evidence', async () => {
    const { auditRows, controlUpdates } = setupMutationHarness({ revision: '13' });
    const group = makeGroup({ id: '32', name: '旧名称', description: 'old', version: 4 });
    models.PersonnelGroup.findByPk = async () => group;

    const updated = await service.updateGroup({
        actorUserId: 1,
        requestId: 'req-update',
        groupId: 32,
        version: 4,
        name: '新名称',
        description: '',
    });

    assert.equal(updated.name, '新名称');
    assert.equal(updated.version, 5);
    assert.equal(controlUpdates[0].revision, '14');
    assert.deepEqual(auditRows[0].details.fields, ['name', 'description']);
    assert.equal(auditRows[0].details.before.name, '旧名称');
    assert.equal(auditRows[0].details.before.version, 4);
    assert.equal(auditRows[0].details.after.name, '新名称');
    assert.equal(auditRows[0].details.after.description, null);
    assert.equal(auditRows[0].details.after.version, 5);
});

test('group delete writes before and null after audit evidence', async () => {
    const { auditRows, controlUpdates } = setupMutationHarness({ revision: '14' });
    const group = makeGroup({ id: '33', name: '待删除', version: 2 });
    models.PersonnelGroup.findByPk = async () => group;
    models.PersonnelGroupMembership.count = async () => 0;
    models.PersonnelGroupPermission.destroy = async () => 0;

    const result = await service.deleteGroup({
        actorUserId: 1,
        requestId: 'req-delete',
        groupId: 33,
        version: 2,
    });

    assert.deepEqual(result, { success: true });
    assert.equal(group.destroyed, true);
    assert.equal(controlUpdates[0].revision, '15');
    assert.equal(auditRows[0].details.before.name, '待删除');
    assert.equal(auditRows[0].details.after, null);
});

test('default group switch writes before/after evidence and one control revision update', async () => {
    const { auditRows, controlUpdates } = setupMutationHarness({
        revision: '15',
        defaultCustomerServiceGroupId: '1',
    });
    const group = makeGroup({ id: '34', key: 'customer_service_next', version: 6 });
    models.PersonnelGroup.findByPk = async () => group;

    const result = await service.setDefaultCustomerServiceGroup({
        actorUserId: 1,
        requestId: 'req-default',
        groupId: 34,
        version: 6,
    });

    assert.equal(result.defaultCustomerServiceGroupId, '34');
    assert.equal(controlUpdates.length, 1);
    assert.equal(controlUpdates[0].defaultCustomerServiceGroupId, '34');
    assert.equal(controlUpdates[0].revision, '16');
    assert.deepEqual(auditRows[0].details.before, { defaultCustomerServiceGroupId: '1' });
    assert.deepEqual(auditRows[0].details.after, { defaultCustomerServiceGroupId: '34' });
});

test('group policy mutations reject version conflicts, default-group disable, and groups with members before audit', async () => {
    let group = makeGroup({ id: '35', version: 5 });
    let harness = setupMutationHarness({ defaultCustomerServiceGroupId: '99' });
    models.PersonnelGroup.findByPk = async () => group;

    await assert.rejects(
        () => service.updateGroup({ actorUserId: 1, groupId: 35, version: 4, name: 'stale' }),
        error => error.code === 'GROUP_VERSION_CONFLICT'
    );
    assert.equal(harness.auditRows.length, 0);

    group = makeGroup({ id: '35', version: 5 });
    harness = setupMutationHarness({ defaultCustomerServiceGroupId: '35' });
    models.PersonnelGroup.findByPk = async () => group;
    await assert.rejects(
        () => service.updateGroup({ actorUserId: 1, groupId: 35, version: 5, isActive: false }),
        error => error.code === 'GROUP_IS_DEFAULT'
    );
    assert.equal(harness.auditRows.length, 0);

    group = makeGroup({ id: '35', version: 5 });
    harness = setupMutationHarness({ defaultCustomerServiceGroupId: '99' });
    models.PersonnelGroup.findByPk = async () => group;
    models.PersonnelGroupMembership.count = async () => 1;
    await assert.rejects(
        () => service.deleteGroup({ actorUserId: 1, groupId: 35, version: 5 }),
        error => error.code === 'GROUP_HAS_ACTIVE_MEMBERS'
    );
    assert.equal(harness.auditRows.length, 0);
});

test('membership move rejects root and disabled users before audit', async () => {
    const group = makeGroup({ id: '36', version: 1 });
    models.PersonnelGroup.findByPk = async () => group;

    let harness = setupMutationHarness();
    models.User.findByPk = async () => ({
        id: 8,
        role: 'superadmin',
        isActive: true,
    });
    await assert.rejects(
        () => service.moveUserMembership({
            actorUserId: 1,
            userId: 8,
            groupId: 36,
            position: 'member',
            effectivePermissionsLoader: async () => ({}),
        }),
        error => error.code === 'ROOT_MEMBERSHIP_NOT_ALLOWED'
    );
    assert.equal(harness.auditRows.length, 0);

    harness = setupMutationHarness();
    models.User.findByPk = async () => ({
        id: 9,
        role: 'agent',
        isActive: false,
    });
    await assert.rejects(
        () => service.moveUserMembership({
            actorUserId: 1,
            userId: 9,
            groupId: 36,
            position: 'member',
            effectivePermissionsLoader: async () => ({}),
        }),
        error => error.code === 'USER_INACTIVE'
    );
    assert.equal(harness.auditRows.length, 0);
});

test('ordinary agent account update rejects membership fields without membership or audit writes', async () => {
    const harness = setupMutationHarness();
    const membershipWrites = [];
    const user = {
        id: 8,
        username: 'agent',
        displayName: 'Agent',
        role: 'agent',
        department: 'support',
        employeeId: 'E008',
        isActive: true,
        async update(values) {
            Object.assign(this, values);
            return this;
        },
    };
    models.User.findByPk = async () => user;
    models.PersonnelGroupMembership.findByPk = async () => ({
        userId: 8,
        groupId: '10',
        position: 'member',
    });
    models.PersonnelGroupMembership.create = async values => {
        membershipWrites.push(['create', values]);
        return values;
    };
    models.PersonnelGroupMembership.upsert = async values => {
        membershipWrites.push(['upsert', values]);
        return values;
    };
    models.PersonnelGroupMembership.destroy = async values => {
        membershipWrites.push(['destroy', values]);
        return 1;
    };

    await assert.rejects(
        () => service.updateUserAccountLifecycle({
            actorUserId: 1,
            requestId: 'req-agent-membership-boundary',
            userId: 8,
            displayName: 'Renamed Agent',
            groupId: 12,
            position: 'leader',
        }),
        error => error.code === 'USE_MEMBERSHIP_ENDPOINT',
    );

    assert.deepEqual(membershipWrites, []);
    assert.deepEqual(harness.auditRows, []);
});

test('concurrent policy edits serialize through revision and reject stale version', async () => {
    const { auditRows, controlUpdates } = setupSerializedMutationHarness({ revision: 1 });
    const group = makeGroup({ id: '40', version: 1, name: '原名称' });
    models.PersonnelGroup.findByPk = async () => group;

    const results = await Promise.allSettled([
        service.updateGroup({ actorUserId: 1, requestId: 'req-a', groupId: 40, version: 1, name: '名称 A' }),
        service.updateGroup({ actorUserId: 1, requestId: 'req-b', groupId: 40, version: 1, name: '名称 B' }),
    ]);

    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(results.filter(result => result.status === 'rejected').length, 1);
    const rejected = results.find(result => result.status === 'rejected');
    assert.equal(rejected.reason.code, 'GROUP_VERSION_CONFLICT');
    assert.equal(group.version, 2);
    assert.equal(controlUpdates.length, 1);
    assert.equal(controlUpdates[0].revision, '2');
    assert.equal(auditRows.length, 1);
    assert.equal(auditRows[0].details.authorizationRevision, '2');
});

test('concurrent membership moves serialize authorization revisions', async () => {
    const { auditRows, controlUpdates } = setupSerializedMutationHarness({ revision: 10 });
    const group = makeGroup({ id: '41', key: 'customer_service_target', version: 1 });
    const users = new Map([
        [8, {
            id: 8,
            role: 'agent',
            department: 'support',
            isActive: true,
            async update(values) {
                Object.assign(this, values);
                return this;
            },
            get() {
                return this;
            },
        }],
        [9, {
            id: 9,
            role: 'agent',
            department: 'operations',
            isActive: true,
            async update(values) {
                Object.assign(this, values);
                return this;
            },
            get() {
                return this;
            },
        }],
    ]);
    const upserts = [];
    models.PersonnelGroup.findByPk = async () => group;
    models.User.findByPk = async id => users.get(Number(id));
    models.PersonnelGroupMembership.findByPk = async userId => ({ groupId: String(Number(userId) + 1), position: null });
    models.PersonnelGroupMembership.upsert = async values => {
        upserts.push(values);
        return values;
    };
    models.PersonnelAdditionalGroupAccess.findAll = async () => [];

    const results = await Promise.all([
        service.moveUserMembership({
            actorUserId: 1,
            requestId: 'move-a',
            userId: 8,
            groupId: 41,
            position: 'member',
            effectivePermissionsLoader: async id => ({ state: 'ready', userId: Number(id), effectivePermissionKeys: ['email:view'] }),
        }),
        service.moveUserMembership({
            actorUserId: 1,
            requestId: 'move-b',
            userId: 9,
            groupId: 41,
            position: 'leader',
            effectivePermissionsLoader: async id => ({ state: 'ready', userId: Number(id), effectivePermissionKeys: ['email:view', 'quality-review:view'] }),
        }),
    ]);

    assert.equal(results.length, 2);
    assert.equal(upserts.length, 2);
    assert.deepEqual(controlUpdates.map(update => update.revision), ['11', '12']);
    assert.deepEqual(auditRows.map(row => row.details.authorizationRevision), ['11', '12']);
    assert.deepEqual(auditRows.map(row => row.details.requestId), ['move-a', 'move-b']);
    assert.equal(new Set(auditRows.map(row => row.details.target.userId)).size, 2);
});

test('only configured owner ids may change admin roles when restriction is configured', async () => {
    const original = process.env.PERSONNEL_ROLE_OWNER_USER_IDS;
    try {
        const makeAgent = () => ({
            id: 90, username: 'a', displayName: 'A', role: 'agent', department: 'agent', isActive: true,
            async update(values) { Object.assign(this, values); return this; },
            get() { return this; },
        });
        const promote = actorUserId => service.updateUserAccountLifecycle({ actorUserId, userId: 90, role: 'superadmin' });

        // When PERSONNEL_ROLE_OWNER_USER_IDS is unset or empty, any superadmin may manage admin roles.
        for (const value of [undefined, '']) {
            if (value === undefined) delete process.env.PERSONNEL_ROLE_OWNER_USER_IDS;
            else process.env.PERSONNEL_ROLE_OWNER_USER_IDS = value;
            assert.equal(service.canChangeAdminRole(11), true);
        }

        // When PERSONNEL_ROLE_OWNER_USER_IDS is configured, non-owners are rejected.
        process.env.PERSONNEL_ROLE_OWNER_USER_IDS = '2, 3';
        setupMutationHarness();
        models.User.findByPk = async () => makeAgent();
        await assert.rejects(promote(11), error => error.status === 403 && error.code === 'PERSONNEL_ROLE_OWNER_REQUIRED');

        assert.equal(service.canChangeAdminRole(2), true);
        assert.equal(service.canChangeAdminRole(3), true);
        assert.equal(service.canChangeAdminRole(11), false);

        setupMutationHarness();
        models.User.findByPk = async () => makeAgent();
        models.PersonnelGroupMembership.findByPk = async () => ({ groupId: '50', position: 'member' });
        models.PersonnelGroupMembership.destroy = async () => 1;
        const result = await promote(2);
        assert.equal(result.role, 'superadmin');

        // Non-role edits stay open to any caller.
        setupMutationHarness();
        models.User.findByPk = async () => makeAgent();
        await service.updateUserAccountLifecycle({ actorUserId: 11, userId: 90, displayName: 'New' });
    } finally {
        if (original === undefined) delete process.env.PERSONNEL_ROLE_OWNER_USER_IDS;
        else process.env.PERSONNEL_ROLE_OWNER_USER_IDS = original;
    }
});

test('setPermissionOverride validates input, audits and persists', async () => {
    const { auditRows } = setupMutationHarness({ revision: '40' });
    const agent = { id: 90, role: 'agent', isActive: true };
    models.User.findByPk = async () => agent;
    const originals = {
        findOne: models.PersonnelPermissionOverride.findOne,
        create: models.PersonnelPermissionOverride.create,
    };
    const created = [];
    models.PersonnelPermissionOverride.findOne = async () => null;
    models.PersonnelPermissionOverride.create = async values => { created.push(values); return values; };
    try {
        const call = (extra = {}) => service.setPermissionOverride({
            actorUserId: 2, userId: 90, permissionKey: 'knowledge:chat:use', effect: 'deny', ...extra,
        });
        await assert.rejects(call({ permissionKey: 'personnel:view' }), error => error.status === 400 && error.code === 'PERMISSION_NOT_OVERRIDABLE');
        await assert.rejects(call({ effect: 'maybe' }), error => error.status === 400);
        models.User.findByPk = async () => ({ id: 1, role: 'superadmin', isActive: true });
        await assert.rejects(call(), error => error.status === 400 && error.code === 'OVERRIDE_TARGET_INVALID');
        models.User.findByPk = async () => agent;

        const result = await call();
        assert.deepEqual(result, { userId: 90, permissionKey: 'knowledge:chat:use', effect: 'deny' });
        assert.equal(created.length, 1);
        assert.equal(auditRows.length, 1);
        assert.equal(auditRows[0].action, 'personnel.permission.override');
        assert.deepEqual(auditRows[0].details.after, { permissionKey: 'knowledge:chat:use', effect: 'deny' });
        assert.deepEqual(auditRows[0].details.before, { permissionKey: 'knowledge:chat:use', effect: 'inherit' });
    } finally {
        models.PersonnelPermissionOverride.findOne = originals.findOne;
        models.PersonnelPermissionOverride.create = originals.create;
    }
});

test('setUserEmailAssignment enforces support membership, email permissions, optimistic revision, and idempotency', async () => {
    const harness = setupSerializedMutationHarness({ revision: 50 });
    const supportGroup = makeGroup({
        id: '30',
        key: 'support',
        name: '支持组',
        kind: GROUP_KINDS.SUPPORT,
        isSystem: true,
        isActive: true,
        permissions: [
            { permissionKey: 'email:view', tier: 'base' },
            { permissionKey: 'email:write', tier: 'base' },
        ],
    });
    const supportUser = {
        id: 27,
        username: 'sup27',
        displayName: '支持专员',
        role: 'agent',
        department: 'support',
        isActive: true,
    };
    const membership = {
        userId: 27,
        groupId: '30',
        position: null,
        allowEmailAssignment: false,
        group: supportGroup,
        async update(values) {
            Object.assign(this, values);
            return this;
        },
    };

    models.User.findByPk = async () => supportUser;
    models.PersonnelGroupMembership.findByPk = async () => membership;
    models.PersonnelGroupMembership.findOne = async () => membership;
    models.PersonnelGroup.findByPk = async () => supportGroup;
    models.PersonnelAdditionalGroupAccess.findAll = async () => [];
    const originalOverrideFindAll = models.PersonnelPermissionOverride.findAll;
    models.PersonnelPermissionOverride.findAll = async () => [];

    try {
        // Stale revision rejected before audit
        await assert.rejects(
            () => service.setUserEmailAssignment({
                actorUserId: 1,
                userId: 27,
                enabled: true,
                expectedAuthorizationVersion: '49',
            }),
            error => error.status === 409 && error.code === 'AUTHORIZATION_VERSION_CONFLICT'
        );
        assert.equal(harness.auditRows.length, 0);

        // Enable succeeds and bumps revision + writes audit
        const enabled = await service.setUserEmailAssignment({
            actorUserId: 1,
            requestId: 'enable-sup',
            userId: 27,
            enabled: true,
            expectedAuthorizationVersion: '50',
        });
        assert.deepEqual(enabled, {
            success: true,
            changed: true,
            userId: 27,
            allowEmailAssignment: true,
            authorizationVersion: '51',
        });
        assert.equal(membership.allowEmailAssignment, true);
        assert.equal(harness.auditRows.length, 1);
        assert.equal(harness.auditRows[0].action, 'personnel.email_assignment.enable');

        // Idempotent repeat does not bump version or add audit
        const repeated = await service.setUserEmailAssignment({
            actorUserId: 1,
            userId: 27,
            enabled: true,
            expectedAuthorizationVersion: '51',
        });
        assert.equal(repeated.changed, false);
        assert.equal(repeated.authorizationVersion, '51');
        assert.equal(harness.auditRows.length, 1);

        // Disable always allowed even if support group later loses email:write
        supportGroup.permissions = [{ permissionKey: 'email:view', tier: 'base' }];
        const disabled = await service.setUserEmailAssignment({
            actorUserId: 1,
            userId: 27,
            enabled: false,
            expectedAuthorizationVersion: '51',
        });
        assert.equal(disabled.changed, true);
        assert.equal(disabled.allowEmailAssignment, false);
        assert.equal(disabled.authorizationVersion, '52');
        assert.equal(harness.auditRows[1].action, 'personnel.email_assignment.disable');

        // Re-enabling without email:write is rejected with 400 EMAIL_ASSIGNMENT_PERMISSION_MISSING
        await assert.rejects(
            () => service.setUserEmailAssignment({
                actorUserId: 1,
                userId: 27,
                enabled: true,
                expectedAuthorizationVersion: '52',
            }),
            error => error.status === 400 && error.code === 'EMAIL_ASSIGNMENT_PERMISSION_MISSING'
        );
    } finally {
        models.PersonnelPermissionOverride.findAll = originalOverrideFindAll;
    }
});

test('moveUserMembership preserves allowEmailAssignment on same support group re-save and clears it on group change', async () => {
    const harness = setupMutationHarness({ revision: '60' });
    const supportGroup = makeGroup({ id: '30', key: 'support', kind: GROUP_KINDS.SUPPORT, isSystem: true });
    const opsGroup = makeGroup({ id: '40', key: 'operations', kind: GROUP_KINDS.OPERATIONS, isSystem: true });
    const user = {
        id: 27,
        username: 'sup27',
        displayName: '支持专员',
        role: 'agent',
        department: 'support',
        isActive: true,
        async update(values) { Object.assign(this, values); return this; },
        get() { return this; },
    };
    const upserts = [];
    models.User.findByPk = async () => user;
    models.PersonnelGroupMembership.findByPk = async () => ({ groupId: '30', position: null, allowEmailAssignment: true });
    models.PersonnelGroupMembership.upsert = async values => { upserts.push(values); return values; };
    models.PersonnelAdditionalGroupAccess.findAll = async () => [];

    // Re-save same support group keeps allowEmailAssignment = true
    models.PersonnelGroup.findByPk = async () => supportGroup;
    await service.moveUserMembership({
        actorUserId: 1,
        userId: 27,
        groupId: '30',
        position: null,
        effectivePermissionsLoader: async () => ({ state: 'ready', effectivePermissionKeys: [] }),
    });
    assert.equal(upserts[0].allowEmailAssignment, true);

    // Moving to operations resets allowEmailAssignment = false
    models.PersonnelGroup.findByPk = async () => opsGroup;
    await service.moveUserMembership({
        actorUserId: 1,
        userId: 27,
        groupId: '40',
        position: null,
        effectivePermissionsLoader: async () => ({ state: 'ready', effectivePermissionKeys: [] }),
    });
    assert.equal(upserts[1].allowEmailAssignment, false);
    assert.equal(harness.auditRows[1].details.before.allowEmailAssignment, true);
    assert.equal(harness.auditRows[1].details.after.allowEmailAssignment, false);
});

test('authorization snapshot canReceiveAssignedEmails matches evaluateEmailAssignmentEligibility across all personnel states', async () => {
    const { getAuthorizationSnapshot } = require('../authorization/authorizationService');
    const { evaluateEmailAssignmentEligibility } = require('../services/emailAssignmentEligibility');
    const originalOverrideFindAll = models.PersonnelPermissionOverride.findAll;

    const csGroup = makeGroup({
        id: '10',
        key: 'cs_default',
        kind: GROUP_KINDS.CUSTOMER_SERVICE,
        isSystem: true,
        isDefaultCustomerService: true,
        permissions: [
            { permissionKey: 'email:view', tier: 'base' },
            { permissionKey: 'email:write', tier: 'base' },
        ],
    });
    const supportGroupWithMail = makeGroup({
        id: '30',
        key: 'support',
        kind: GROUP_KINDS.SUPPORT,
        isSystem: true,
        permissions: [
            { permissionKey: 'email:view', tier: 'base' },
            { permissionKey: 'email:write', tier: 'base' },
        ],
    });
    const supportGroupViewOnly = makeGroup({
        id: '31',
        key: 'support_ro',
        kind: GROUP_KINDS.SUPPORT,
        isSystem: true,
        permissions: [
            { permissionKey: 'email:view', tier: 'base' },
        ],
    });
    const opsGroup = makeGroup({
        id: '40',
        key: 'operations',
        kind: GROUP_KINDS.OPERATIONS,
        isSystem: true,
        permissions: [
            { permissionKey: 'analytics:view', tier: 'base' },
        ],
    });

    const cases = [
        {
            name: 'active CS member',
            user: { id: 1, username: 'cs1', displayName: 'CS1', role: 'agent', department: 'agent', isActive: true },
            membership: { userId: 1, groupId: '10', position: 'member', allowEmailAssignment: false, group: csGroup },
            expected: true,
        },
        {
            name: 'active support opted-in with email:view+write',
            user: { id: 2, username: 'sup2', displayName: 'Sup2', role: 'agent', department: 'support', isActive: true },
            membership: { userId: 2, groupId: '30', position: null, allowEmailAssignment: true, group: supportGroupWithMail },
            expected: true,
        },
        {
            name: 'active support opted-out',
            user: { id: 3, username: 'sup3', displayName: 'Sup3', role: 'agent', department: 'support', isActive: true },
            membership: { userId: 3, groupId: '30', position: null, allowEmailAssignment: false, group: supportGroupWithMail },
            expected: false,
        },
        {
            name: 'active support opted-in without email:write',
            user: { id: 4, username: 'sup4', displayName: 'Sup4', role: 'agent', department: 'support', isActive: true },
            membership: { userId: 4, groupId: '31', position: null, allowEmailAssignment: true, group: supportGroupViewOnly },
            expected: false,
        },
        {
            name: 'operations user',
            user: { id: 5, username: 'ops5', displayName: 'Ops5', role: 'agent', department: 'operations', isActive: true },
            membership: { userId: 5, groupId: '40', position: null, allowEmailAssignment: false, group: opsGroup },
            expected: false,
        },
        {
            name: 'superadmin',
            user: { id: 6, username: 'root6', displayName: 'Root6', role: 'superadmin', department: null, isActive: true },
            membership: null,
            expected: false,
        },
        {
            name: 'inactive CS user',
            user: { id: 7, username: 'dead7', displayName: 'Dead7', role: 'agent', department: 'agent', isActive: false },
            membership: { userId: 7, groupId: '10', position: 'member', allowEmailAssignment: false, group: csGroup },
            expected: false,
        },
    ];

    try {
        models.PersonnelAuthorizationControl.findByPk = async () => ({ revision: '99' });
        models.PersonnelAdditionalGroupAccess.findAll = async () => [];
        models.PersonnelPermissionOverride.findAll = async () => [];

        for (const testCase of cases) {
            models.User.findByPk = async () => testCase.user;
            models.PersonnelGroupMembership.findOne = async () => testCase.membership;

            const snapshot = await getAuthorizationSnapshot(testCase.user.id);
            const eligibility = evaluateEmailAssignmentEligibility({
                user: testCase.user,
                membership: testCase.membership,
                group: testCase.membership?.group || null,
            });

            assert.equal(snapshot.canReceiveAssignedEmails, testCase.expected, `${testCase.name}: snapshot mismatch`);
            assert.equal(eligibility.eligible, testCase.expected, `${testCase.name}: eligibility mismatch`);
            assert.equal(snapshot.canReceiveAssignedEmails, eligibility.eligible, `${testCase.name}: snapshot vs eligibility diverged`);
        }
    } finally {
        models.PersonnelPermissionOverride.findAll = originalOverrideFindAll;
    }
});
