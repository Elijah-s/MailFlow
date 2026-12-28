const test = require('node:test');
const assert = require('node:assert/strict');
const { Op } = require('sequelize');

const {
    Email,
    EmailTicket,
    EmailTicketAssignment,
    EmailProcessingEvent,
    User,
    PersonnelGroup,
    PersonnelGroupMembership,
    sequelize,
} = require('../models');
const { assignEmailToAgent } = require('../services/emailAssignmentService');

const original = {
    emailFindByPk: Email.findByPk,
    ticketFindAll: EmailTicket.findAll,
    ticketUpdate: EmailTicket.update,
    assignmentBulkCreate: EmailTicketAssignment.bulkCreate,
    eventBulkCreate: EmailProcessingEvent.bulkCreate,
    userFindByPk: User.findByPk,
    membershipFindByPk: PersonnelGroupMembership.findByPk,
    groupFindByPk: PersonnelGroup.findByPk,
    transaction: sequelize.transaction,
    query: sequelize.query,
};

test.afterEach(() => {
    Email.findByPk = original.emailFindByPk;
    EmailTicket.findAll = original.ticketFindAll;
    EmailTicket.update = original.ticketUpdate;
    EmailTicketAssignment.bulkCreate = original.assignmentBulkCreate;
    EmailProcessingEvent.bulkCreate = original.eventBulkCreate;
    User.findByPk = original.userFindByPk;
    PersonnelGroupMembership.findByPk = original.membershipFindByPk;
    PersonnelGroup.findByPk = original.groupFindByPk;
    sequelize.transaction = original.transaction;
    sequelize.query = original.query;
});

function mockEligibleUsers(userMap) {
    User.findByPk = async id => userMap[id]?.user || null;
    PersonnelGroupMembership.findByPk = async id => userMap[id]?.membership || null;
    PersonnelGroup.findByPk = async groupId => {
        for (const entry of Object.values(userMap)) {
            if (entry.group && String(entry.group.id) === String(groupId)) return entry.group;
        }
        return null;
    };
}

function makeCsEntry(id) {
    return {
        user: { id, username: `cs${id}`, displayName: `客服${id}`, role: 'agent', department: 'agent', isActive: true },
        membership: { userId: id, groupId: '10', position: 'member', allowEmailAssignment: false },
        group: { id: '10', name: '客服一组', kind: 'customer_service', isActive: true, permissions: [] },
    };
}

function makeSupportEntry(id, { groupId = '20', allowEmailAssignment = true, withWrite = true } = {}) {
    return {
        user: { id, username: `sup${id}`, displayName: `支持${id}`, role: 'agent', department: 'support', isActive: true },
        membership: { userId: id, groupId, position: null, allowEmailAssignment },
        group: {
            id: groupId,
            name: '支持组',
            kind: 'support',
            isActive: true,
            permissions: [
                { permissionKey: 'email:view', tier: 'base' },
                ...(withWrite ? [{ permissionKey: 'email:write', tier: 'base' }] : []),
            ],
        },
    };
}

