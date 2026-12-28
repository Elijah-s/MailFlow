const express = require('express');
const router = express.Router();
const {
    Email,
    MailAccount,
    EmailTicket,
    EmailTicketAssignment,
    sequelize,
} = require('../../models');
const queue=require('../../services/backgroundCommands');
const imapSync = require('../../services/imapSync');
const { authMiddleware } = require('../../middleware/auth');
const {
    requireBodyFieldPermission,
    requirePermission,
    PERMISSIONS,
} = require('../../middleware/permissions');
const { deriveIsRepliedFromHandlingStatus } = require('../../utils/replyProcessing');
const {
    PROCESSING_EVENT_TYPES,
    recordProcessingEvents,
    recordProcessingEventsForEmail,
} = require('../../utils/processingEvents');
const {
    withLockedEmailWorkflow,
    isSpamFolder,
} = require('../../utils/manualSpamDecision');
const {
    resolveCloseEmailWorkflow,
    SPAM_CATEGORY,
} = require('../../utils/closeEmailWorkflow');
const {
    assertMailAccountOperational,
    buildOperationalEmailWhere,
    findOperationalEmailByPk,
    sendLifecycleError,
} = require('../../services/mailAccountLifecycleService');
const {
    requireMutableOperationalEmail,
    recordManualHandlingEventForEmail,
} = require('./shared');
const { assignEmailToAgent, serializeAssignment } = require('../../services/emailAssignmentService');
const { resolveUserGroupSnapshot } = require('../../services/emailAssignmentEligibility');

function appendTicketNote(existing, line) {
    const prev = String(existing || '').trim();
    const next = String(line || '').trim();
    if (!next) return prev || null;
    if (!prev) return next;
    return `${prev}\n\n---\n${next}`;
}

function resolveSpamFolderForAccount(account) {
    const folders = Array.isArray(account?.folders) ? account.folders : [];
    const spamFolder = folders.find((folderName) => isSpamFolder(folderName));
    return spamFolder || '垃圾邮件';
}

// Delete email (local database only, does not delete from email server)
router.delete('/emails/:id', authMiddleware, requirePermission(PERMISSIONS.EMAIL_DELETE), requireMutableOperationalEmail, async (req, res) => {
    try {
        const deleted = await sequelize.transaction(async transaction => {
            await sequelize.query('SELECT pg_advisory_xact_lock(7716, 1)', { transaction });
            const email = await Email.findByPk(req.params.id, { transaction, lock: transaction.LOCK.UPDATE });
            if (!email) return false;
            await email.destroy({ transaction });
            return true;
        });

        if (!deleted) {
            return res.status(404).json({ error: 'Email not found' });
        }

        console.log(`[API] ✅ Deleted email from local database (ID: ${req.params.id})`);
        console.log('[API] Note: Email still exists on the mail server and will be re-synced');

        res.json({
            success: true,
            message: 'Email deleted from local database only'
        });
    } catch {
        console.error('[API] Delete email failed', { code: 'EMAIL_DELETE_FAILED', requestId: require('node:crypto').randomUUID() });
        res.status(500).json({ error: 'Failed to delete email' });
    }
});

