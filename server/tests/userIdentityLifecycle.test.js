const test = require('node:test');
const assert = require('node:assert/strict');

const usersRouter = require('../routes/users');
const {
    User,
    EmployeeIdentity,
    Email,
    EmailTicket,
    EmailProcessingEvent,
    AuditLog,
    PersonnelAuthorizationControl,
    PersonnelAuthorizationMutation,
    PersonnelGroup,
    PersonnelGroupMembership,
    PersonnelAdditionalGroupAccess,
    sequelize,
} = require('../models');
const { GROUP_KINDS } = require('../authorization/permissionCatalog');

const originals = {
    transaction: sequelize.transaction,
    query: sequelize.query,
    userFindByPk: User.findByPk,
    userFindAll: User.findAll,
    userFindOne: User.findOne,
    userCreate: User.create,
    identityCount: EmployeeIdentity.count,
    identityFindOne: EmployeeIdentity.findOne,
    identityFindAll: EmployeeIdentity.findAll,
    identityCreate: EmployeeIdentity.create,
    auditCreate: AuditLog.create,
    controlFindByPk: PersonnelAuthorizationControl.findByPk,
    mutationCreate: PersonnelAuthorizationMutation.create,
    groupFindByPk: PersonnelGroup.findByPk,
    membershipFindByPk: PersonnelGroupMembership.findByPk,
    membershipCreate: PersonnelGroupMembership.create,
    membershipDestroy: PersonnelGroupMembership.destroy,
    membershipUpsert: PersonnelGroupMembership.upsert,
    additionalAccessFindAll: PersonnelAdditionalGroupAccess.findAll,
    emailFindAll: Email.findAll,
    emailUpdate: Email.update,
    ticketFindAll: EmailTicket.findAll,
    ticketUpdate: EmailTicket.update,
    eventBulkCreate: EmailProcessingEvent.bulkCreate,
};

test.afterEach(() => {
    sequelize.transaction = originals.transaction;
    sequelize.query = originals.query;
    User.findByPk = originals.userFindByPk;
    User.findAll = originals.userFindAll;
    User.findOne = originals.userFindOne;
    User.create = originals.userCreate;
    EmployeeIdentity.count = originals.identityCount;
    EmployeeIdentity.findOne = originals.identityFindOne;
    EmployeeIdentity.findAll = originals.identityFindAll;
    EmployeeIdentity.create = originals.identityCreate;
    AuditLog.create = originals.auditCreate;
    PersonnelAuthorizationControl.findByPk = originals.controlFindByPk;
    PersonnelAuthorizationMutation.create = originals.mutationCreate;
    PersonnelGroup.findByPk = originals.groupFindByPk;
    PersonnelGroupMembership.findByPk = originals.membershipFindByPk;
    PersonnelGroupMembership.create = originals.membershipCreate;
    PersonnelGroupMembership.destroy = originals.membershipDestroy;
    PersonnelGroupMembership.upsert = originals.membershipUpsert;
    PersonnelAdditionalGroupAccess.findAll = originals.additionalAccessFindAll;
    Email.findAll = originals.emailFindAll;
    Email.update = originals.emailUpdate;
    EmailTicket.findAll = originals.ticketFindAll;
    EmailTicket.update = originals.ticketUpdate;
    EmailProcessingEvent.bulkCreate = originals.eventBulkCreate;
});

function getRouteHandler(path, method) {
    const layer = usersRouter.stack.find(item => item.route?.path === path && item.route.methods[method]);
    assert.ok(layer, `${method.toUpperCase()} ${path} route should exist`);
    return layer.route.stack.at(-1).handle;
}

function createResponse() {
    return {
        statusCode: 200,
        payload: null,
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.payload = payload; return this; },
    };
}

