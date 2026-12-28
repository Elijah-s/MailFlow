const { Op } = require('sequelize');
const {
    Email,
    User,
    EmailTicket,
    EmailTicketAssignment,
    sequelize,
} = require('../models');
const { PROCESSING_EVENT_TYPES, recordProcessingEvents } = require('../utils/processingEvents');
const {
    createInvalidAssigneeError,
    normalizeAssigneeIdInput,
    getEmailAssignmentEligibilityForUser,
} = require('./emailAssignmentEligibility');
const {
    lockAuthorizationStateShared,
} = require('../authorization/personnelAuthorizationService/shared');
const authorizationService = require('../authorization/authorizationService');

function assignmentEventType(previousAssignee, nextAssignee) {
    if (nextAssignee === null) return PROCESSING_EVENT_TYPES.UNASSIGNED;
    return previousAssignee === null || previousAssignee === undefined
        ? PROCESSING_EVENT_TYPES.ASSIGNED
        : PROCESSING_EVENT_TYPES.REASSIGNED;
}

function normalizeNullableUserId(value) {
    if (value === null || value === undefined || value === '') return null;
    const numeric = Number(value);
    return Number.isInteger(numeric) && numeric > 0 ? numeric : null;
}

/**
 * Assign an email and every linked ticket in one transaction.
 *
 * When opening its own transaction, acquires the shared authorization lock
 * before locking the email row so concurrent authorization mutations and
 * email assignments follow a single deadlock-free lock order.
 */
async function assignEmailToAgent({
    emailId,
    agentId,
    actorUserId = null,
    source = 'email_assign',
    markStatusAssigned = false,
    transaction,
    eligibilityChecker = null,
    requiredActorPermissions = [],
    actorPermissionVerifier = null,
} = {}) {
    const nextAssignee = normalizeAssigneeIdInput(agentId, { allowNull: true });
    const ownsTransaction = !transaction;

    const assign = async tx => {
        if (ownsTransaction) {
            await lockAuthorizationStateShared(tx, sequelize);
        }

        if (Array.isArray(requiredActorPermissions) && requiredActorPermissions.length > 0) {
            const verify = actorPermissionVerifier || authorizationService.verifyActorPermissionsInTransaction;
            await verify(actorUserId, requiredActorPermissions, { transaction: tx });
        }

        const email = await Email.findByPk(emailId, {
            transaction: tx,
            lock: tx.LOCK.UPDATE,
        });
        if (!email) return null;

        const tickets = await EmailTicket.findAll({
            where: { emailId: email.id },
            attributes: ['id', 'assignedTo'],
            order: [['id', 'ASC']],
            transaction: tx,
            lock: tx.LOCK.UPDATE,
            raw: true,
        });

        const previousAssignee = normalizeNullableUserId(email.assignedTo);
        const emailChanged = previousAssignee !== nextAssignee;
        const changedTickets = tickets.filter(
            ticket => normalizeNullableUserId(ticket.assignedTo) !== nextAssignee
        );
        const changedTicketIds = changedTickets.map(ticket => ticket.id);

        if (!emailChanged && changedTicketIds.length === 0) {
            return {
                email,
                assignedAt: null,
                updatedTicketIds: [],
                noOp: true,
            };
        }

        let assigneeEligibility = null;
        if (nextAssignee !== null) {
            const checkEligibility = eligibilityChecker || getEmailAssignmentEligibilityForUser;
            assigneeEligibility = await checkEligibility(nextAssignee, { transaction: tx });
            if (!assigneeEligibility?.eligible) {
                throw createInvalidAssigneeError();
            }
        }

        const emailUpdates = { assignedTo: nextAssignee };
        if (markStatusAssigned) {
            emailUpdates.status = nextAssignee === null ? 'pending' : 'assigned';
        }
        await email.update(emailUpdates, { transaction: tx });

        const assignedAt = new Date();
        const eventMetadataBase = {
            source,
            assigneeId: nextAssignee,
            assignmentKind: nextAssignee === null ? 'unassign' : 'manual',
            assigneeGroupKind: assigneeEligibility?.groupKind || null,
            assigneeGroupId: assigneeEligibility?.groupId || null,
        };

        if (changedTicketIds.length > 0) {
            const ticketUpdates = { assignedTo: nextAssignee };
            if (nextAssignee !== null) ticketUpdates.assignedAt = assignedAt;
            await EmailTicket.update(ticketUpdates, {
                where: { id: { [Op.in]: changedTicketIds } },
                transaction: tx,
            });

            if (nextAssignee !== null) {
                await EmailTicketAssignment.bulkCreate(changedTicketIds.map(ticketId => ({
                    ticketId,
                    assigneeId: nextAssignee,
                    assignedByUserId: actorUserId,
                    assignedAt,
                })), { transaction: tx });
            }

            const eventsByAssignee = new Map();
            for (const ticket of changedTickets) {
                const previous = normalizeNullableUserId(ticket.assignedTo);
                if (!eventsByAssignee.has(previous)) eventsByAssignee.set(previous, []);
                eventsByAssignee.get(previous).push(ticket.id);
            }

            for (const [previousAssigneeId, ticketIds] of eventsByAssignee) {
                await recordProcessingEvents({
                    emailId: email.id,
                    ticketIds,
                    actorUserId,
                    eventType: assignmentEventType(previousAssigneeId, nextAssignee),
                    eventAt: assignedAt,
                    metadata: {
                        ...eventMetadataBase,
                        previousAssigneeId,
                    },
                    transaction: tx,
                });
            }
        }

        if (tickets.length === 0 && emailChanged) {
            await recordProcessingEvents({
                emailId: email.id,
                actorUserId,
                eventType: assignmentEventType(previousAssignee, nextAssignee),
                eventAt: assignedAt,
                metadata: {
                    ...eventMetadataBase,
                    previousAssigneeId: previousAssignee,
                },
                transaction: tx,
            });
        }

        return {
            email,
            assignedAt,
            updatedTicketIds: changedTicketIds,
            noOp: false,
        };
    };

    if (transaction) return assign(transaction);
    return sequelize.transaction(assign);
}

async function serializeAssignment(email) {
    const assignee = email.assignedTo == null ? null : await User.findByPk(email.assignedTo, {
        attributes: ['displayName'], raw: true,
    });
    const result = { ...(email.toJSON ? email.toJSON() : email), assignee };
    // The workflow lock joins the account for operational checks only.
    delete result.MailAccount;
    return result;
}

module.exports = {
    serializeAssignment,
    assignEmailToAgent,
};
