const {
    PROCESSING_EVENT_TYPES,
    isAssignmentEventType,
    isHandlingEventType,
    isResetEventType,
} = require('./processingEvents');
const { isTerminalReplyProcessStatus } = require('./replyProcessing');

function toDateKey(value) {
    if (!value) return null;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return null;
    return date.toISOString().split('T')[0];
}

function normalizeDate(value) {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
}

function sortEvents(a, b) {
    const left = normalizeDate(a.eventAt)?.getTime() || 0;
    const right = normalizeDate(b.eventAt)?.getTime() || 0;
    if (left !== right) return left - right;
    return (Number(a.id) || 0) - (Number(b.id) || 0);
}

function ensureBucket(target, userKey) {
    if (!target[userKey]) target[userKey] = [];
    return target[userKey];
}

function rowLooksCurrentlyHandled(row = {}) {
    return row.isReplied === true ||
        row.isReplied === 'true' ||
        row.isForwarded === true ||
        row.isForwarded === 'true' ||
        isTerminalReplyProcessStatus(row.handlingStatus) ||
        row.emailStatus === 'resolved';
}

function buildAgentProcessingStats({
    ticketRows = [],
    eventRows = [],
    periodStart,
    periodEnd,
    assignableUserIds = [],
} = {}) {
    const assignableSet = new Set((assignableUserIds || []).map(id => Number(id)).filter(Number.isFinite));
    const start = normalizeDate(periodStart);
    const end = normalizeDate(periodEnd);

    const processingStateByTicketId = new Map();
    const eventsByTicketId = new Map();

    const assignedTicketIdsByUserId = {};
    const pendingAssignedTicketIdsByUserId = {};
    const handledTicketIdsByUserId = {};
    const assignedTicketCountByUserId = {};
    const pendingAssignedTicketCountByUserId = {};
    const handledTicketCountByUserId = {};
    const latestAssignedAtByTicketId = new Map();
    const handledEventByTicketId = new Map();

    const dailyAssignedMap = new Map();
    const dailyHandledMap = new Map();

    for (const row of ticketRows || []) {
        const ticketId = Number(row.ticketId ?? row.id);
        if (!Number.isFinite(ticketId)) continue;

        processingStateByTicketId.set(ticketId, {
            ticketId,
            emailId: Number(row.emailId),
            currentAssignee: Number.isFinite(Number(row.assignedTo)) ? Number(row.assignedTo) : null,
            currentAssignedAt: row.assignedAt || null,
            emailStatus: row.emailStatus || null,
            handlingStatus: row.handlingStatus || null,
            isReplied: row.isReplied,
            isForwarded: row.isForwarded,
            finalHandled: null,
        });
    }

    for (const event of eventRows || []) {
        const ticketId = Number(event.ticketId);
        if (!Number.isFinite(ticketId) || !processingStateByTicketId.has(ticketId)) continue;
        if (!eventsByTicketId.has(ticketId)) {
            eventsByTicketId.set(ticketId, []);
        }
        eventsByTicketId.get(ticketId).push(event);
    }

    for (const [ticketId, state] of processingStateByTicketId.entries()) {
        const events = [...(eventsByTicketId.get(ticketId) || [])].sort(sortEvents);
        let currentAssignee = state.currentAssignee;
        let currentAssignedAt = state.currentAssignedAt;
        let finalHandled = null;

        for (const event of events) {
            const eventAt = normalizeDate(event.eventAt);
            if (!eventAt || (end && eventAt > end)) continue;

            if (isAssignmentEventType(event.eventType)) {
                if (event.eventType === PROCESSING_EVENT_TYPES.UNASSIGNED) {
                    currentAssignee = null;
                    currentAssignedAt = event.eventAt;
                } else {
                    const nextAssignee = Number(event.metadata?.assigneeId);
                    currentAssignee = Number.isFinite(nextAssignee) ? nextAssignee : null;
                    currentAssignedAt = event.eventAt;
                }
                latestAssignedAtByTicketId.set(ticketId, event.eventAt);
                continue;
            }

            if (isResetEventType(event.eventType)) {
                if (
                    event.eventType === PROCESSING_EVENT_TYPES.RESTORED_FROM_SPAM &&
                    finalHandled &&
                    rowLooksCurrentlyHandled(state)
                ) {
                    continue;
                }
                finalHandled = null;
                if (currentAssignee !== null) {
                    currentAssignedAt = event.eventAt;
                    latestAssignedAtByTicketId.set(ticketId, event.eventAt);
                }
                continue;
            }

            if (isHandlingEventType(event.eventType)) {
                const actorUserId = Number.isFinite(Number(event.actorUserId)) ? Number(event.actorUserId) : null;
                finalHandled = {
                    actorUserId,
                    eventType: event.eventType,
                    handledAt: event.eventAt,
                    assignedAt: currentAssignedAt || event.eventAt,
                };
            }
        }

        processingStateByTicketId.set(ticketId, {
            ...state,
            currentAssignee,
            currentAssignedAt,
            finalHandled,
        });
    }

    for (const [ticketId, state] of processingStateByTicketId.entries()) {
        const finalHandled = state.finalHandled;
        if (finalHandled && Number.isFinite(finalHandled.actorUserId)) {
            const handledUserKey = String(finalHandled.actorUserId);
            ensureBucket(handledTicketIdsByUserId, handledUserKey).push(ticketId);
            handledEventByTicketId.set(ticketId, {
                actorUserId: finalHandled.actorUserId,
                eventAt: finalHandled.handledAt,
                eventType: finalHandled.eventType,
            });

            const handledDateKey = toDateKey(finalHandled.handledAt);
            if (handledDateKey && (!start || normalizeDate(finalHandled.handledAt) >= start)) {
                dailyHandledMap.set(handledDateKey, (dailyHandledMap.get(handledDateKey) || 0) + 1);
            }

            if (assignableSet.has(finalHandled.actorUserId)) {
                ensureBucket(assignedTicketIdsByUserId, handledUserKey).push(ticketId);
                const assignedDateKey = toDateKey(finalHandled.assignedAt);
                if (assignedDateKey && (!start || normalizeDate(finalHandled.assignedAt) >= start)) {
                    dailyAssignedMap.set(assignedDateKey, (dailyAssignedMap.get(assignedDateKey) || 0) + 1);
                }
            }
            continue;
        }

        if (Number.isFinite(state.currentAssignee) && assignableSet.has(Number(state.currentAssignee))) {
            const assignedUserKey = String(state.currentAssignee);
            ensureBucket(assignedTicketIdsByUserId, assignedUserKey).push(ticketId);
            ensureBucket(pendingAssignedTicketIdsByUserId, assignedUserKey).push(ticketId);

            const assignedDateKey = toDateKey(state.currentAssignedAt);
            if (assignedDateKey && (!start || normalizeDate(state.currentAssignedAt) >= start)) {
                dailyAssignedMap.set(assignedDateKey, (dailyAssignedMap.get(assignedDateKey) || 0) + 1);
            }
        }
    }

    for (const [userId, ticketIds] of Object.entries(assignedTicketIdsByUserId)) {
        assignedTicketCountByUserId[userId] = ticketIds.length;
    }

    for (const [userId, ticketIds] of Object.entries(pendingAssignedTicketIdsByUserId)) {
        pendingAssignedTicketCountByUserId[userId] = ticketIds.length;
    }

    for (const [userId, ticketIds] of Object.entries(handledTicketIdsByUserId)) {
        handledTicketCountByUserId[userId] = ticketIds.length;
    }

    const dailyAssigned = Array.from(dailyAssignedMap.entries())
        .map(([date, assigned]) => ({ date, assigned }))
        .sort((a, b) => new Date(a.date) - new Date(b.date));

    const dailyHandled = Array.from(dailyHandledMap.entries())
        .map(([date, handled]) => ({ date, handled }))
        .sort((a, b) => new Date(a.date) - new Date(b.date));

    return {
        assignedTicketIdsByUserId,
        pendingAssignedTicketIdsByUserId,
        handledTicketIdsByUserId,
        assignedTicketCountByUserId,
        pendingAssignedTicketCountByUserId,
        handledTicketCountByUserId,
        handledEventByTicketId,
        latestAssignedAtByTicketId,
        dailyAssigned,
        dailyHandled,
    };
}

module.exports = {
    toDateKey,
    rowLooksCurrentlyHandled,
    buildAgentProcessingStats,
};