// Update email (PATCH - partial update)
router.patch('/emails/:id', authMiddleware, requirePermission(PERMISSIONS.EMAIL_WRITE), requireBodyFieldPermission('assignedTo', PERMISSIONS.EMAIL_ASSIGN), requireMutableOperationalEmail, async (req, res) => {
    try {
        let email = await Email.findByPk(req.params.id);

        if (!email) {
            return res.status(404).json({ error: 'Email not found' });
        }

        const hasAssignedToUpdate = Object.prototype.hasOwnProperty.call(req.body || {}, 'assignedTo')
            && req.body.assignedTo !== undefined;

        const mutation = await withLockedEmailWorkflow(email.id, async (email, transaction) => {
            // Store original values for comparison
            const originalIsRead = email.isRead;
            const originalFolder = email.folder;

            // Update allowed fields
            // NOTE: category/handlingStatus are business fields and should be persisted for consistency
            // across mail center, tickets, and dashboard.
            const allowedUpdates = ['isRead', 'status', 'folder', 'category', 'handlingStatus', 'notes'];
            const updates = {};

            for (const key of allowedUpdates) {
                if (req.body[key] !== undefined) {
                    updates[key] = req.body[key];
                }
            }

            if (Object.prototype.hasOwnProperty.call(updates, 'handlingStatus')) {
                updates.isReplied = deriveIsRepliedFromHandlingStatus(updates.handlingStatus);
            }

            if (req.body.assignedTo !== undefined) {
                const assignment = await assignEmailToAgent({
                    emailId: email.id,
                    agentId: req.body.assignedTo,
                    actorUserId: req.user?.id ?? null,
                    source: 'manual_email_patch',
                    transaction,
                });
                if (assignment) email = assignment.email;
            }

            if (updates.isReplied === false && req.body.status === undefined && email.status === 'resolved') {
                updates.status = email.assignedTo ? 'assigned' : 'pending';
            }

            // Update local database first
            await email.update(updates, { transaction });

            console.log(`[API] ✅ Updated email (ID: ${req.params.id}):`, updates);

            // Sync category to associated tickets to keep "邮件工单" consistent with "邮件中心"
            if (updates.category !== undefined) {
                await EmailTicket.update(
                    { category: updates.category },
                    { where: { emailId: email.id }, transaction }
                );
            }

            if (updates.category !== undefined || Object.prototype.hasOwnProperty.call(updates, 'handlingStatus')) {
                await recordManualHandlingEventForEmail({
                    email,
                    actorUserId: req.user?.id,
                    handlingStatus: updates.handlingStatus,
                    category: updates.category,
                    source: 'manual_email_patch',
                    transaction,
                });
            }

            if (updates.folder !== undefined && isSpamFolder(updates.folder) !== isSpamFolder(originalFolder)) {
                await recordProcessingEventsForEmail({
                    emailId: email.id,
                    actorUserId: req.user?.id ?? null,
                    eventType: isSpamFolder(updates.folder)
                        ? PROCESSING_EVENT_TYPES.MARKED_SPAM
                        : PROCESSING_EVENT_TYPES.RESTORED_FROM_SPAM,
                    eventAt: new Date(),
                    metadata: { source: 'manual_email_patch', folder: updates.folder },
                    transaction,
                });
            }
            if (queue.web()) {
                const ref={id:email.id,accountId:email.accountId};
                if (updates.isRead!==undefined && updates.isRead!==originalIsRead) {
                    await queue.submit('flag',{...ref,folder:originalFolder,read:updates.isRead},req.user.id,null,transaction);
                }
                if (updates.folder!==undefined && updates.folder!==originalFolder) {
                    await queue.submit('move',{...ref,from:originalFolder,to:updates.folder},req.user.id,null,transaction);
                    if (isSpamFolder(originalFolder) && !isSpamFolder(updates.folder)) await queue.submit('preload',ref,req.user.id,null,transaction);
                }
            }
            return { email, updates, originalIsRead, originalFolder };
        }, {
            acquireSharedAuthzLock: true,
            actorUserId: req.user?.id ?? null,
            requiredPermissions: hasAssignedToUpdate
                ? [PERMISSIONS.EMAIL_WRITE, PERMISSIONS.EMAIL_ASSIGN]
                : [PERMISSIONS.EMAIL_WRITE],
        });
        email = mutation.email;
        const { updates, originalIsRead, originalFolder } = mutation;
        if (process.env.KNOWLEDGE_ENABLED === 'true' && (updates.category !== undefined || updates.handlingStatus !== undefined)) {
            try { await require('../../services/replySuggestions/outcome').createOutcomeService().recordClose({ emailId: email.id, category: email.category }); }
            catch (error) { console.error('[Reply suggestions] Category outcome failed:', error.message); }
        }

        // Sync to IMAP server (async, don't wait for completion to not block response)
        // But log any errors

        // Sync isRead change to server
        if (!queue.web() && updates.isRead !== undefined && updates.isRead !== originalIsRead) {
            setImmediate(async () => {
                try {
                    if (updates.isRead) {
                        await imapSync.markAsReadOnServer(email);
                    } else {
                        await imapSync.markAsUnreadOnServer(email);
                    }
                } catch (err) {
                    console.error('[API] Failed to sync read status to server:', err.message);
                }
            });
        }

        // Sync folder change to server
        if (!queue.web() && updates.folder !== undefined && updates.folder !== originalFolder) {
            setImmediate(async () => {
                try {
                    // Note: we need to use original folder as source
                    const emailWithOriginalFolder = { ...email.dataValues, folder: originalFolder };
                    await imapSync.moveEmailOnServer(emailWithOriginalFolder, updates.folder);
                } catch (err) {
                    console.error('[API] Failed to sync move to server:', err.message);
                }
            });
            if (isSpamFolder(originalFolder) && !isSpamFolder(updates.folder)) {
                setImmediate(() => {
                    require('../../services/translationPreloader').processSingleEmail(email).catch(err => {
                        console.error('[API] Failed to trigger translation after spam restore:', err?.message || err);
                    });
                });
            }
        }

        res.json({
            success: true,
            email: await serializeAssignment(email),
        });
    } catch (error) {
        if (error?.status === 400 || error?.status === 401 || error?.status === 403) {
            return res.status(error.status).json({
                code: error.code || (error.status === 400 ? 'BAD_REQUEST' : 'PERMISSION_DENIED'),
                error: error.message,
            });
        }
        console.error('[API] Update email error:', error);
        res.status(500).json({ error: 'Failed to update email' });
    }
});