test('two assignments serialize on the email row, acquire shared authz lock first, and leave email and tickets agreeing', async () => {
    const deferred = () => {
        let resolve;
        const promise = new Promise(done => { resolve = done; });
        return { promise, resolve };
    };
    const firstEmailUpdated = deferred();
    const resumeFirst = deferred();
    const secondLockAttempted = deferred();
    const firstCommitted = deferred();
    const transactions = [];
    const calls = [];
    const assignments = [];
    const events = [];
    const email = {
        id: 19,
        assignedTo: null,
        status: 'open',
        async update(values, options) {
            calls.push(['email.update', values, options]);
            Object.assign(this, values);
            if (options.transaction.id === 1) {
                firstEmailUpdated.resolve();
                await resumeFirst.promise;
            }
            return this;
        },
    };
    const tickets = [
        { id: 9, emailId: 19, assignedTo: null },
        { id: 10, emailId: 19, assignedTo: 5 },
    ];

    mockEligibleUsers({
        8: makeCsEntry(8),
        11: makeSupportEntry(11, { allowEmailAssignment: true }),
    });

    sequelize.query = async (sql, options) => {
        calls.push(['query', sql, options]);
        return [];
    };
    sequelize.transaction = async callback => {
        const transaction = { id: transactions.length + 1, LOCK: { UPDATE: 'UPDATE' } };
        transactions.push(transaction);
        try {
            return await callback(transaction);
        } finally {
            if (transaction.id === 1) firstCommitted.resolve();
        }
    };
    Email.findByPk = async (id, options) => {
        calls.push(['email.findByPk', id, options]);
        assert.equal(options.lock, 'UPDATE');
        if (options.transaction.id === 2) {
            secondLockAttempted.resolve();
            await firstCommitted.promise;
        }
        return email;
    };
    EmailTicket.findAll = async options => {
        calls.push(['ticket.findAll', null, options]);
        return tickets.map(ticket => ({ ...ticket }));
    };
    EmailTicket.update = async (values, options) => {
        calls.push(['ticket.update', values, options]);
        const ids = options.where.id[Op.in];
        for (const ticket of tickets) {
            if (ids.includes(ticket.id)) Object.assign(ticket, values);
        }
        return [ids.length];
    };
    EmailTicketAssignment.bulkCreate = async (rows, options) => {
        calls.push(['assignment.bulkCreate', null, options]);
        assignments.push(...rows);
        return rows;
    };
    EmailProcessingEvent.bulkCreate = async (rows, options) => {
        calls.push(['event.bulkCreate', rows, options]);
        events.push(...rows);
        return rows;
    };

    const firstPending = assignEmailToAgent({ emailId: 19, agentId: 8, actorUserId: 7 });
    await firstEmailUpdated.promise;
    const secondPending = assignEmailToAgent({ emailId: 19, agentId: 11, actorUserId: 7 });
    await secondLockAttempted.promise;
    try {
        assert.equal(email.assignedTo, 8);
        assert.deepEqual(tickets.map(ticket => ticket.assignedTo), [null, 5]);
        assert.equal(calls.filter(call => call[0] === 'email.update').length, 1);
    } finally {
        resumeFirst.resolve();
    }
    const [first, second] = await Promise.all([firstPending, secondPending]);
    assert.deepEqual(first.updatedTicketIds, [9, 10]);
    assert.deepEqual(second.updatedTicketIds, [9, 10]);

    assert.equal(email.assignedTo, 11);
    assert.deepEqual(tickets.map(ticket => ticket.assignedTo), [11, 11]);
    assert.deepEqual(assignments.map(row => row.assigneeId), [8, 8, 11, 11]);
    assert.deepEqual(events.map(row => row.eventType), [
        'assigned', 'reassigned', 'reassigned', 'reassigned',
    ]);
    // Verify group snapshot metadata recorded for CS & opted-in support
    assert.equal(events[0].metadata.assignmentKind, 'manual');
    assert.equal(events[0].metadata.assigneeGroupKind, 'customer_service');
    assert.equal(events[2].metadata.assignmentKind, 'manual');
    assert.equal(events[2].metadata.assigneeGroupKind, 'support');
    assert.equal(events[2].metadata.assigneeGroupId, '20');

    for (const transaction of transactions) {
        const transactionCalls = calls.filter(call => call[2]?.transaction === transaction);
        assert.equal(transactionCalls[0][0], 'query');
        assert.match(transactionCalls[0][1], /pg_advisory_xact_lock_shared\(7716, 1\)/);
        assert.deepEqual(transactionCalls.map(call => call[0]), [
            'query', 'email.findByPk', 'ticket.findAll', 'email.update', 'ticket.update',
            'assignment.bulkCreate', 'event.bulkCreate',
            ...(transaction.id === 1 ? ['event.bulkCreate'] : []),
        ]);
    }
});

function transactionalFixture({ withTickets = true, failEvents = false, emailAssignee = 8, tickets = null } = {}) {
    const transaction = { LOCK: { UPDATE: 'UPDATE' } };
    let committed = {
        email: { id: 19, assignedTo: emailAssignee, status: 'assigned' },
        tickets: tickets ?? (withTickets ? [{ id: 9, assignedTo: emailAssignee }] : []),
        assignments: [], events: [],
    };
    let pending;
    const checkTransaction = options => assert.equal(options.transaction, transaction);
    sequelize.query = async () => [];
    sequelize.transaction = async callback => {
        pending = structuredClone(committed);
        const result = await callback(transaction);
        committed = pending;
        return result;
    };
    Email.findByPk = async (_id, options) => {
        checkTransaction(options);
        assert.equal(options.lock, 'UPDATE');
        return { ...pending.email, update: async (values, options) => {
            checkTransaction(options);
            Object.assign(pending.email, values);
        } };
    };
    EmailTicket.findAll = async options => {
        checkTransaction(options);
        return structuredClone(pending.tickets);
    };
    EmailTicket.update = async (values, options) => {
        checkTransaction(options);
        pending.tickets.forEach(ticket => Object.assign(ticket, values));
    };
    EmailTicketAssignment.bulkCreate = async (rows, options) => {
        checkTransaction(options);
        pending.assignments.push(...rows);
    };
    EmailProcessingEvent.bulkCreate = async (rows, options) => {
        checkTransaction(options);
        if (failEvents) throw new Error('event store unavailable');
        pending.events.push(...rows);
    };
    return () => committed;
}

test('an event write failure rejects the transaction instead of committing a partial assignment', async () => {
    const state = transactionalFixture({ failEvents: true });
    mockEligibleUsers({ 11: makeCsEntry(11) });
    const before = structuredClone(state());
    await assert.rejects(assignEmailToAgent({ emailId: 19, agentId: 11 }), /event store unavailable/);
    assert.deepEqual(state(), before);
});

