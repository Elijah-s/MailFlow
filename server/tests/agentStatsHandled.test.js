const test = require('node:test');
const assert = require('node:assert/strict');

const { buildAgentProcessingStats } = require('../utils/agentProcessingStats');
const { PROCESSING_EVENT_TYPES } = require('../utils/processingEvents');

function buildStats({ ticketRows, eventRows, assignableUserIds = [1, 2, 3] }) {
    return buildAgentProcessingStats({
        ticketRows,
        eventRows,
        assignableUserIds,
        periodStart: '2026-04-01T00:00:00Z',
        periodEnd: '2026-04-30T23:59:59Z',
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

test('每日趋势按最终责任段的指派开始时间和处理时间聚合', () => {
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
    assert.deepEqual(stats.dailyHandled, [
        { date: '2026-04-04', handled: 2 },
    ]);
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