function setupAuthorizationMutationHarness(transaction, calls = []) {
    sequelize.transaction = async callback => callback(transaction);
    sequelize.query = async sql => {
        const text = String(sql);
        calls.push(['query', text]);
        if (text.includes('COUNT(*)::int AS count')) return [{ count: 1 }];
        return [{ transactionId: 'tx-identity-test' }];
    };
    PersonnelAuthorizationControl.findByPk = async () => ({
        revision: '10',
        defaultCustomerServiceGroupId: '20',
        async update(values) {
            calls.push(['control', values]);
            Object.assign(this, values);
            return this;
        },
    });
    AuditLog.create = async values => {
        calls.push(['audit', values]);
        return { id: 90 };
    };
    PersonnelAuthorizationMutation.create = async values => {
        calls.push(['mutation', values]);
        return { id: 91, ...values };
    };
    PersonnelGroup.findByPk = async () => ({
        id: '20',
        key: 'customer_service_default',
        name: '客服默认组',
        kind: GROUP_KINDS.CUSTOMER_SERVICE,
        isActive: true,
        isSystem: true,
        version: 1,
        permissions: [],
        memberships: [],
        get() { return this; },
    });
    PersonnelGroupMembership.findByPk = async () => null;
    PersonnelGroupMembership.create = async values => {
        calls.push(['membershipCreate', values]);
        return values;
    };
    PersonnelGroupMembership.destroy = async options => {
        calls.push(['membershipDestroy', options]);
        return 1;
    };
    PersonnelGroupMembership.upsert = async values => {
        calls.push(['membershipUpsert', values]);
        return values;
    };
    PersonnelAdditionalGroupAccess.findAll = async () => [];
    EmployeeIdentity.count = async () => 1;
}

test('user deletion disables the identity and user atomically', async () => {
    const calls = [];
    const transaction = {
        LOCK: { UPDATE: 'UPDATE' },
        async commit() { calls.push('commit'); },
        async rollback() { calls.push('rollback'); },
    };
    const user = { id: 9, username: 'source', update: async values => calls.push(['user', values]) };
    const identity = { update: async values => calls.push(['identity', values]) };

    setupAuthorizationMutationHarness(transaction, calls);
    EmployeeIdentity.findAll = async () => {
        calls.push('lock_identity');
        return [identity];
    };
    User.findByPk = async () => {
        calls.push('lock_user');
        return user;
    };

    const result = createResponse();
    await getRouteHandler('/:id', 'delete')({ params: { id: '9' }, user: { id: 1 } }, result);

    assert.equal(result.statusCode, 200);
    assert.deepEqual(result.payload, { success: true, message: '用户已停用' });
    assert.equal(calls.indexOf('lock_identity') < calls.indexOf('lock_user'), true);
    assert.equal(calls.find(call => call[0] === 'identity')[1].state, 'disabled');
    assert.equal(calls.find(call => call[0] === 'user')[1].isActive, false);
    assert.equal(calls.find(call => call[0] === 'user')[1].employeeId, null);
    assert.equal(calls.some(call => call[0] === 'control'), true);
});

test('user deletion rejects a target user with a merged identity before changing state', async () => {
    const calls = [];
    const transaction = {
        LOCK: { UPDATE: 'UPDATE' },
        async commit() { calls.push('commit'); },
        async rollback() { calls.push('rollback'); },
    };
    const targetUser = { id: 10, username: 'target', role: 'agent', isActive: true, update: async values => calls.push(['user', values]) };
    const mergedIdentity = {
        employeeId: 'E009',
        state: 'merged',
        userId: null,
        mergedIntoUserId: 10,
        update: async values => calls.push(['merged_identity', values]),
    };

    setupAuthorizationMutationHarness(transaction, calls);
    EmployeeIdentity.findAll = async () => [mergedIdentity];
    User.findByPk = async () => targetUser;

    const result = createResponse();
    await getRouteHandler('/:id', 'delete')({ params: { id: '10' }, user: { id: 1 } }, result);

    assert.equal(result.statusCode, 409);
    assert.deepEqual(result.payload, {
        error: '该用户存在已合并的工号身份，当前不能停用',
        code: 'MERGED_IDENTITY_TARGET_CANNOT_DISABLE',
    });
    assert.equal(calls.some(call => call[0] === 'merged_identity'), false);
    assert.equal(calls.some(call => call[0] === 'user'), false);
});

