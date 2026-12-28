const test = require('node:test');
const assert = require('node:assert/strict');

const { buildAgentProcessingStats } = require('../utils/agentProcessingStats');
const { PROCESSING_EVENT_TYPES } = require('../utils/processingEvents');

function buildStats({
    ticketRows,
    eventRows,
    assignableUserIds = [1, 2, 3],
    periodStart = '2026-04-01T00:00:00Z',
    periodEnd = '2026-04-30T23:59:59Z',
}) {
    return buildAgentProcessingStats({
        ticketRows,
        eventRows,
        assignableUserIds,
        periodStart,
        periodEnd,
    });
}

test('A 被指派且未处理未转派，算 A 的指派总量与待处理指派', () => {
    const stats = buildStats({
        ticketRows: [{ id: 1001, emailId: 2001, assignedTo: 1, assignedAt: '2026-04-02T09:00:00Z' }],
        eventRows: [
            {
                id: 1,
                ticketId: 1001,
                emailId: 2001,
                actorUserId: 9,
                eventType: PROCESSING_EVENT_TYPES.ASSIGNED,
                eventAt: '2026-04-02T09:00:00Z',
                metadata: { assigneeId: 1 },
            },
        ],
    });

    assert.deepEqual(stats.assignedTicketIdsByUserId['1'], [1001]);
    assert.equal(stats.assignedTicketCountByUserId['1'], 1);
    assert.equal(stats.pendingAssignedTicketCountByUserId['1'], 1);
    assert.equal(stats.handledTicketCountByUserId['1'] || 0, 0);
});

test('A 处理前转给 B，则不算 A，算 B 的指派总量', () => {
    const stats = buildStats({
        ticketRows: [{ id: 1002, emailId: 2002, assignedTo: 2, assignedAt: '2026-04-03T11:00:00Z' }],
        eventRows: [
            {
                id: 1,
                ticketId: 1002,
                emailId: 2002,
                actorUserId: 9,
                eventType: PROCESSING_EVENT_TYPES.ASSIGNED,
                eventAt: '2026-04-02T09:00:00Z',
                metadata: { assigneeId: 1 },
            },
            {
                id: 2,
                ticketId: 1002,
                emailId: 2002,
                actorUserId: 9,
                eventType: PROCESSING_EVENT_TYPES.REASSIGNED,
                eventAt: '2026-04-03T11:00:00Z',
                metadata: { assigneeId: 2 },
            },
        ],
    });

    assert.equal(stats.assignedTicketCountByUserId['1'] || 0, 0);
    assert.deepEqual(stats.assignedTicketIdsByUserId['2'], [1002]);
    assert.equal(stats.pendingAssignedTicketCountByUserId['2'], 1);
});

test('A 回复后再转给 B，已处理算 A，且指派总量也算 A', () => {
    const stats = buildStats({
        ticketRows: [{ id: 1003, emailId: 2003, assignedTo: 2, assignedAt: '2026-04-05T09:00:00Z' }],
        eventRows: [
            {
                id: 1,
                ticketId: 1003,
                emailId: 2003,
                actorUserId: 9,
                eventType: PROCESSING_EVENT_TYPES.ASSIGNED,
                eventAt: '2026-04-02T09:00:00Z',
                metadata: { assigneeId: 1 },
            },
            {
                id: 2,
                ticketId: 1003,
                emailId: 2003,
                actorUserId: 1,
                eventType: PROCESSING_EVENT_TYPES.REPLY_SENT,
                eventAt: '2026-04-04T10:00:00Z',
                metadata: {},
            },
            {
                id: 3,
                ticketId: 1003,
                emailId: 2003,
                actorUserId: 9,
                eventType: PROCESSING_EVENT_TYPES.REASSIGNED,
                eventAt: '2026-04-05T09:00:00Z',
                metadata: { assigneeId: 2 },
            },
        ],
    });

    assert.equal(stats.handledTicketCountByUserId['1'], 1);
    assert.equal(stats.assignedTicketCountByUserId['1'], 1);
    assert.equal(stats.pendingAssignedTicketCountByUserId['1'] || 0, 0);
    assert.equal(stats.assignedTicketCountByUserId['2'] || 0, 0);
});

test('转发算已处理', () => {
    const stats = buildStats({
        ticketRows: [{ id: 1004, emailId: 2004, assignedTo: 1, assignedAt: '2026-04-02T09:00:00Z' }],
        eventRows: [
            {
                id: 1,
                ticketId: 1004,
                emailId: 2004,
                actorUserId: 1,
                eventType: PROCESSING_EVENT_TYPES.FORWARD_SENT,
                eventAt: '2026-04-06T09:00:00Z',
                metadata: {},
            },
        ],
    });

    assert.equal(stats.handledTicketCountByUserId['1'], 1);
    assert.equal(stats.assignedTicketCountByUserId['1'], 1);
});

test('历史推断处理事件也算已处理', () => {
    const stats = buildStats({
        ticketRows: [{ id: 10041, emailId: 20041, assignedTo: 1, assignedAt: '2026-04-02T09:00:00Z' }],
        eventRows: [
            {
                id: 1,
                ticketId: 10041,
                emailId: 20041,
                actorUserId: 1,
                eventType: PROCESSING_EVENT_TYPES.HANDLED_INFERRED,
                eventAt: '2026-04-06T09:00:00Z',
                metadata: { source: 'backfill_state_inference' },
            },
        ],
    });

    assert.equal(stats.handledTicketCountByUserId['1'], 1);
    assert.equal(stats.assignedTicketCountByUserId['1'], 1);
});

test('一键垃圾邮件算已处理', () => {
    const stats = buildStats({
        ticketRows: [{ id: 1005, emailId: 2005, assignedTo: 1, assignedAt: '2026-04-02T09:00:00Z' }],
        eventRows: [
            {
                id: 1,
                ticketId: 1005,
                emailId: 2005,
                actorUserId: 1,
                eventType: PROCESSING_EVENT_TYPES.MARKED_SPAM,
                eventAt: '2026-04-07T09:00:00Z',
                metadata: {},
            },
        ],
    });

    assert.equal(stats.handledTicketCountByUserId['1'], 1);
    assert.equal(stats.assignedTicketCountByUserId['1'], 1);
});