test('unassignment clears email and ticket owners and records their previous assignee', async () => {
    const state = transactionalFixture();
    await assignEmailToAgent({ emailId: 19, agentId: null, actorUserId: 7 });
    assert.equal(state().email.assignedTo, null);
    assert.equal(state().tickets[0].assignedTo, null);
    assert.deepEqual(state().assignments, []);
    assert.equal(state().events[0].eventType, 'unassigned');
    assert.equal(state().events[0].metadata.previousAssigneeId, 8);
    assert.equal(state().events[0].metadata.assignmentKind, 'unassign');
});

test('assigning an email without linked tickets still records an event in the transaction', async () => {
    const state = transactionalFixture({ withTickets: false });
    mockEligibleUsers({ 11: makeSupportEntry(11, { allowEmailAssignment: true }) });
    await assignEmailToAgent({ emailId: 19, agentId: 11, actorUserId: 7 });
    assert.equal(state().email.assignedTo, 11);
    assert.equal(state().events.length, 1);
    assert.equal(state().events[0].ticketId, null);
    assert.equal(state().events[0].actorUserId, 7);
    assert.equal(state().events[0].eventType, 'reassigned');
    assert.equal(state().events[0].metadata.assigneeGroupKind, 'support');
});

test('strictly rejects malformed, un-opted support, and unpermitted support assignees with 400 INVALID_ASSIGNEE', async () => {
    const state = transactionalFixture({ emailAssignee: null, tickets: [{ id: 9, assignedTo: null }] });
    mockEligibleUsers({
        27: makeSupportEntry(27, { groupId: '20', allowEmailAssignment: false }),
        28: makeSupportEntry(28, { groupId: '21', allowEmailAssignment: true, withWrite: false }),
    });

    for (const invalid of ['', '0', '-1', '1.5', '1e2', 0, -5, 1.2, true, false, {}, [], undefined]) {
        await assert.rejects(
            () => assignEmailToAgent({ emailId: 19, agentId: invalid }),
            error => error.status === 400 && error.code === 'INVALID_ASSIGNEE'
        );
    }

    await assert.rejects(
        () => assignEmailToAgent({ emailId: 19, agentId: 27 }),
        error => error.status === 400 && error.code === 'INVALID_ASSIGNEE'
    );
    await assert.rejects(
        () => assignEmailToAgent({ emailId: 19, agentId: 28 }),
        error => error.status === 400 && error.code === 'INVALID_ASSIGNEE'
    );
    assert.equal(state().email.assignedTo, null);
    assert.equal(state().events.length, 0);
});

test('true no-op preserves existing disabled/opted-out assignee without writing, but blocks syncing other tickets to an ineligible user', async () => {
    // Email and all tickets already assigned to opted-out support 27 -> idempotent no-op succeeds
    const sameState = transactionalFixture({
        emailAssignee: 27,
        tickets: [{ id: 9, assignedTo: 27 }],
    });
    mockEligibleUsers({ 27: makeSupportEntry(27, { allowEmailAssignment: false }) });

    const noopResult = await assignEmailToAgent({ emailId: 19, agentId: 27, actorUserId: 7, markStatusAssigned: true });
    assert.equal(noopResult.noOp, true);
    assert.deepEqual(noopResult.updatedTicketIds, []);
    assert.equal(sameState().events.length, 0);

    // Email assigned to 27, but ticket 10 is unassigned -> MUST NOT silently assign ticket 10 to ineligible 27!
    const partialState = transactionalFixture({
        emailAssignee: 27,
        tickets: [{ id: 9, assignedTo: 27 }, { id: 10, assignedTo: null }],
    });
    await assert.rejects(
        () => assignEmailToAgent({ emailId: 19, agentId: 27, actorUserId: 7 }),
        error => error.status === 400 && error.code === 'INVALID_ASSIGNEE'
    );
    assert.equal(partialState().tickets[1].assignedTo, null);
    assert.equal(partialState().events.length, 0);
});

test('assignEmailToAgent re-verifies actor permissions after shared lock and rejects disabled or revoked actors', async () => {
    const state = transactionalFixture({ emailAssignee: null });
    mockEligibleUsers({ 11: makeCsEntry(11) });

    const inactiveErr = Object.assign(new Error('账号已被停用'), { status: 401, code: 'ACCOUNT_INACTIVE' });
    await assert.rejects(
        () => assignEmailToAgent({
            emailId: 19,
            agentId: 11,
            actorUserId: 7,
            requiredActorPermissions: ['email:assign'],
            actorPermissionVerifier: async () => { throw inactiveErr; },
        }),
        error => error.status === 401 && error.code === 'ACCOUNT_INACTIVE'
    );

    const revokedErr = Object.assign(new Error('无权操作'), { status: 403, code: 'PERMISSION_DENIED' });
    await assert.rejects(
        () => assignEmailToAgent({
            emailId: 19,
            agentId: 11,
            actorUserId: 7,
            requiredActorPermissions: ['email:assign'],
            actorPermissionVerifier: async () => { throw revokedErr; },
        }),
        error => error.status === 403 && error.code === 'PERMISSION_DENIED'
    );

    assert.equal(state().email.assignedTo, null);
    assert.equal(state().events.length, 0);
});
