const { EmailTicket, EmailProcessingEvent } = require('../models');
const { resolveUserGroupSnapshot } = require('../services/emailAssignmentEligibility');

const PROCESSING_EVENT_TYPES = Object.freeze({
    ASSIGNED: 'assigned',
    REASSIGNED: 'reassigned',
    UNASSIGNED: 'unassigned',
    REPLY_SENT: 'reply_sent',
    FORWARD_SENT: 'forward_sent',
    HANDLED_INFERRED: 'handled_inferred',
    MARKED_SPAM: 'marked_spam',
    CLOSED_DUPLICATE: 'closed_duplicate',
    CLOSED_NO_REPLY: 'closed_no_reply',
    RESTORED_FROM_SPAM: 'restored_from_spam',
    REOPENED: 'reopened',
});

const ASSIGNMENT_EVENT_TYPES = new Set([
    PROCESSING_EVENT_TYPES.ASSIGNED,
    PROCESSING_EVENT_TYPES.REASSIGNED,
    PROCESSING_EVENT_TYPES.UNASSIGNED,
]);

const HANDLING_EVENT_TYPES = new Set([
    PROCESSING_EVENT_TYPES.REPLY_SENT,
    PROCESSING_EVENT_TYPES.FORWARD_SENT,
    PROCESSING_EVENT_TYPES.HANDLED_INFERRED,
    PROCESSING_EVENT_TYPES.MARKED_SPAM,
    PROCESSING_EVENT_TYPES.CLOSED_DUPLICATE,
    PROCESSING_EVENT_TYPES.CLOSED_NO_REPLY,
]);

const RESET_EVENT_TYPES = new Set([
    PROCESSING_EVENT_TYPES.RESTORED_FROM_SPAM,
    PROCESSING_EVENT_TYPES.REOPENED,
]);

function isAssignmentEventType(eventType) {
    return ASSIGNMENT_EVENT_TYPES.has(eventType);
}

function isHandlingEventType(eventType) {
    return HANDLING_EVENT_TYPES.has(eventType);
}

function isResetEventType(eventType) {
    return RESET_EVENT_TYPES.has(eventType);
}

async function enrichEventMetadata({ eventType, actorUserId, metadata, actorGroupKind, actorGroupId, transaction }) {
    if (!isHandlingEventType(eventType)) return metadata;

    const base = metadata && typeof metadata === 'object' ? { ...metadata } : {};
    if (base.actorGroupKind !== undefined) return base;

    if (actorGroupKind !== undefined) {
        return {
            ...base,
            actorGroupKind,
            ...(actorGroupId !== undefined ? { actorGroupId } : {}),
        };
    }

    const numericActorId = Number(actorUserId);
    if (!Number.isInteger(numericActorId) || numericActorId <= 0) {
        return metadata;
    }

    try {
        const snapshot = await resolveUserGroupSnapshot(numericActorId, { transaction });
        if (snapshot?.groupKind) {
            return {
                ...base,
                actorGroupKind: snapshot.groupKind,
                ...(snapshot.groupId ? { actorGroupId: snapshot.groupId } : {}),
            };
        }
    } catch {
        // Keep event recording resilient in tests or minimal contexts without personnel tables.
    }
    return metadata;
}

async function recordProcessingEvents({
    emailId,
    ticketIds = [],
    actorUserId = null,
    actorGroupKind,
    actorGroupId,
    eventType,
    eventAt = new Date(),
    metadata = null,
    transaction,
} = {}) {
    if (!emailId || !eventType) return [];

    const resolvedMetadata = await enrichEventMetadata({
        eventType,
        actorUserId,
        metadata,
        actorGroupKind,
        actorGroupId,
        transaction,
    });

    const uniqueTicketIds = [...new Set((ticketIds || []).map(id => Number(id)).filter(Number.isFinite))];
    const rows = uniqueTicketIds.length > 0
        ? uniqueTicketIds.map(ticketId => ({
            emailId,
            ticketId,
            actorUserId,
            eventType,
            eventAt,
            metadata: resolvedMetadata,
        }))
        : [{
            emailId,
            ticketId: null,
            actorUserId,
            eventType,
            eventAt,
            metadata: resolvedMetadata,
        }];

    return EmailProcessingEvent.bulkCreate(rows, { transaction });
}

async function recordProcessingEventsForEmail({
    emailId,
    actorUserId = null,
    actorGroupKind,
    actorGroupId,
    eventType,
    eventAt = new Date(),
    metadata = null,
    transaction,
} = {}) {
    if (!emailId || !eventType) return [];

    const tickets = await EmailTicket.findAll({
        where: { emailId },
        attributes: ['id'],
        transaction,
        raw: true,
    });

    const ticketIds = tickets.map(ticket => ticket.id);

    return recordProcessingEvents({
        emailId,
        ticketIds,
        actorUserId,
        actorGroupKind,
        actorGroupId,
        eventType,
        eventAt,
        metadata,
        transaction,
    });
}

module.exports = {
    PROCESSING_EVENT_TYPES,
    ASSIGNMENT_EVENT_TYPES,
    HANDLING_EVENT_TYPES,
    RESET_EVENT_TYPES,
    isAssignmentEventType,
    isHandlingEventType,
    isResetEventType,
    recordProcessingEvents,
    recordProcessingEventsForEmail,
};