test('重复邮件和无需回复结案都算已处理', () => {
    const stats = buildStats({
        ticketRows: [
            { id: 1006, emailId: 2006, assignedTo: 1, assignedAt: '2026-04-02T09:00:00Z' },
            { id: 1007, emailId: 2007, assignedTo: 1, assignedAt: '2026-04-02T09:00:00Z' },
        ],
        eventRows: [
            {
                id: 1,
                ticketId: 1006,
                emailId: 2006,
                actorUserId: 1,
                eventType: PROCESSING_EVENT_TYPES.CLOSED_DUPLICATE,
                eventAt: '2026-04-08T09:00:00Z',
                metadata: {},
            },
            {
                id: 2,
                ticketId: 1007,
                emailId: 2007,
                actorUserId: 1,
                eventType: PROCESSING_EVENT_TYPES.CLOSED_NO_REPLY,
                eventAt: '2026-04-08T10:00:00Z',
                metadata: {},
            },
        ],
    });

    assert.equal(stats.handledTicketCountByUserId['1'], 2);
    assert.equal(stats.assignedTicketCountByUserId['1'], 2);
});

test('支持组不参与待处理指派统计，只统计处理量', () => {
    const stats = buildStats({
        ticketRows: [{ id: 1008, emailId: 2008, assignedTo: 99, assignedAt: '2026-04-02T09:00:00Z' }],
        eventRows: [
            {
                id: 1,
                ticketId: 1008,
                emailId: 2008,
                actorUserId: 9,
                eventType: PROCESSING_EVENT_TYPES.ASSIGNED,
                eventAt: '2026-04-02T09:00:00Z',
                metadata: { assigneeId: 99 },
            },
            {
                id: 2,
                ticketId: 1008,
                emailId: 2008,
                actorUserId: 99,
                eventType: PROCESSING_EVENT_TYPES.REPLY_SENT,
                eventAt: '2026-04-03T09:00:00Z',
                metadata: {},
            },
        ],
        assignableUserIds: [1, 2, 3],
    });

    assert.equal(stats.assignedTicketCountByUserId['99'] || 0, 0);
    assert.equal(stats.handledTicketCountByUserId['99'], 1);
});

test('客服被指派但由支持组代处理时，客服任务完成和支持组处理量分别保留', () => {
    const stats = buildStats({
        ticketRows: [{ id: 10081, emailId: 20081, assignedTo: 1, assignedAt: '2026-04-10T09:00:00Z' }],
        eventRows: [
            {
                id: 1,
                ticketId: 10081,
                emailId: 20081,
                actorUserId: 9,
                eventType: PROCESSING_EVENT_TYPES.ASSIGNED,
                eventAt: '2026-04-10T09:00:00Z',
                metadata: { assigneeId: 1 },
            },
            {
                id: 2,
                ticketId: 10081,
                emailId: 20081,
                actorUserId: 99,
                eventType: PROCESSING_EVENT_TYPES.REPLY_SENT,
                eventAt: '2026-04-11T09:00:00Z',
                metadata: {},
            },
        ],
        assignableUserIds: [1, 2, 3],
    });

    assert.equal(stats.assignedTicketCountByUserId['1'], 1);
    assert.equal(stats.handledTicketCountByUserId['1'], 1);
    assert.equal(stats.pendingAssignedTicketCountByUserId['1'] || 0, 0);
    assert.equal(stats.assignedTicketCountByUserId['99'] || 0, 0);
    assert.equal(stats.handledTicketCountByUserId['99'], 1);
});

test('恢复或重开后，邮件重新回到待处理指派并计入指派总量', () => {
    const stats = buildStats({
        ticketRows: [{ id: 1009, emailId: 2009, assignedTo: 1, assignedAt: '2026-04-02T09:00:00Z' }],
        eventRows: [
            {
                id: 1,
                ticketId: 1009,
                emailId: 2009,
                actorUserId: 9,
                eventType: PROCESSING_EVENT_TYPES.ASSIGNED,
                eventAt: '2026-04-02T09:00:00Z',
                metadata: { assigneeId: 1 },
            },
            {
                id: 2,
                ticketId: 1009,
                emailId: 2009,
                actorUserId: 1,
                eventType: PROCESSING_EVENT_TYPES.MARKED_SPAM,
                eventAt: '2026-04-03T09:00:00Z',
                metadata: {},
            },
            {
                id: 3,
                ticketId: 1009,
                emailId: 2009,
                actorUserId: 1,
                eventType: PROCESSING_EVENT_TYPES.RESTORED_FROM_SPAM,
                eventAt: '2026-04-04T09:00:00Z',
                metadata: {},
            },
        ],
    });

    assert.equal(stats.assignedTicketCountByUserId['1'], 1);
    assert.equal(stats.pendingAssignedTicketCountByUserId['1'], 1);
});

test('已回复邮件晚于 reply_sent 的 restored_from_spam 不清空 handled', () => {
    const stats = buildStats({
        ticketRows: [{
            id: 10091,
            emailId: 20091,
            assignedTo: 1,
            assignedAt: '2026-04-02T09:00:00Z',
            emailStatus: 'resolved',
            handlingStatus: 'replied_closed',
            isReplied: true,
        }],
        eventRows: [
            {
                id: 1,
                ticketId: 10091,
                emailId: 20091,
                actorUserId: 9,
                eventType: PROCESSING_EVENT_TYPES.ASSIGNED,
                eventAt: '2026-04-02T09:00:00Z',
                metadata: { assigneeId: 1 },
            },
            {
                id: 2,
                ticketId: 10091,
                emailId: 20091,
                actorUserId: 1,
                eventType: PROCESSING_EVENT_TYPES.REPLY_SENT,
                eventAt: '2026-04-03T09:00:00Z',
                metadata: {},
            },
            {
                id: 3,
                ticketId: 10091,
                emailId: 20091,
                actorUserId: 1,
                eventType: PROCESSING_EVENT_TYPES.RESTORED_FROM_SPAM,
                eventAt: '2026-04-04T09:00:00Z',
                metadata: {},
            },
        ],
    });

    assert.equal(stats.handledTicketCountByUserId['1'], 1);
    assert.equal(stats.assignedTicketCountByUserId['1'], 1);
    assert.equal(stats.pendingAssignedTicketCountByUserId['1'] || 0, 0);
});