/**
 * Close an email without sending a reply (e.g. duplicate/no-reply needed),
 * keeping consistency across inbox, tickets, and dashboards.
 *
 * POST /api/emails/:id/close
 * body: {
 *   reason: "duplicate" | "no_reply",
 *   canonicalEmailId?: number,
 *   note?: string,
 *   category?: string,        // spam for spam close, real business category for duplicate close
 *   handlingStatus?: string   // duplicate close must be replied_closed
 * }
 */
router.post('/emails/:id/close', authMiddleware, requirePermission(PERMISSIONS.EMAIL_WRITE), requireMutableOperationalEmail, async (req, res) => {
    try {
        const emailId = Number(req.params.id);
        if (!Number.isFinite(emailId)) {
            return res.status(400).json({ error: 'Invalid email id' });
        }

        const reason = String(req.body?.reason || '').trim();
        const canonicalEmailIdRaw = req.body?.canonicalEmailId;
        const canonicalEmailId = canonicalEmailIdRaw === undefined || canonicalEmailIdRaw === null || canonicalEmailIdRaw === ''
            ? null
            : Number(canonicalEmailIdRaw);
        const note = String(req.body?.note || '').trim();
        const category = req.body?.category ? String(req.body.category).trim() : null;
        const requestedHandlingStatus = req.body?.handlingStatus ? String(req.body.handlingStatus).trim() : null;

        if (reason !== 'duplicate' && reason !== 'no_reply') {
            return res.status(400).json({ error: 'Invalid reason. Use "duplicate" or "no_reply".' });
        }
        if (canonicalEmailId !== null && !Number.isFinite(canonicalEmailId)) {
            return res.status(400).json({ error: 'canonicalEmailId must be a number' });
        }

        const existingEmail = await findOperationalEmailByPk(emailId);
        if (!existingEmail) {
            return res.status(404).json({ error: 'Email not found' });
        }

        const closeResult = await withLockedEmailWorkflow(emailId, async (email, transaction, actorAuth) => {
            const workflow = resolveCloseEmailWorkflow({
                reason,
                category,
                handlingStatus: requestedHandlingStatus,
                existingCategory: email.category,
                existingHandlingStatus: email.handlingStatus,
            });
            if (!workflow.ok) {
                return { error: workflow.error };
            }

            // Update Email to keep inbox + agent views consistent.
            const emailUpdates = {
                isReplied: true,
                handlingStatus: workflow.handlingStatus,
                status: 'resolved',
            };
            if (workflow.category) {
                emailUpdates.category = workflow.category;
            }
            const originalFolder = email.folder;
            if (workflow.shouldMoveToSpam) {
                emailUpdates.folder = resolveSpamFolderForAccount(email.MailAccount);
            }
            await email.update(emailUpdates, { transaction });

            // Update related tickets to keep ticket center consistent.
            const tickets = await EmailTicket.findAll({ where: { emailId: email.id }, transaction, lock: transaction.LOCK.UPDATE });
            const now = new Date();
            const reasonText = reason === 'duplicate' ? '重复邮件' : '无需回复';
            const categoryText = workflow.category ? `，分类=${workflow.category}` : '';
            const canonicalText = canonicalEmailId ? `，关联邮件ID=${canonicalEmailId}` : '';
            const userNoteText = note ? `\n备注：${note}` : '';
            const operatorName = req.user?.displayName || req.user?.username || '未知';
            const auditLine = `[系统结案 by ${operatorName}] ${reasonText}${categoryText}${canonicalText}${userNoteText}`.trim();

            // Get the current user's ID and live lock-verified group snapshot for auto-assign / handling attribution
            const operatorId = req.user?.id;
            const operatorGroup = actorAuth
                ? {
                    groupKind: actorAuth.groupKind,
                    groupId: actorAuth.groupId,
                }
                : await resolveUserGroupSnapshot(operatorId, { transaction });

            for (const ticket of tickets) {
                const updates = {};
                if (ticket.status !== 'closed') updates.status = 'closed';
                if (!ticket.closedAt) updates.closedAt = now;
                // Also update ticket category if provided
                if (workflow.category && ticket.category !== workflow.category) updates.category = workflow.category;
                // Set assignedTo to the operator if not already assigned
                if (!ticket.assignedTo && operatorId) {
                    updates.assignedTo = operatorId;
                    updates.assignedAt = now;
                }
                const nextNotes = appendTicketNote(ticket.notes, auditLine);
                if (nextNotes !== (ticket.notes || null)) updates.notes = nextNotes;
                if (Object.keys(updates).length > 0) {
                    await ticket.update(updates, { transaction });
                }

                // Record assignment event if we just assigned the ticket
                if (updates.assignedTo && operatorId) {
                    await EmailTicketAssignment.create({
                        ticketId: ticket.id,
                        assigneeId: operatorId,
                        assignedByUserId: operatorId,
                        assignedAt: now,
                    }, { transaction });
                    await recordProcessingEvents({
                        emailId: email.id,
                        ticketIds: [ticket.id],
                        actorUserId: operatorId,
                        eventType: PROCESSING_EVENT_TYPES.ASSIGNED,
                        eventAt: now,
                        metadata: {
                            assigneeId: operatorId,
                            previousAssigneeId: null,
                            source: 'close_auto_assign',
                            assignmentKind: 'auto_close',
                            assigneeGroupKind: operatorGroup.groupKind,
                            assigneeGroupId: operatorGroup.groupId,
                        },
                        transaction,
                    });
                }
            }

            const eventType = workflow.category === SPAM_CATEGORY
                ? PROCESSING_EVENT_TYPES.MARKED_SPAM
                : (reason === 'duplicate' ? PROCESSING_EVENT_TYPES.CLOSED_DUPLICATE : PROCESSING_EVENT_TYPES.CLOSED_NO_REPLY);

            await recordProcessingEvents({
                emailId: email.id,
                ticketIds: tickets.map(ticket => ticket.id),
                actorUserId: operatorId || null,
                actorGroupKind: operatorGroup.groupKind,
                actorGroupId: operatorGroup.groupId,
                eventType,
                eventAt: now,
                metadata: {
                    reason,
                    category: workflow.category || null,
                    canonicalEmailId,
                    source: 'close_api',
                },
                transaction,
            });
            if (queue.web() && emailUpdates.folder && emailUpdates.folder!==originalFolder) {
                await queue.submit('move',{id:email.id,accountId:email.accountId,from:originalFolder,to:emailUpdates.folder},req.user.id,null,transaction);
            }
            return { email, tickets, originalFolder, emailUpdates };
        }, {
            acquireSharedAuthzLock: true,
            actorUserId: req.user?.id ?? null,
            requiredPermissions: [PERMISSIONS.EMAIL_WRITE],
        });
        if (closeResult.error) return res.status(400).json({ error: closeResult.error });
        const { email, tickets, originalFolder, emailUpdates } = closeResult;
        if (process.env.KNOWLEDGE_ENABLED === 'true') {
            try { await require('../../services/replySuggestions/outcome').createOutcomeService().recordClose({ emailId: email.id, category: tickets[0]?.category || email.category }); }
            catch (error) { console.error('[Reply suggestions] Close outcome failed:', error.message); }
        }

        if (!queue.web() && emailUpdates.folder && emailUpdates.folder !== originalFolder) {
            setImmediate(async () => {
                try {
                    const emailWithOriginalFolder = { ...email.dataValues, folder: originalFolder };
                    await imapSync.moveEmailOnServer(emailWithOriginalFolder, emailUpdates.folder);
                } catch (err) {
                    console.error('[API] Failed to sync spam close move to server:', err.message);
                }
            });
        }

        res.json({
            success: true,
            email,
            closedTickets: tickets.length,
        });
    } catch (error) {
        if (error?.status === 401 || error?.status === 403) {
            return res.status(error.status).json({
                code: error.code || 'PERMISSION_DENIED',
                error: error.message,
            });
        }
        console.error('[API] Close email error:', error);
        res.status(500).json({ error: error.message || 'Failed to close email' });
    }
});