test('user merge tombstones the source identity before moving the legacy employee field', async () => {
    const calls = [];
    const transaction = {
        LOCK: { UPDATE: 'UPDATE' },
        async commit() { calls.push('commit'); },
        async rollback() { calls.push('rollback'); },
    };
    const sourceUser = { id: 9, username: 'source', displayName: 'Source', update: async values => calls.push(['source', values]) };
    const targetUser = { id: 10, username: 'target', displayName: 'Target', role: 'agent', isActive: true, update: async values => calls.push(['target', values]) };
    const sourceIdentity = {
        employeeId: 'E009',
        state: 'active',
        userId: 9,
        update: async values => calls.push(['identity', values]),
    };

    const sourceMembership = {
        userId: 9,
        groupId: '30',
        position: null,
        allowEmailAssignment: true,
        update: async values => calls.push(['source_membership', values]),
    };

    setupAuthorizationMutationHarness(transaction, calls);
    EmployeeIdentity.findAll = async () => {
        calls.push('lock_identities');
        return [sourceIdentity];
    };
    User.findAll = async () => {
        calls.push('lock_users');
        return [sourceUser, targetUser];
    };
    User.findByPk = async id => (Number(id) === 10 ? targetUser : sourceUser);
    PersonnelGroupMembership.findByPk = async id => (Number(id) === 9 ? sourceMembership : null);
    Email.findAll = async () => [];
    Email.update = async () => [0];
    EmailTicket.findAll = async () => [];
    EmailTicket.update = async () => [0];

    const result = createResponse();
    await getRouteHandler('/merge', 'post')({
        body: { sourceUserId: 9, targetUserId: 10 },
        user: { id: 1 },
    }, result);

    assert.equal(result.statusCode, 200);
    assert.equal(calls.indexOf('lock_identities') < calls.indexOf('lock_users'), true);
    assert.equal(calls.findIndex(call => call[0] === 'identity') < calls.findIndex(call => call[0] === 'source'), true);
    assert.deepEqual(calls.find(call => call[0] === 'source_membership')[1], {
        allowEmailAssignment: false,
        updatedBy: 1,
    });
    assert.deepEqual(calls.find(call => call[0] === 'identity')[1], {
        state: 'merged', userId: null, mergedIntoUserId: 10,
    });
    assert.deepEqual(calls.find(call => call[0] === 'source')[1], { employeeId: null });
    assert.deepEqual(calls.find(call => call[0] === 'target')[1], { employeeId: 'E009' });
    assert.equal(calls.some(call => call[0] === 'source' && call[1].isActive === false), true);
    assert.equal(calls.some(call => call[0] === 'audit' && call[1].details.after.membershipRule === 'target_membership_preserved_source_membership_not_union'), true);
});

test('user merge rejects migrating pending assignments to an ineligible target with 409', async () => {
    const calls = [];
    const transaction = { LOCK: { UPDATE: 'UPDATE' } };
    const sourceUser = { id: 9, username: 'source', displayName: 'Source', role: 'agent', department: 'support', isActive: true };
    const targetUser = { id: 10, username: 'target', displayName: 'Target', role: 'agent', department: 'support', isActive: true };
    const sourceIdentity = { employeeId: 'E009', state: 'active', userId: 9 };

    setupAuthorizationMutationHarness(transaction, calls);
    EmployeeIdentity.findAll = async () => [sourceIdentity];
    User.findAll = async () => [sourceUser, targetUser];
    User.findByPk = async id => (Number(id) === 10 ? targetUser : sourceUser);
    PersonnelGroupMembership.findByPk = async id => ({
        userId: Number(id),
        groupId: '30',
        position: null,
        allowEmailAssignment: Number(id) === 9,
    });
    PersonnelGroup.findByPk = async () => ({
        id: '30',
        name: '支持组',
        kind: GROUP_KINDS.SUPPORT,
        isActive: true,
        permissions: [
            { permissionKey: 'email:view', tier: 'base' },
            { permissionKey: 'email:write', tier: 'base' },
        ],
    });
    Email.findAll = async () => [{ id: 501, status: 'assigned', isReplied: false }];
    EmailTicket.findAll = async () => [{ id: 601, emailId: 501, status: 'open', assignedAt: new Date() }];

    const result = createResponse();
    await getRouteHandler('/merge', 'post')({
        body: { sourceUserId: 9, targetUserId: 10 },
        user: { id: 1 },
    }, result);

    assert.equal(result.statusCode, 409);
    assert.equal(result.payload.code, 'MERGE_TARGET_HAS_INELIGIBLE_PENDING_ASSIGNMENTS');
});