test('pending_verification 不让 restored_from_spam 误保留 handled', () => {
    const stats = buildStats({
        ticketRows: [{
            id: 10093,
            emailId: 20093,
            assignedTo: 1,
            assignedAt: '2026-04-02T09:00:00Z',
            emailStatus: 'in_progress',
            handlingStatus: 'pending_verification',
            isReplied: false,
        }],
        eventRows: [
            {
                id: 1,
                ticketId: 10093,
                emailId: 20093,
                actorUserId: 9,
                eventType: PROCESSING_EVENT_TYPES.ASSIGNED,
                eventAt: '2026-04-02T09:00:00Z',
                metadata: { assigneeId: 1 },
            },
            {
                id: 2,
                ticketId: 10093,
                emailId: 20093,
                actorUserId: 1,
                eventType: PROCESSING_EVENT_TYPES.REPLY_SENT,
                eventAt: '2026-04-03T09:00:00Z',
                metadata: {},
            },
            {
                id: 3,
                ticketId: 10093,
                emailId: 20093,
                actorUserId: 1,
                eventType: PROCESSING_EVENT_TYPES.RESTORED_FROM_SPAM,
                eventAt: '2026-04-04T09:00:00Z',
                metadata: {},
            },
        ],
    });

    assert.equal(stats.handledTicketCountByUserId['1'] || 0, 0);
    assert.equal(stats.pendingAssignedTicketCountByUserId['1'], 1);
});

test('reopened 即使当前邮件已处理也清空 handled', () => {
    const stats = buildStats({
        ticketRows: [{
            id: 10092,
            emailId: 20092,
            assignedTo: 1,
            assignedAt: '2026-04-02T09:00:00Z',
            emailStatus: 'resolved',
            handlingStatus: 'replied_closed',
            isReplied: true,
        }],
        eventRows: [
            {
                id: 1,
                ticketId: 10092,
                emailId: 20092,
                actorUserId: 9,
                eventType: PROCESSING_EVENT_TYPES.ASSIGNED,
                eventAt: '2026-04-02T09:00:00Z',
                metadata: { assigneeId: 1 },
            },
            {
                id: 2,
                ticketId: 10092,
                emailId: 20092,
                actorUserId: 1,
                eventType: PROCESSING_EVENT_TYPES.REPLY_SENT,
                eventAt: '2026-04-03T09:00:00Z',
                metadata: {},
            },
            {
                id: 3,
                ticketId: 10092,
                emailId: 20092,
                actorUserId: 1,
                eventType: PROCESSING_EVENT_TYPES.REOPENED,
                eventAt: '2026-04-04T09:00:00Z',
                metadata: {},
            },
        ],
    });

    assert.equal(stats.handledTicketCountByUserId['1'] || 0, 0);
    assert.equal(stats.assignedTicketCountByUserId['1'], 1);
    assert.equal(stats.pendingAssignedTicketCountByUserId['1'], 1);
});

test('客服组每日指派和已处理都按最终责任段的指派日期聚合', () => {
    const stats = buildStats({
        ticketRows: [
            { id: 1010, emailId: 2010, assignedTo: 1, assignedAt: '2026-04-02T09:00:00Z' },
            { id: 1011, emailId: 2011, assignedTo: 2, assignedAt: '2026-04-03T09:00:00Z' },
        ],
        eventRows: [
            {
                id: 1,
                ticketId: 1010,
                emailId: 2010,
                actorUserId: 9,
                eventType: PROCESSING_EVENT_TYPES.ASSIGNED,
                eventAt: '2026-04-02T09:00:00Z',
                metadata: { assigneeId: 1 },
            },
            {
                id: 2,
                ticketId: 1011,
                emailId: 2011,
                actorUserId: 9,
                eventType: PROCESSING_EVENT_TYPES.REASSIGNED,
                eventAt: '2026-04-03T09:00:00Z',
                metadata: { assigneeId: 2 },
            },
            {
                id: 3,
                ticketId: 1010,
                emailId: 2010,
                actorUserId: 1,
                eventType: PROCESSING_EVENT_TYPES.REPLY_SENT,
                eventAt: '2026-04-04T11:00:00Z',
                metadata: {},
            },
            {
                id: 4,
                ticketId: 1011,
                emailId: 2011,
                actorUserId: 2,
                eventType: PROCESSING_EVENT_TYPES.CLOSED_NO_REPLY,
                eventAt: '2026-04-04T12:00:00Z',
                metadata: {},
            },
        ],
    });

    assert.deepEqual(stats.dailyAssigned, [
        { date: '2026-04-02', assigned: 1 },
        { date: '2026-04-03', assigned: 1 },
    ]);
    assert.deepEqual(stats.dailyCompletedAssigned, [
        { date: '2026-04-02', completedAssigned: 1 },
        { date: '2026-04-03', completedAssigned: 1 },
    ]);
    assert.deepEqual(stats.dailyHandled, [
        { date: '2026-04-04', handled: 2 },
    ]);
    assert.equal(stats.totals.uniqueHandled, 2);
});

test('每日指派不会把处理前被转走的旧责任段重复计入', () => {
    const stats = buildStats({
        ticketRows: [{ id: 1012, emailId: 2012, assignedTo: 2, assignedAt: '2026-04-03T09:00:00Z' }],
        eventRows: [
            {
                id: 1,
                ticketId: 1012,
                emailId: 2012,
                actorUserId: 9,
                eventType: PROCESSING_EVENT_TYPES.ASSIGNED,
                eventAt: '2026-04-02T09:00:00Z',
                metadata: { assigneeId: 1 },
            },
            {
                id: 2,
                ticketId: 1012,
                emailId: 2012,
                actorUserId: 9,
                eventType: PROCESSING_EVENT_TYPES.REASSIGNED,
                eventAt: '2026-04-03T09:00:00Z',
                metadata: { assigneeId: 2 },
            },
            {
                id: 3,
                ticketId: 1012,
                emailId: 2012,
                actorUserId: 2,
                eventType: PROCESSING_EVENT_TYPES.REPLY_SENT,
                eventAt: '2026-04-05T09:00:00Z',
                metadata: {},
            },
        ],
    });

    assert.equal(stats.assignedTicketCountByUserId['1'] || 0, 0);
    assert.equal(stats.assignedTicketCountByUserId['2'], 1);
    assert.deepEqual(stats.dailyAssigned, [
        { date: '2026-04-03', assigned: 1 },
    ]);
});