// Mark all emails in a folder as read
router.post('/emails/mark-all-read', authMiddleware, requirePermission(PERMISSIONS.EMAIL_WRITE), async (req, res) => {
    try {
        const { folder, accountId } = req.body;

        if (!folder) {
            return res.status(400).json({ error: 'Folder is required' });
        }

        // Update all emails in the folder to isRead = true in local database
        const whereClause = { folder };
        if (accountId) {
            const operationalAccount = await MailAccount.findByPk(accountId);
            assertMailAccountOperational(operationalAccount);
            whereClause.accountId = operationalAccount.id;
        }

        const mark=async transaction=>{
            const result=await Email.update({isRead:true},{where:buildOperationalEmailWhere(whereClause),...(transaction?{transaction}:{})});
            if (transaction) await queue.submit('readAll',{accountId:whereClause.accountId,folder},req.user.id,null,transaction);
            return result;
        };
        const [updatedCount] = queue.web() && accountId ? await sequelize.transaction(mark) : await mark();

        console.log(`[API] ✅ Marked ${updatedCount} emails as read in folder: ${folder}`);

        // Sync to IMAP server asynchronously
        if (!queue.web() && accountId) {
            setImmediate(async () => {
                try {
                    const serverCount = await imapSync.markAllAsReadOnServer(accountId, folder);
                    console.log(`[API] ✅ Synced ${serverCount} emails as read to server`);
                } catch (err) {
                    console.error('[API] Failed to sync mark all as read to server:', err.message);
                }
            });
        }

        res.json({
            success: true,
            updatedCount
        });
    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        console.error('[API] Mark all as read error:', error);
        res.status(500).json({ error: 'Failed to mark all as read' });
    }
});
module.exports = router;
