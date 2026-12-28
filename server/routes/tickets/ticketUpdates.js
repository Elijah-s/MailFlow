const express = require('express');
const router = express.Router();
const {
    EmailTicket,
    User,
    sequelize,
} = require('../../models');
const { authMiddleware } = require('../../middleware/auth');
const {
    requireBodyFieldPermission,
    requirePermission,
    PERMISSIONS,
} = require('../../middleware/permissions');
const { deriveIsRepliedFromHandlingStatus, isTerminalReplyProcessStatus } = require('../../utils/replyProcessing');
const { PROCESSING_EVENT_TYPES, recordProcessingEvents } = require('../../utils/processingEvents');
const { withLockedEmailWorkflow, manualHandlingEventType } = require('../../utils/manualSpamDecision');
const {
    findTicketWithOperationalEmail,
    sendRouteError,
} = require('./shared');
const { assignEmailToAgent } = require('../../services/emailAssignmentService');

/**
 * PATCH /api/tickets/:id
 * Update ticket (category, priority, status, notes)
 */
router.patch('/tickets/:id', authMiddleware, requirePermission(PERMISSIONS.EMAIL_WRITE), requireBodyFieldPermission('assignedTo', PERMISSIONS.EMAIL_ASSIGN), async (req, res) => {
    try {
        const ticket = await findTicketWithOperationalEmail(req.params.id, {
            emailInclude: { attributes: ['id'] },
        });

        if (!ticket) {
            return res.status(404).json({ error: '工单不存在' });
        }

        const hasAssignedToUpdate = Object.prototype.hasOwnProperty.call(req.body || {}, 'assignedTo')
            && req.body.assignedTo !== undefined;

        const updatedTicket = await withLockedEmailWorkflow(ticket.emailId, async (email, transaction) => {
            const { category, handlingStatus, priority, status, notes, assignedTo } = req.body;
            if (assignedTo !== undefined) {
                await assignEmailToAgent({
                    emailId: email.id,
                    agentId: assignedTo,
                    actorUserId: req.user?.id ?? null,
                    source: 'ticket_patch',
                    transaction,
                });
            }

            const ticket = await EmailTicket.findByPk(req.params.id, {
                transaction, lock: transaction.LOCK.UPDATE,
            });
            if (!ticket) return null;
            const previousStatus = ticket.status;
            const updates = {};
            const now = new Date();

            if (category !== undefined) updates.category = category;
            if (priority !== undefined) updates.priority = priority;
            if (notes !== undefined) updates.notes = notes;

            // Status transitions with timestamps
            if (status !== undefined && status !== ticket.status) {
                updates.status = status;

                if (status === 'in_progress' && !ticket.assignedAt) {
                    updates.assignedAt = now;
                }
                if (status === 'resolved' && !ticket.resolvedAt) {
                    updates.resolvedAt = now;
                    // Calculate resolution time
                    if (ticket.receivedAt) {
                        const minutes = Math.round((now - new Date(ticket.receivedAt)) / 60000);
                        updates.resolutionTime = minutes;
                    }
                }
                if (status === 'closed' && !ticket.closedAt) {
                    updates.closedAt = now;
                }
            }

            // Handling status -> ticket workflow alignment (keep dashboards consistent)
            // - replied_closed / replied_followup => resolved
            // - on_hold => closed (spam/no-action bucket)
            if (handlingStatus !== undefined) {
                if (handlingStatus === 'on_hold') {
                    if (ticket.status !== 'closed') {
                        updates.status = 'closed';
                        if (!ticket.closedAt) updates.closedAt = now;
                    }
                } else if (handlingStatus === 'replied_closed' || handlingStatus === 'replied_followup') {
                    if (ticket.status !== 'resolved' && ticket.status !== 'closed') {
                        updates.status = 'resolved';
                        if (!ticket.resolvedAt) {
                            updates.resolvedAt = now;
                            if (ticket.receivedAt) {
                                const minutes = Math.max(0, Math.round((now - new Date(ticket.receivedAt)) / 60000));
                                updates.resolutionTime = minutes;
                            }
                        }
                    }
                }
            }

            await ticket.update(updates, { transaction });

            if (
                status !== undefined &&
                status !== previousStatus &&
                (status === 'open' || status === 'in_progress') &&
                (previousStatus === 'closed' || previousStatus === 'resolved')
            ) {
                await recordProcessingEvents({
                    emailId: ticket.emailId,
                    ticketIds: [ticket.id],
                    actorUserId: req.user?.id ?? null,
                    eventType: PROCESSING_EVENT_TYPES.REOPENED,
                    eventAt: now,
                    metadata: {
                        previousStatus,
                        nextStatus: status,
                        source: 'ticket_patch',
                    },
                    transaction,
                });
            }

            // Keep Email.category consistent with ticket.category (single source of truth for manual classification)
            if (category !== undefined) {
                await email.update({ category }, { transaction });
            }

            // Keep Email.handlingStatus consistent when edited from ticket center
            if (handlingStatus !== undefined) {
                const emailUpdates = { handlingStatus };

                // If a terminal handling status is set, also mark the email as resolved/replied.
                emailUpdates.isReplied = deriveIsRepliedFromHandlingStatus(handlingStatus);

                if (isTerminalReplyProcessStatus(handlingStatus)) {
                    emailUpdates.status = 'resolved';
                }

                await email.update(emailUpdates, { transaction });
            }

            const handlingEventType = await manualHandlingEventType({ category, handlingStatus }, email.id, transaction, sequelize);
            if (handlingEventType) {
                await recordProcessingEvents({
                    emailId: ticket.emailId,
                    ticketIds: [ticket.id],
                    actorUserId: req.user?.id ?? null,
                    eventType: handlingEventType,
                    eventAt: now,
                    metadata: {
                        source: 'ticket_patch',
                        handlingStatus: email.handlingStatus,
                        category: email.category,
                    },
                    transaction,
                });
            }

            // Reload with associations
            const updatedTicket = await EmailTicket.findByPk(ticket.id, {
                transaction,
                include: [
                    { model: User, as: 'assignee', attributes: ['id', 'displayName'] }
                ]
            });
            return updatedTicket;
        }, {
            acquireSharedAuthzLock: true,
            actorUserId: req.user?.id ?? null,
            requiredPermissions: hasAssignedToUpdate
                ? [PERMISSIONS.EMAIL_WRITE, PERMISSIONS.EMAIL_ASSIGN]
                : [PERMISSIONS.EMAIL_WRITE],
        });
        if (!updatedTicket) return res.status(404).json({ error: '工单不存在' });
        if (process.env.KNOWLEDGE_ENABLED === 'true') {
            try { await require('../../services/replySuggestions/outcome').createOutcomeService().recordClose({ emailId: updatedTicket.emailId, category: updatedTicket.category }); }
            catch (error) { console.error('[Reply suggestions] Ticket outcome failed:', error.message); }
        }

        console.log(`[Tickets API] Updated ticket #${ticket.id}`);
        res.json(updatedTicket);
    } catch (error) {
        console.error('[Tickets API] Update error:', error);
        sendRouteError(res, error, '更新工单失败');
    }
});

module.exports = router;