test('客服组处理量按指派日期归属：周期后指派处理不计入来信所在周期', () => {
    const stats = buildStats({
        periodStart: '2026-06-01T00:00:00+08:00',
        periodEnd: '2026-06-30T23:59:59+08:00',
        ticketRows: [{
            id: 1013,
            emailId: 2013,
            assignedTo: 1,
            assignedAt: '2026-07-01T02:00:00Z',
            emailStatus: 'resolved',
            handlingStatus: 'replied_closed',
            isReplied: true,
        }],
        eventRows: [
            {
                id: 1,
                ticketId: 1013,
                emailId: 2013,
                actorUserId: 9,
                eventType: PROCESSING_EVENT_TYPES.ASSIGNED,
                eventAt: '2026-07-01T02:00:00Z',
                metadata: { assigneeId: 1 },
            },
            {
                id: 2,
                ticketId: 1013,
                emailId: 2013,
                actorUserId: 1,
                eventType: PROCESSING_EVENT_TYPES.REPLY_SENT,
                eventAt: '2026-07-01T04:00:00Z',
                metadata: {},
            },
        ],
    });

    assert.equal(stats.assignedTicketCountByUserId['1'] || 0, 0);
    assert.equal(stats.handledTicketCountByUserId['1'] || 0, 0);
    assert.equal(stats.pendingAssignedTicketCountByUserId['1'] || 0, 0);
});

test('客服组处理量按指派日期归属：周期内指派、周期后处理仍计入该指派周期已处理', () => {
    const stats = buildStats({
        periodStart: '2026-06-01T00:00:00+08:00',
        periodEnd: '2026-06-30T23:59:59+08:00',
        ticketRows: [{
            id: 1014,
            emailId: 2014,
            assignedTo: 1,
            assignedAt: '2026-06-30T10:00:00Z',
            emailStatus: 'resolved',
            handlingStatus: 'replied_closed',
            isReplied: true,
        }],
        eventRows: [
            {
                id: 1,
                ticketId: 1014,
                emailId: 2014,
                actorUserId: 9,
                eventType: PROCESSING_EVENT_TYPES.ASSIGNED,
                eventAt: '2026-06-30T10:00:00Z',
                metadata: { assigneeId: 1 },
            },
            {
                id: 2,
                ticketId: 1014,
                emailId: 2014,
                actorUserId: 1,
                eventType: PROCESSING_EVENT_TYPES.REPLY_SENT,
                eventAt: '2026-07-01T04:00:00Z',
                metadata: {},
            },
        ],
    });

    assert.equal(stats.assignedTicketCountByUserId['1'], 1);
    assert.equal(stats.completedAssignedTicketCountByUserId['1'], 1);
    assert.equal(stats.handledTicketCountByUserId['1'], 1);
    assert.equal(stats.pendingAssignedTicketCountByUserId['1'] || 0, 0);
    assert.deepEqual(stats.dailyAssigned, [{ date: '2026-06-30', assigned: 1 }]);
    assert.deepEqual(stats.dailyCompletedAssigned, [{ date: '2026-06-30', completedAssigned: 1 }]);
    assert.deepEqual(stats.dailyHandled, []);
    assert.equal(stats.totals.uniqueHandled, 0);
});

test('支持组处理量没有客服指派归属时仍按实际处理日期统计', () => {
    const stats = buildStats({
        periodStart: '2026-06-01T00:00:00+08:00',
        periodEnd: '2026-06-30T23:59:59+08:00',
        assignableUserIds: [1, 2, 3],
        ticketRows: [{
            id: 1015,
            emailId: 2015,
            assignedTo: 99,
            assignedAt: '2026-05-30T10:00:00Z',
            emailStatus: 'resolved',
            handlingStatus: 'replied_closed',
            isReplied: true,
        }],
        eventRows: [
            {
                id: 1,
                ticketId: 1015,
                emailId: 2015,
                actorUserId: 99,
                eventType: PROCESSING_EVENT_TYPES.REPLY_SENT,
                eventAt: '2026-06-05T04:00:00Z',
                metadata: {},
            },
        ],
    });

    assert.equal(stats.assignedTicketCountByUserId['99'] || 0, 0);
    assert.equal(stats.handledTicketCountByUserId['99'], 1);
    assert.deepEqual(stats.dailyHandled, [{ date: '2026-06-05', handled: 1 }]);
});

