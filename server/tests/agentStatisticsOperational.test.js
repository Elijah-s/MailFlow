const test = require('node:test');
const assert = require('node:assert/strict');
const { Op } = require('sequelize');

const { EmailTicket, EmailProcessingEvent } = require('../models');
const { loadAgentStatsRows } = require('../services/agentStatisticsService');

function mockMethod(t, object, key, replacement) {
    const original = object[key];
    object[key] = replacement;
    t.after(() => {
        object[key] = original;
    });
}

test('loadAgentStatsRows filters assigned and base ticket candidates by operational account scope', async (t) => {
    const ticketFindAllCalls = [];

    mockMethod(t, EmailProcessingEvent, 'findAll', async () => [{ ticketId: 101 }]);
    mockMethod(t, EmailTicket, 'findAll', async (options) => {
        ticketFindAllCalls.push(options);
        if (ticketFindAllCalls.length === 1) return [{ id: 102 }];
        return [];
    });

    await loadAgentStatsRows({
        emailBaseWhere: { accountId: 7 },
        periodStart: new Date('2026-07-01T00:00:00.000Z'),
        periodEnd: new Date('2026-07-31T23:59:59.000Z'),
    });

    assert.equal(ticketFindAllCalls.length, 2);
    for (const call of ticketFindAllCalls) {
        const emailInclude = call.include.find(include => include.as === 'email');
        assert.ok(emailInclude.required);
        assert.ok(Object.getOwnPropertySymbols(emailInclude.where).includes(Op.and));
    }
});

test('agent statistics summary & detail share unified context, emit totals, and support metric=assignedCompleted', async (t) => {
    const agentStatsRouter = require('../routes/tickets/agentStatistics');
    const { AuditLog, PersonnelGroup, User, EmailCategory, MailAccount } = require('../models');
    const { findRoute } = require('./helpers/routeStack');

    const summaryHandler = findRoute(agentStatsRouter, 'get', '/statistics/agents/summary').route.stack.at(-1).handle;
    const detailHandler = findRoute(agentStatsRouter, 'get', '/statistics/agents/:userId/detail').route.stack.at(-1).handle;

    const makeRes = () => ({
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; return this; },
    });

    mockMethod(t, MailAccount, 'findAll', async () => [{ id: 7, removedAt: null }]);
    mockMethod(t, AuditLog, 'findAll', async () => []);
    mockMethod(t, PersonnelGroup, 'findAll', async () => [
        { id: '10', kind: 'customer_service' },
        { id: '20', kind: 'support' },
    ]);
    mockMethod(t, User, 'findAll', async () => [
        {
            id: 1,
            username: 'cs1',
            displayName: '客服甲',
            role: 'agent',
            department: 'agent',
            isActive: true,
            personnelGroupMembership: { groupId: '10', position: 'member', allowEmailAssignment: false, group: { id: '10', name: '客服组', kind: 'customer_service', isActive: true } },
        },
        {
            id: 27,
            username: 'sup27',
            displayName: '支持乙',
            role: 'agent',
            department: 'support',
            isActive: true,
            personnelGroupMembership: { groupId: '20', position: null, allowEmailAssignment: true, group: { id: '20', name: '支持组', kind: 'support', isActive: true } },
        },
    ]);

    let eventCall = 0;
    mockMethod(t, EmailProcessingEvent, 'findAll', async () => {
        eventCall += 1;
        if (eventCall % 2 === 1) return [{ ticketId: 101 }, { ticketId: 102 }];
        return [
            // Ticket 101: assigned to CS 1, helped by Support 27
            { id: 1, ticketId: 101, emailId: 201, actorUserId: 9, eventType: 'assigned', eventAt: '2026-12-10T02:00:00Z', metadata: { assigneeId: 1, assignmentKind: 'manual', assigneeGroupKind: 'customer_service' } },
            { id: 2, ticketId: 101, emailId: 201, actorUserId: 27, eventType: 'reply_sent', eventAt: '2026-12-10T03:00:00Z', metadata: { actorGroupKind: 'support' } },
            // Ticket 102: assigned to Support 27, handled by CS 1
            { id: 3, ticketId: 102, emailId: 202, actorUserId: 9, eventType: 'assigned', eventAt: '2026-12-10T04:00:00Z', metadata: { assigneeId: 27, assignmentKind: 'manual', assigneeGroupKind: 'support' } },
            { id: 4, ticketId: 102, emailId: 202, actorUserId: 1, eventType: 'reply_sent', eventAt: '2026-12-10T05:00:00Z', metadata: { actorGroupKind: 'customer_service' } },
        ];
    });

    let ticketCall = 0;
    mockMethod(t, EmailTicket, 'findAll', async (options) => {
        ticketCall += 1;
        if (options.attributes?.length === 1 && options.attributes[0] === 'id') {
            return [{ id: 101 }, { id: 102 }];
        }
        if (options.raw === true && options.group) {
            return [];
        }
        if (options.raw === false) {
            return [
                { id: 101, emailId: 201, email: { id: 201, subject: 'S1', from: 'a@x.com', receivedAt: '2026-12-10T01:00:00Z' } },
                { id: 102, emailId: 202, email: { id: 202, subject: 'S2', from: 'b@x.com', receivedAt: '2026-12-10T01:00:00Z' } },
            ];
        }
        return [
            { id: 101, emailId: 201, assignedTo: 1, assignedAt: '2026-12-10T02:00:00Z', emailStatus: 'resolved', handlingStatus: 'replied_closed', isReplied: true, isForwarded: false },
            { id: 102, emailId: 202, assignedTo: 27, assignedAt: '2026-12-10T04:00:00Z', emailStatus: 'resolved', handlingStatus: 'replied_closed', isReplied: true, isForwarded: false },
        ];
    });
    mockMethod(t, EmailCategory, 'findAll', async () => []);

    const rootUser = { id: 9, authorization: { state: 'ready', isRoot: true, effectivePermissionKeys: ['analytics:view'] } };
    const summaryRes = makeRes();
    await summaryHandler({ user: rootUser, query: { startDate: '2026-12-01', endDate: '2026-12-31' } }, summaryRes);
    assert.equal(summaryRes.statusCode, 200);
    assert.equal(summaryRes.body.totals.uniqueHandled, 2);
    assert.equal(summaryRes.body.totals.customerServiceAssigned, 1);
    assert.equal(summaryRes.body.totals.supportAssigned, 1);
    assert.equal(summaryRes.body.totals.supportCompletedAssigned, 1);
    const supSummary = summaryRes.body.agents.find(a => a.id === 27);
    assert.equal(supSummary.assignedTicketCount, 1);
    assert.equal(supSummary.completedAssignedTicketCount, 1);
    assert.equal(supSummary.actualHandledTicketCount, 1);
    assert.equal(supSummary.pendingTicketCount, 0);

    // Detail for Support 27 with metric=assignedCompleted returns ticket 102 (handled by CS 1!)
    const detailRes = makeRes();
    await detailHandler({
        user: rootUser,
        params: { userId: '27' },
        query: { startDate: '2026-12-01', endDate: '2026-12-31', metric: 'assignedCompleted' },
    }, detailRes);
    assert.equal(detailRes.statusCode, 200);
    assert.equal(detailRes.body.metric, 'assignedCompleted');
    assert.equal(detailRes.body.tickets.length, 1);
    assert.equal(detailRes.body.tickets[0].ticketId, 102);
    assert.equal(detailRes.body.tickets[0].assignedTo.id, 27);
    assert.equal(detailRes.body.tickets[0].handledBy.id, 1);
    assert.ok(ticketCall >= 2);
});