test('user merge records email-level identity_merge event for assigned emails without linked tickets', async () => {
    const calls = [];
    const transaction = {
        LOCK: { UPDATE: 'UPDATE' },
        async commit() { calls.push('commit'); },
        async rollback() { calls.push('rollback'); },
    };
    const sourceUser = { id: 9, username: 'source', displayName: 'Source', role: 'agent', department: 'support', isActive: true, update: async values => calls.push(['source', values]) };
    const targetUser = { id: 10, username: 'target', displayName: 'Target', role: 'agent', department: 'agent', isActive: true, update: async values => calls.push(['target', values]) };
    const sourceIdentity = {
        employeeId: 'E099',
        state: 'active',
        userId: 9,
        update: async values => calls.push(['identity', values]),
    };
    const sourceMembership = {
        userId: 9,
        groupId: '30',
        position: null,
        allowEmailAssignment: true,
        update: async values => calls.push(['source_membership', values]),
    };
    const targetMembership = {
        userId: 10,
        groupId: '10',
        position: 'member',
        allowEmailAssignment: false,
    };

    setupAuthorizationMutationHarness(transaction, calls);
    EmployeeIdentity.findAll = async () => [sourceIdentity];
    User.findAll = async () => [sourceUser, targetUser];
    User.findByPk = async id => (Number(id) === 10 ? targetUser : sourceUser);
    PersonnelGroupMembership.findByPk = async id => (Number(id) === 9 ? sourceMembership : targetMembership);
    PersonnelGroup.findByPk = async id => (
        String(id) === '30'
            ? { id: '30', name: '支持组', kind: 'support', isActive: true, permissions: [{ permissionKey: 'email:view', tier: 'base' }, { permissionKey: 'email:write', tier: 'base' }] }
            : { id: '10', name: '客服组', kind: 'customer_service', isActive: true, permissions: [{ permissionKey: 'email:view', tier: 'base' }, { permissionKey: 'email:write', tier: 'base' }] }
    );
    // Email 501 has a ticket (601), while Email 502 has NO ticket!
    Email.findAll = async () => [
        { id: 501, status: 'assigned', isReplied: false },
        { id: 502, status: 'assigned', isReplied: false },
    ];
    Email.update = async () => [2];
    EmailTicket.findAll = async () => [
        { id: 601, emailId: 501, status: 'open', assignedAt: '2026-12-10T01:00:00Z' },
    ];
    EmailTicket.update = async () => [1];
    const recordedEvents = [];
    EmailProcessingEvent.bulkCreate = async rows => {
        recordedEvents.push(...rows);
        return rows;
    };

    const result = createResponse();
    await getRouteHandler('/merge', 'post')({
        body: { sourceUserId: 9, targetUserId: 10 },
        user: { id: 1 },
    }, result);

    assert.equal(result.statusCode, 200);
    assert.equal(recordedEvents.length, 2);
    const ticketEvent = recordedEvents.find(ev => ev.emailId === 501);
    const ticketlessEmailEvent = recordedEvents.find(ev => ev.emailId === 502);
    assert.equal(ticketEvent.ticketId, 601);
    assert.equal(ticketEvent.eventType, 'reassigned');
    assert.equal(ticketEvent.metadata.assignmentKind, 'identity_merge');
    assert.equal(ticketEvent.metadata.previousAssigneeGroupKind, 'support');
    assert.equal(ticketEvent.metadata.assigneeGroupKind, 'customer_service');

    assert.equal(ticketlessEmailEvent.ticketId, null);
    assert.equal(ticketlessEmailEvent.eventType, 'reassigned');
    assert.equal(ticketlessEmailEvent.metadata.assignmentKind, 'identity_merge');
    assert.equal(ticketlessEmailEvent.metadata.previousAssigneeId, 9);
    assert.equal(ticketlessEmailEvent.metadata.assigneeId, 10);
    assert.equal(ticketlessEmailEvent.metadata.previousAssigneeGroupKind, 'support');
    assert.equal(ticketlessEmailEvent.metadata.assigneeGroupKind, 'customer_service');
});