test('支持组按需接单全真值表：四指标独立计算、无双算且满足 A = C + P', () => {
    const userGroupKindByUserId = {
        1: 'customer_service',
        27: 'support',
        28: 'support',
    };
    const stats = buildAgentProcessingStats({
        periodStart: '2026-12-01T00:00:00.000+08:00',
        periodEnd: '2026-12-31T23:59:59.999+08:00',
        userGroupKindByUserId,
        ticketRows: [
            // 1. CS 1 assigned, Support 27 helps handle
            { id: 2001, emailId: 3001, assignedTo: 1, assignedAt: '2026-12-10T02:00:00Z' },
            // 2. Support 27 manually assigned, handles self
            { id: 2002, emailId: 3002, assignedTo: 27, assignedAt: '2026-12-10T03:00:00Z' },
            // 3. Support 27 manually assigned, CS 1 handles
            { id: 2003, emailId: 3003, assignedTo: 27, assignedAt: '2026-12-10T04:00:00Z' },
            // 4. Support 27 manually assigned, Support 28 handles
            { id: 2004, emailId: 3004, assignedTo: 27, assignedAt: '2026-12-10T05:00:00Z' },
            // 5. Support 27 manually assigned, still pending
            { id: 2005, emailId: 3005, assignedTo: 27, assignedAt: '2026-12-10T06:00:00Z' },
            // 6. Unassigned, Support 27 quick-closes (close_auto_assign -> NOT manual support assignment)
            { id: 2006, emailId: 3006, assignedTo: 27, assignedAt: '2026-12-10T07:00:00Z' },
            // 7. CS 1 assigned, reassigned before handling to Support 27, handled by 27
            { id: 2007, emailId: 3007, assignedTo: 27, assignedAt: '2026-12-11T02:00:00Z' },
            // 8. CS 1 assigned and handled, then reassigned to Support 27
            { id: 2008, emailId: 3008, assignedTo: 27, assignedAt: '2026-12-12T02:00:00Z' },
            // 9. CS 1 assigned, handled with null actorUserId (no bogus user "0")
            { id: 2009, emailId: 3009, assignedTo: 1, assignedAt: '2026-12-12T03:00:00Z' },
        ],
        eventRows: [
            // Ticket 2001
            { id: 1, ticketId: 2001, emailId: 3001, actorUserId: 9, eventType: PROCESSING_EVENT_TYPES.ASSIGNED, eventAt: '2026-12-10T02:00:00Z', metadata: { assigneeId: 1, assignmentKind: 'manual', assigneeGroupKind: 'customer_service' } },
            { id: 2, ticketId: 2001, emailId: 3001, actorUserId: 27, eventType: PROCESSING_EVENT_TYPES.REPLY_SENT, eventAt: '2026-12-10T02:30:00Z', metadata: { actorGroupKind: 'support' } },
            // Ticket 2002
            { id: 3, ticketId: 2002, emailId: 3002, actorUserId: 9, eventType: PROCESSING_EVENT_TYPES.ASSIGNED, eventAt: '2026-12-10T03:00:00Z', metadata: { assigneeId: 27, assignmentKind: 'manual', assigneeGroupKind: 'support' } },
            { id: 4, ticketId: 2002, emailId: 3002, actorUserId: 27, eventType: PROCESSING_EVENT_TYPES.REPLY_SENT, eventAt: '2026-12-10T03:30:00Z', metadata: { actorGroupKind: 'support' } },
            // Ticket 2003
            { id: 5, ticketId: 2003, emailId: 3003, actorUserId: 9, eventType: PROCESSING_EVENT_TYPES.ASSIGNED, eventAt: '2026-12-10T04:00:00Z', metadata: { assigneeId: 27, assignmentKind: 'manual', assigneeGroupKind: 'support' } },
            { id: 6, ticketId: 2003, emailId: 3003, actorUserId: 1, eventType: PROCESSING_EVENT_TYPES.REPLY_SENT, eventAt: '2026-12-10T04:30:00Z', metadata: { actorGroupKind: 'customer_service' } },
            // Ticket 2004
            { id: 7, ticketId: 2004, emailId: 3004, actorUserId: 9, eventType: PROCESSING_EVENT_TYPES.ASSIGNED, eventAt: '2026-12-10T05:00:00Z', metadata: { assigneeId: 27, assignmentKind: 'manual', assigneeGroupKind: 'support' } },
            { id: 8, ticketId: 2004, emailId: 3004, actorUserId: 28, eventType: PROCESSING_EVENT_TYPES.REPLY_SENT, eventAt: '2026-12-10T05:30:00Z', metadata: { actorGroupKind: 'support' } },
            // Ticket 2005 (pending)
            { id: 9, ticketId: 2005, emailId: 3005, actorUserId: 9, eventType: PROCESSING_EVENT_TYPES.ASSIGNED, eventAt: '2026-12-10T06:00:00Z', metadata: { assigneeId: 27, assignmentKind: 'manual', assigneeGroupKind: 'support' } },
            // Ticket 2006 (close_auto_assign by support 27)
            { id: 10, ticketId: 2006, emailId: 3006, actorUserId: 27, eventType: PROCESSING_EVENT_TYPES.ASSIGNED, eventAt: '2026-12-10T07:00:00Z', metadata: { assigneeId: 27, source: 'close_auto_assign', assignmentKind: 'auto_close', assigneeGroupKind: 'support' } },
            { id: 11, ticketId: 2006, emailId: 3006, actorUserId: 27, eventType: PROCESSING_EVENT_TYPES.CLOSED_NO_REPLY, eventAt: '2026-12-10T07:00:00Z', metadata: { source: 'close_api', actorGroupKind: 'support' } },
            // Ticket 2007 (reassigned CS 1 -> Support 27 before handling)
            { id: 12, ticketId: 2007, emailId: 3007, actorUserId: 9, eventType: PROCESSING_EVENT_TYPES.ASSIGNED, eventAt: '2026-12-10T08:00:00Z', metadata: { assigneeId: 1, assignmentKind: 'manual', assigneeGroupKind: 'customer_service' } },
            { id: 13, ticketId: 2007, emailId: 3007, actorUserId: 9, eventType: PROCESSING_EVENT_TYPES.REASSIGNED, eventAt: '2026-12-11T02:00:00Z', metadata: { previousAssigneeId: 1, assigneeId: 27, assignmentKind: 'manual', assigneeGroupKind: 'support' } },
            { id: 14, ticketId: 2007, emailId: 3007, actorUserId: 27, eventType: PROCESSING_EVENT_TYPES.REPLY_SENT, eventAt: '2026-12-11T02:30:00Z', metadata: { actorGroupKind: 'support' } },
            // Ticket 2008 (CS 1 handled, then reassigned to 27)
            { id: 15, ticketId: 2008, emailId: 3008, actorUserId: 9, eventType: PROCESSING_EVENT_TYPES.ASSIGNED, eventAt: '2026-12-11T04:00:00Z', metadata: { assigneeId: 1, assignmentKind: 'manual', assigneeGroupKind: 'customer_service' } },
            { id: 16, ticketId: 2008, emailId: 3008, actorUserId: 1, eventType: PROCESSING_EVENT_TYPES.REPLY_SENT, eventAt: '2026-12-11T05:00:00Z', metadata: { actorGroupKind: 'customer_service' } },
            { id: 17, ticketId: 2008, emailId: 3008, actorUserId: 9, eventType: PROCESSING_EVENT_TYPES.REASSIGNED, eventAt: '2026-12-12T02:00:00Z', metadata: { previousAssigneeId: 1, assigneeId: 27, assignmentKind: 'manual', assigneeGroupKind: 'support' } },
            // Ticket 2009 (null actorUserId completes CS 1 without creating user "0")
            { id: 18, ticketId: 2009, emailId: 3009, actorUserId: 9, eventType: PROCESSING_EVENT_TYPES.ASSIGNED, eventAt: '2026-12-12T03:00:00Z', metadata: { assigneeId: 1, assignmentKind: 'manual', assigneeGroupKind: 'customer_service' } },
            { id: 19, ticketId: 2009, emailId: 3009, actorUserId: null, eventType: PROCESSING_EVENT_TYPES.HANDLED_INFERRED, eventAt: '2026-12-12T03:10:00Z', metadata: {} },
        ],
    });

    // CS 1: assigned 2001, 2008, 2009 (all 3 completed); actualHandled 2003, 2008 (2)
    assert.equal(stats.assignedTicketCountByUserId['1'], 3);
    assert.equal(stats.completedAssignedTicketCountByUserId['1'], 3);
    assert.equal(stats.pendingAssignedTicketCountByUserId['1'] || 0, 0);
    assert.equal(stats.handledTicketCountByUserId['1'], 3);
    assert.equal(stats.actualHandledTicketCountByUserId['1'], 2);

    // Support 27: manually assigned 2002, 2003, 2004, 2005, 2007 (5 total: 4 completed, 1 pending);
    // actualHandled 2001, 2002, 2006, 2007 (4)
    assert.equal(stats.assignedTicketCountByUserId['27'], 5);
    assert.equal(stats.completedAssignedTicketCountByUserId['27'], 4);
    assert.equal(stats.pendingAssignedTicketCountByUserId['27'], 1);
    assert.equal(stats.actualHandledTicketCountByUserId['27'], 4);
    assert.equal(stats.handledTicketCountByUserId['27'], 4);

    // Support 28: helper on 2004 only
    assert.equal(stats.assignedTicketCountByUserId['28'] || 0, 0);
    assert.equal(stats.actualHandledTicketCountByUserId['28'], 1);
    assert.equal(stats.handledTicketCountByUserId['28'], 1);

    // No bogus user "0" from null actorUserId
    assert.equal(stats.actualHandledTicketCountByUserId['0'], undefined);
    assert.equal(stats.handledTicketCountByUserId['0'], undefined);

    // Frozen latestAssignedAt on 2008 stays at CS 1's 12-11 assignment, NOT post-completion 12-12 reassignment
    assert.equal(stats.latestAssignedAtByTicketId.get(2008), '2026-12-11T04:00:00Z');

    // Global deduplicated totals: 8 handled tickets (all except pending 2005)
    assert.equal(stats.totals.uniqueHandled, 8);
    assert.equal(stats.totals.customerServiceAssigned, 3);
    assert.equal(stats.totals.customerServiceCompletedAssigned, 3);
    assert.equal(stats.totals.supportAssigned, 5);
    assert.equal(stats.totals.supportCompletedAssigned, 4);
    assert.equal(stats.totals.supportActualHandled, 5); // 2001, 2002, 2004, 2006, 2007
    assert.equal(
        stats.dailyHandled.reduce((sum, item) => sum + item.handled, 0),
        stats.totals.uniqueHandled
    );

    // A = C + P invariant holds for every user
    for (const userId of ['1', '27', '28']) {
        const a = stats.assignedTicketCountByUserId[userId] || 0;
        const c = stats.completedAssignedTicketCountByUserId[userId] || 0;
        const p = stats.pendingAssignedTicketCountByUserId[userId] || 0;
        assert.equal(a, c + p);
    }
});

