const test = require('node:test');
const assert = require('node:assert/strict');
const { Op } = require('sequelize');

const apiRoutes = require('../routes/api');
const { findRoute } = require('./helpers/routeStack');
const {
    AuditLog,
    User,
    EmailTicket,
    EmailProcessingEvent,
    PersonnelGroup,
    PersonnelGroupMembership,
    PersonnelGroupPermission,
} = require('../models');
const {
    buildTodayBeijingAgentStatsPeriod,
    getBeijingDateKey,
} = require('../services/agentStatisticsService');

function findRouteStack(method, path) {
    const layer = findRoute(apiRoutes, method, path);
    assert.ok(layer, `${method.toUpperCase()} ${path} should be registered`);
    return layer.route.stack;
}

function createResponse() {
    return {
        statusCode: 200,
        body: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            return this;
        },
    };
}

function mockMethod(t, object, key, replacement) {
    const original = object[key];
    object[key] = replacement;
    t.after(() => {
        object[key] = original;
    });
}

function makeAgent({
    id,
    username,
    displayName,
    groupId,
    groupName,
    kind = 'customer_service',
    department = kind === 'support' ? 'support' : 'agent',
    position = kind === 'customer_service' ? 'member' : null,
    allowEmailAssignment = false,
    permissions = [
        { permissionKey: 'email:view', tier: 'base' },
        { permissionKey: 'email:write', tier: 'base' },
    ],
}) {
    return {
        id,
        toJSON() {
            return {
                id,
                username,
                displayName,
                role: 'agent',
                department,
                isActive: true,
                personnelGroupMembership: {
                    groupId,
                    position,
                    allowEmailAssignment,
                    group: {
                        id: groupId,
                        name: groupName,
                        kind,
                        isActive: true,
                        permissions,
                    },
                },
            };
        },
    };
}

test('GET /agents keeps auth and personnel:view middleware boundary', () => {
    const stack = findRouteStack('get', '/agents');

    assert.equal(stack[0].handle.name, 'authMiddleware');
    assert.equal(stack.length, 3);
});

test('GET /agents queries active customer-service and support candidates and skips stats when empty', async (t) => {
    const stack = findRouteStack('get', '/agents');
    const handler = stack.at(-1).handle;
    let userFindAllOptions = null;

    mockMethod(t, User, 'findAll', async (options) => {
        userFindAllOptions = options;
        return [];
    });
    mockMethod(t, EmailProcessingEvent, 'findAll', async () => {
        throw new Error('statistics should not load when no candidates exist');
    });
    mockMethod(t, EmailTicket, 'findAll', async () => {
        throw new Error('statistics should not load when no candidates exist');
    });

    const res = createResponse();
    await handler({ user: { id: 1 }, query: {} }, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, []);
    assert.deepEqual(userFindAllOptions.where, {
        role: 'agent',
        department: { [Op.in]: ['agent', 'support'] },
        isActive: true,
    });

    const membershipInclude = userFindAllOptions.include[0];
    assert.equal(membershipInclude.model, PersonnelGroupMembership);
    assert.equal(membershipInclude.as, 'personnelGroupMembership');
    assert.equal(membershipInclude.required, true);

    const groupInclude = membershipInclude.include[0];
    assert.equal(groupInclude.model, PersonnelGroup);
    assert.equal(groupInclude.as, 'group');
    assert.equal(groupInclude.required, true);
    assert.deepEqual(groupInclude.where, {
        kind: { [Op.in]: ['customer_service', 'support'] },
        isActive: true,
    });
    assert.equal(groupInclude.include[0].model, PersonnelGroupPermission);
});