test('账号合并保留原指派日期和原责任组别，且已完工单保持冻结；支持组自动结案重开后仍不计人工指派', () => {
    const stats = buildAgentProcessingStats({
        periodStart: '2026-12-01T00:00:00.000+08:00',
        periodEnd: '2026-12-31T23:59:59.999+08:00',
        userGroupKindByUserId: {
            1: 'customer_service',
            27: 'support',
        },
        ticketRows: [
            // Pending support ticket merged from 27 -> CS 1 on Dec 15 (assigned Dec 10)
            { id: 3001, emailId: 4001, assignedTo: 1, assignedAt: '2026-12-10T02:00:00Z' },
            // Completed support ticket merged from 27 -> CS 1 on Dec 15
            { id: 3002, emailId: 4002, assignedTo: 1, assignedAt: '2026-12-10T03:00:00Z' },
            // Support quick-close then reopened without manual reassign
            { id: 3003, emailId: 4003, assignedTo: 27, assignedAt: '2026-12-10T04:00:00Z' },
        ],
        eventRows: [
            // 3001: assigned to support 27 on Dec 10, merged to CS 1 on Dec 15
            { id: 1, ticketId: 3001, emailId: 4001, actorUserId: 9, eventType: PROCESSING_EVENT_TYPES.ASSIGNED, eventAt: '2026-12-10T02:00:00Z', metadata: { assigneeId: 27, assignmentKind: 'manual', assigneeGroupKind: 'support' } },
            { id: 2, ticketId: 3001, emailId: 4001, actorUserId: 9, eventType: PROCESSING_EVENT_TYPES.REASSIGNED, eventAt: '2026-12-15T02:00:00Z', metadata: { previousAssigneeId: 27, assigneeId: 1, source: 'user_merge', assignmentKind: 'identity_merge', previousAssigneeGroupKind: 'support', assigneeGroupKind: 'customer_service' } },
            // 3002: assigned to support 27, completed by 27, then merged to CS 1
            { id: 3, ticketId: 3002, emailId: 4002, actorUserId: 9, eventType: PROCESSING_EVENT_TYPES.ASSIGNED, eventAt: '2026-12-10T03:00:00Z', metadata: { assigneeId: 27, assignmentKind: 'manual', assigneeGroupKind: 'support' } },
            { id: 4, ticketId: 3002, emailId: 4002, actorUserId: 27, eventType: PROCESSING_EVENT_TYPES.REPLY_SENT, eventAt: '2026-12-10T04:00:00Z', metadata: { actorGroupKind: 'support' } },
            { id: 5, ticketId: 3002, emailId: 4002, actorUserId: 9, eventType: PROCESSING_EVENT_TYPES.REASSIGNED, eventAt: '2026-12-15T02:00:00Z', metadata: { previousAssigneeId: 27, assigneeId: 1, source: 'user_merge', assignmentKind: 'identity_merge', previousAssigneeGroupKind: 'support', assigneeGroupKind: 'customer_service' } },
            // 3003: support auto_close -> reopened
            { id: 6, ticketId: 3003, emailId: 4003, actorUserId: 27, eventType: PROCESSING_EVENT_TYPES.ASSIGNED, eventAt: '2026-12-10T04:00:00Z', metadata: { assigneeId: 27, source: 'close_auto_assign', assignmentKind: 'auto_close', assigneeGroupKind: 'support' } },
            { id: 7, ticketId: 3003, emailId: 4003, actorUserId: 27, eventType: PROCESSING_EVENT_TYPES.CLOSED_NO_REPLY, eventAt: '2026-12-10T04:00:00Z', metadata: { actorGroupKind: 'support' } },
            { id: 8, ticketId: 3003, emailId: 4003, actorUserId: 27, eventType: PROCESSING_EVENT_TYPES.REOPENED, eventAt: '2026-12-11T04:00:00Z', metadata: {} },
        ],
    });

    // Pending 3001 belongs to target 1 for pending follow-up, but keeps Dec 10 assignedAt & support group attribution!
    assert.equal(stats.assignedTicketCountByUserId['1'], 1);
    assert.equal(stats.pendingAssignedTicketCountByUserId['1'], 1);
    assert.equal(stats.customerServiceAssignedTicketCountByUserId['1'] || 0, 0);
    assert.equal(stats.totals.customerServiceAssigned, 0);
    assert.equal(stats.totals.supportAssigned, 2); // 3001 + 3002
    assert.equal(stats.totals.supportCompletedAssigned, 1); // 3002
    assert.deepEqual(stats.dailyAssigned, [{ date: '2026-12-10', assigned: 2 }]);
    // Completed 3002 stays frozen on 27
    assert.equal(stats.assignedTicketCountByUserId['27'], 1);
    assert.equal(stats.completedAssignedTicketCountByUserId['27'], 1);
    assert.equal(stats.pendingAssignedTicketCountByUserId['27'] || 0, 0);
});

test('北京时间凌晨边界使用 Asia/Shanghai 日期键而非 UTC 前一天', () => {
    // 2026-12-15T16:30:00Z === 2026-12-16 00:30:00 Asia/Shanghai
    const stats = buildAgentProcessingStats({
        periodStart: '2026-12-16T00:00:00.000+08:00',
        periodEnd: '2026-12-16T23:59:59.999+08:00',
        userGroupKindByUserId: { 1: 'customer_service' },
        ticketRows: [{ id: 4001, emailId: 5001, assignedTo: 1, assignedAt: '2026-12-15T16:30:00Z' }],
        eventRows: [
            { id: 1, ticketId: 4001, emailId: 5001, actorUserId: 9, eventType: PROCESSING_EVENT_TYPES.ASSIGNED, eventAt: '2026-12-15T16:30:00Z', metadata: { assigneeId: 1, assignmentKind: 'manual', assigneeGroupKind: 'customer_service' } },
            { id: 2, ticketId: 4001, emailId: 5001, actorUserId: 1, eventType: PROCESSING_EVENT_TYPES.REPLY_SENT, eventAt: '2026-12-16T15:59:59.999Z', metadata: { actorGroupKind: 'customer_service' } },
        ],
    });

    assert.deepEqual(stats.dailyAssigned, [{ date: '2026-12-16', assigned: 1 }]);
    assert.deepEqual(stats.dailyCompletedAssigned, [{ date: '2026-12-16', completedAssigned: 1 }]);
    assert.deepEqual(stats.dailyHandled, [{ date: '2026-12-16', handled: 1 }]);
});

test('旧格式支持组自动结案在人员后续调入客服组后，不混入客服指派或客服 Excel 统计', () => {
    const legacyEventRows = [
        // Legacy pre-upgrade close_auto_assign event WITHOUT assigneeGroupKind
        {
            id: 1,
            ticketId: 5001,
            emailId: 6001,
            actorUserId: 27,
            eventType: PROCESSING_EVENT_TYPES.ASSIGNED,
            eventAt: '2026-12-10T04:00:00Z',
            metadata: { assigneeId: 27, previousAssigneeId: null, source: 'close_auto_assign' },
        },
        {
            id: 2,
            ticketId: 5001,
            emailId: 6001,
            actorUserId: 27,
            eventType: PROCESSING_EVENT_TYPES.CLOSED_NO_REPLY,
            eventAt: '2026-12-10T04:00:00Z',
            metadata: { source: 'close_api' },
        },
    ];
    const ticketRows = [
        { id: 5001, emailId: 6001, assignedTo: 27, assignedAt: '2026-12-10T04:00:00Z', emailStatus: 'resolved', handlingStatus: 'replied_closed', isReplied: true },
    ];
    const userGroupHistoryByUserId = {
        27: [
            {
                changedAt: '2026-12-12T00:00:00Z',
                beforeGroupKind: 'support',
                afterGroupKind: 'customer_service',
            },
        ],
    };

    const statsBeforeMove = buildAgentProcessingStats({
        periodStart: '2026-12-01T00:00:00+08:00',
        periodEnd: '2026-12-31T23:59:59.999+08:00',
        userGroupKindByUserId: { 27: 'support' },
        userGroupHistoryByUserId,
        ticketRows,
        eventRows: legacyEventRows,
    });
    const statsAfterMove = buildAgentProcessingStats({
        periodStart: '2026-12-01T00:00:00+08:00',
        periodEnd: '2026-12-31T23:59:59.999+08:00',
        assignableUserIds: [27],
        userGroupKindByUserId: { 27: 'customer_service' },
        userGroupHistoryByUserId,
        ticketRows,
        eventRows: legacyEventRows,
    });

    assert.equal(statsBeforeMove.customerServiceAssignedTicketCountByUserId['27'] || 0, 0);
    assert.equal(statsBeforeMove.customerServiceCompletedAssignedTicketCountByUserId['27'] || 0, 0);
    assert.equal(statsAfterMove.customerServiceAssignedTicketCountByUserId['27'] || 0, 0);
    assert.equal(statsAfterMove.customerServiceCompletedAssignedTicketCountByUserId['27'] || 0, 0);
    assert.equal(statsAfterMove.assignedTicketCountByUserId['27'] || 0, 0);
    assert.equal(statsAfterMove.actualHandledTicketCountByUserId['27'], 1);

    // Indeterminate prior group ('unknown') before a recorded move also fails closed for legacy auto_close
    const statsUnknownPrior = buildAgentProcessingStats({
        periodStart: '2026-12-01T00:00:00+08:00',
        periodEnd: '2026-12-31T23:59:59.999+08:00',
        assignableUserIds: [27],
        userGroupKindByUserId: { 27: 'customer_service' },
        userGroupHistoryByUserId: {
            27: [{ changedAt: '2026-12-12T00:00:00Z', beforeGroupKind: 'unknown', afterGroupKind: 'customer_service' }],
        },
        ticketRows,
        eventRows: legacyEventRows,
    });
    assert.equal(statsUnknownPrior.customerServiceAssignedTicketCountByUserId['27'] || 0, 0);
    assert.equal(statsUnknownPrior.assignedTicketCountByUserId['27'] || 0, 0);
});