test('GET /agents returns eligible CS and opted-in support members, excludes un-opted or unpermitted support, and sorts by today workload', async (t) => {
    const stack = findRouteStack('get', '/agents');
    const handler = stack.at(-1).handle;
    const ticketFindAllCalls = [];
    const eventFindAllCalls = [];
    mockMethod(t, AuditLog, 'findAll', async () => []);
    mockMethod(t, PersonnelGroup, 'findAll', async () => [
        { id: '10', kind: 'customer_service' },
        { id: '2', kind: 'support' },
    ]);
    let assignedAtInsidePeriod = null;

    mockMethod(t, User, 'findAll', async () => [
        makeAgent({
            id: 2,
            username: 'busy',
            displayName: '忙碌客服',
            groupId: '10',
            groupName: '客服一组',
            position: 'leader',
        }),
        makeAgent({
            id: 1,
            username: 'free',
            displayName: '空闲客服',
            groupId: '10',
            groupName: '客服一组',
        }),
        makeAgent({
            id: 27,
            username: 'sup_enabled',
            displayName: '开启支持',
            groupId: '2',
            groupName: '支持组',
            kind: 'support',
            allowEmailAssignment: true,
        }),
        makeAgent({
            id: 28,
            username: 'sup_disabled',
            displayName: '未开支持',
            groupId: '2',
            groupName: '支持组',
            kind: 'support',
            allowEmailAssignment: false,
        }),
        makeAgent({
            id: 29,
            username: 'sup_no_write',
            displayName: '缺权支持',
            groupId: '3',
            groupName: '只读支持组',
            kind: 'support',
            allowEmailAssignment: true,
            permissions: [{ permissionKey: 'email:view', tier: 'base' }],
        }),
    ]);

    mockMethod(t, EmailProcessingEvent, 'findAll', async (options) => {
        eventFindAllCalls.push(options);
        if (eventFindAllCalls.length === 1) {
            return [{ ticketId: 103 }, { ticketId: 104 }];
        }
        return [
            {
                id: 1,
                ticketId: 103,
                emailId: 203,
                actorUserId: 9,
                eventType: 'assigned',
                eventAt: assignedAtInsidePeriod,
                metadata: { assigneeId: 27, assignmentKind: 'manual', assigneeGroupKind: 'support' },
            },
            // Auto-close by support 27 MUST NOT inflate todayAssignedCount!
            {
                id: 2,
                ticketId: 104,
                emailId: 204,
                actorUserId: 27,
                eventType: 'assigned',
                eventAt: assignedAtInsidePeriod,
                metadata: { assigneeId: 27, source: 'close_auto_assign', assignmentKind: 'auto_close', assigneeGroupKind: 'support' },
            },
        ];
    });

    mockMethod(t, EmailTicket, 'findAll', async (options) => {
        ticketFindAllCalls.push(options);
        if (ticketFindAllCalls.length === 1) {
            assignedAtInsidePeriod = new Date(options.where.assignedAt[Op.gte].getTime() + 60 * 1000);
            return [{ id: 101 }, { id: 102 }, { id: 103 }, { id: 104 }];
        }

        return [
            {
                id: 101,
                emailId: 201,
                assignedTo: 2,
                assignedAt: assignedAtInsidePeriod,
                emailStatus: 'open',
                handlingStatus: null,
                isReplied: false,
                isForwarded: false,
            },
            {
                id: 102,
                emailId: 202,
                assignedTo: 2,
                assignedAt: assignedAtInsidePeriod,
                emailStatus: 'open',
                handlingStatus: null,
                isReplied: false,
                isForwarded: false,
            },
            {
                id: 103,
                emailId: 203,
                assignedTo: 27,
                assignedAt: assignedAtInsidePeriod,
                emailStatus: 'open',
                handlingStatus: null,
                isReplied: false,
                isForwarded: false,
            },
            {
                id: 104,
                emailId: 204,
                assignedTo: 27,
                assignedAt: assignedAtInsidePeriod,
                emailStatus: 'resolved',
                handlingStatus: 'replied_closed',
                isReplied: true,
                isForwarded: false,
            },
        ];
    });

    const res = createResponse();
    await handler({ user: { id: 1 }, query: {} }, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, [
        {
            id: 1,
            username: 'free',
            displayName: '空闲客服',
            role: 'agent',
            department: 'agent',
            group: { id: '10', name: '客服一组', kind: 'customer_service' },
            position: 'member',
            todayAssignedCount: 0,
        },
        {
            id: 27,
            username: 'sup_enabled',
            displayName: '开启支持',
            role: 'agent',
            department: 'support',
            group: { id: '2', name: '支持组', kind: 'support' },
            position: null,
            todayAssignedCount: 1,
        },
        {
            id: 2,
            username: 'busy',
            displayName: '忙碌客服',
            role: 'agent',
            department: 'agent',
            group: { id: '10', name: '客服一组', kind: 'customer_service' },
            position: 'leader',
            todayAssignedCount: 2,
        },
    ]);

    assert.equal(ticketFindAllCalls.length, 2);
    assert.equal(eventFindAllCalls.length, 2);
    assert.ok(ticketFindAllCalls[0].where.assignedAt[Op.gte] instanceof Date);
    assert.ok(ticketFindAllCalls[0].where.assignedAt[Op.lte] instanceof Date);
});

test('agent statistics service builds exact Beijing millisecond current-day period', () => {
    const now = new Date('2026-07-16T16:30:00.000Z');
    const period = buildTodayBeijingAgentStatsPeriod(now);

    assert.equal(getBeijingDateKey(now), '2026-07-17');
    assert.equal(period.periodStart.toISOString(), new Date('2026-07-17T00:00:00.000+08:00').toISOString());
    assert.equal(period.periodEnd.toISOString(), new Date('2026-07-17T23:59:59.999+08:00').toISOString());
});