test('支持组自动结案或未指派直接处理后，后续改派不会改写已完成工单的冻结指派时间，直至重开', () => {
    const baseEvents = [
        // Ticket 6001: Support 27 auto-closes on Dec 10, later reassigned to CS 1 on Dec 12
        { id: 1, ticketId: 6001, emailId: 7001, actorUserId: 27, eventType: PROCESSING_EVENT_TYPES.ASSIGNED, eventAt: '2026-12-10T04:00:00Z', metadata: { assigneeId: 27, source: 'close_auto_assign', assignmentKind: 'auto_close', assigneeGroupKind: 'support' } },
        { id: 2, ticketId: 6001, emailId: 7001, actorUserId: 27, eventType: PROCESSING_EVENT_TYPES.CLOSED_NO_REPLY, eventAt: '2026-12-10T04:00:00Z', metadata: { actorGroupKind: 'support' } },
        { id: 3, ticketId: 6001, emailId: 7001, actorUserId: 9, eventType: PROCESSING_EVENT_TYPES.REASSIGNED, eventAt: '2026-12-12T04:00:00Z', metadata: { assigneeId: 1, previousAssigneeId: 27, assignmentKind: 'manual', assigneeGroupKind: 'customer_service' } },
        // Ticket 6002: Unassigned reply on Dec 10, later assigned to CS 1 on Dec 12
        { id: 4, ticketId: 6002, emailId: 7002, actorUserId: 27, eventType: PROCESSING_EVENT_TYPES.REPLY_SENT, eventAt: '2026-12-10T05:00:00Z', metadata: { actorGroupKind: 'support' } },
        { id: 5, ticketId: 6002, emailId: 7002, actorUserId: 9, eventType: PROCESSING_EVENT_TYPES.ASSIGNED, eventAt: '2026-12-12T05:00:00Z', metadata: { assigneeId: 1, previousAssigneeId: null, assignmentKind: 'manual', assigneeGroupKind: 'customer_service' } },
    ];
    const ticketRows = [
        { id: 6001, emailId: 7001, assignedTo: 1, assignedAt: '2026-12-12T04:00:00Z', emailStatus: 'resolved', handlingStatus: 'replied_closed', isReplied: true },
        { id: 6002, emailId: 7002, assignedTo: 1, assignedAt: '2026-12-12T05:00:00Z', emailStatus: 'resolved', handlingStatus: 'replied_closed', isReplied: true },
    ];

    const frozenStats = buildAgentProcessingStats({
        periodStart: '2026-12-01T00:00:00+08:00',
        periodEnd: '2026-12-31T23:59:59.999+08:00',
        userGroupKindByUserId: { 1: 'customer_service', 27: 'support' },
        ticketRows,
        eventRows: baseEvents,
    });
    assert.equal(frozenStats.latestAssignedAtByTicketId.get(6001), undefined);
    assert.equal(frozenStats.latestAssignedAtByTicketId.get(6002), undefined);
    assert.equal(frozenStats.handledEventByTicketId.get(6001).assignedAt, null);
    assert.equal(frozenStats.handledEventByTicketId.get(6002).assignedAt, null);
    assert.equal(frozenStats.assignedTicketCountByUserId['1'] || 0, 0);

    // Saving a terminal status again emits another handling event without reopening.
    const savedAgain = buildAgentProcessingStats({
        userGroupKindByUserId: { 1: 'customer_service', 27: 'support' },
        ticketRows,
        eventRows: [
            ...baseEvents,
            {
                id: 6,
                ticketId: 6001,
                actorUserId: 27,
                eventType: PROCESSING_EVENT_TYPES.HANDLED_INFERRED,
                eventAt: '2026-12-13T01:00:00Z',
                metadata: { source: 'manual_status_sync', handlingStatus: 'replied_closed' },
            },
        ],
    });
    assert.equal(savedAgain.handledEventByTicketId.get(6001).assignedAt, null);
    assert.equal(savedAgain.totals.customerServiceCompletedAssigned, 0);

    // After explicit REOPENED on Dec 13, ticket 6001 becomes pending under CS 1 with Dec 13 assignedAt
    const reopenedStats = buildAgentProcessingStats({
        periodStart: '2026-12-01T00:00:00+08:00',
        periodEnd: '2026-12-31T23:59:59.999+08:00',
        userGroupKindByUserId: { 1: 'customer_service', 27: 'support' },
        ticketRows: [
            { id: 6001, emailId: 7001, assignedTo: 1, assignedAt: '2026-12-12T04:00:00Z', emailStatus: 'assigned', handlingStatus: 'pending_verification', isReplied: false },
        ],
        eventRows: [
            ...baseEvents.slice(0, 3),
            { id: 6, ticketId: 6001, emailId: 7001, actorUserId: 9, eventType: PROCESSING_EVENT_TYPES.REOPENED, eventAt: '2026-12-13T02:00:00Z', metadata: { source: 'ticket_patch' } },
        ],
    });
    assert.equal(reopenedStats.latestAssignedAtByTicketId.get(6001), '2026-12-13T02:00:00Z');
    assert.equal(reopenedStats.pendingAssignedTicketCountByUserId['1'], 1);
});
