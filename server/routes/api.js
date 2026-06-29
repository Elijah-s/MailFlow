const express = require('express');
const { Email, MailAccount, User, EmailTicket, EmailTicketAssignment, DraftReply, AutoReplyApprovalTask, sequelize } = require('../models');
const { Op } = require('sequelize');
const imapSync = require('../services/imapSync');

const imapIdleService = require('../services/imapIdleService');
const { authMiddleware } = require('../middleware/auth');
const { requirePermission, PERMISSIONS } = require('../middleware/permissions');
const { assertSafeHost, getSafeAllowLoopback } = require('../utils/ssrfGuard');
const { buildReplyProcessWhere, deriveIsRepliedFromHandlingStatus, isTerminalReplyProcessStatus } = require('../utils/replyProcessing');
const { resolveWorkflowSearchDateRange } = require('../utils/workflowCutover');
const { PROCESSING_EVENT_TYPES, recordProcessingEvents } = require('../utils/processingEvents');
const { buildIncomingDirectionWhere, shouldRestrictSearchToIncoming } = require('../utils/emailSearchScope');
const { buildManualOutgoingRecipientFields } = require('../utils/outgoingRecipients');
const { resolveCloseEmailWorkflow, SPAM_CATEGORY } = require('../utils/closeEmailWorkflow');
const { sendReplyAndPersist } = require('../services/replyService');
const { getEmailThread } = require('../services/emailThreadService');
const {
    DISABLED_REASONS,
    getSenderNoteResponse,
    upsertSenderNoteForEmail,
} = require('../services/senderNoteService');
const {
    loadAnnouncement,
    saveAnnouncement,
} = require('../services/announcementConfig');
const {
    buildAccountExternalCode,
    buildApiKeyPrefix,
    deriveExternalCodeFromEmail,
    getLegacyExternalCodeByAccountId,
    normalizeExternalCode,
} = require('../utils/externalAccounts');
const fs = require('fs');
const path = require('path');
const router = express.Router();

const UPLOADS_DIR = path.join(__dirname, '../uploads');

const EMAIL_LIST_ATTRIBUTES = [
    'id',
    'messageId',
    'accountId',
    'folder',
    'from',
    'fromName',
    'subject',
    'preview',
    'receivedAt',
    'isRead',
    'hasAttachment',
    'status',
    'direction',
    'category',
    'assignedTo',
    'isReplied',
    'handlingStatus',
    'isForwarded',
    'disputeInfo',
    'notes',
    'createdAt',
    'updatedAt',
];

async function buildAccountExternalCodeMetadata(accounts) {
    const { ExternalApiKey, ExternalApiLog } = require('../models');

    return Promise.all(accounts.map(async (account) => {
        const legacyExternalCode = getLegacyExternalCodeByAccountId(account.id);
        const [apiKeyCount, apiLogCount] = await Promise.all([
            ExternalApiKey.count({ where: { accountId: account.id } }),
            ExternalApiLog.count({ where: { accountId: account.id } }),
        ]);

        const externalCodeLocked = Boolean(legacyExternalCode) || apiKeyCount > 0 || apiLogCount > 0;

        return {
            ...account.toJSON(),
            externalCode: account.externalCode || legacyExternalCode || deriveExternalCodeFromEmail(account.email),
            externalCodeLocked,
            externalCodeLegacy: Boolean(legacyExternalCode),
        };
    }));
}

function appendTicketNote(existing, line) {
    const prev = String(existing || '').trim();
    const next = String(line || '').trim();
    if (!next) return prev || null;
    if (!prev) return next;
    return `${prev}\n\n---\n${next}`;
}

function getUploadsFilenameFromPath(value) {
    const input = String(value || '');
    const match = input.match(/\/(?:api\/)?uploads\/([^?#]+)/);
    return match?.[1] ? path.basename(decodeURIComponent(match[1])) : null;
}

function serializeEmailWithAttachmentCacheStatus(emailInstance) {
    const email = emailInstance?.toJSON ? emailInstance.toJSON() : emailInstance;
    const attachments = Array.isArray(email?.attachments) ? email.attachments : [];

    const enriched = attachments.map((att) => {
        const filename = getUploadsFilenameFromPath(att?.path);
        const cached = filename ? fs.existsSync(path.join(UPLOADS_DIR, filename)) : false;
        return { ...att, cached };
    });

    const presentCount = enriched.filter((att) => att?.cached).length;
    const totalCount = enriched.length;
    const missingCount = totalCount - presentCount;
    const cachedAll = totalCount > 0 && missingCount === 0;
    const needsFetch = Boolean(email?.hasAttachment) && !cachedAll;

    return {
        ...email,
        attachments: enriched,
        attachmentsCached: cachedAll,
        attachmentsPresentCount: presentCount,
        attachmentsMissingCount: missingCount,
        attachmentsTotalCount: totalCount,
        attachmentsNeedsFetch: needsFetch,
    };
}

function resolveSpamFolderForAccount(account) {
    const folders = Array.isArray(account?.folders) ? account.folders : [];
    const spamFolder = folders.find((folderName) => {
        const lower = String(folderName || '').toLowerCase();
        return lower.includes('spam') || lower.includes('junk') || lower.includes('垃圾');
    });
    return spamFolder || '垃圾邮件';
}

async function recordManualHandlingEventForEmail({
    email,
    actorUserId,
    handlingStatus,
    category,
    source,
} = {}) {
    if (!email?.id || !isTerminalReplyProcessStatus(handlingStatus)) return [];

    const tickets = await EmailTicket.findAll({
        where: { emailId: email.id },
        attributes: ['id'],
        raw: true,
    });
    const ticketIds = tickets.map(ticket => Number(ticket.id)).filter(Number.isFinite);
    if (ticketIds.length === 0) return [];

    return recordProcessingEvents({
        emailId: email.id,
        ticketIds,
        actorUserId: Number.isFinite(Number(actorUserId)) ? Number(actorUserId) : null,
        eventType: PROCESSING_EVENT_TYPES.HANDLED_INFERRED,
        eventAt: new Date(),
        metadata: {
            source,
            handlingStatus,
            category: category ?? email.category ?? null,
        },
    });
}

/**
 * Strip HTML tags and decode common HTML entities for preview text
 * @param {string} html - Raw HTML string
 * @returns {string} Plain text without HTML tags
 */
function stripHtmlTags(html) {
    if (!html) return '';
    return html
        .replace(/<[^>]*>/g, ' ')  // Remove HTML tags
        .replace(/&nbsp;/g, ' ')   // Common HTML entities
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/\s+/g, ' ')      // Normalize whitespace
        .trim();
}

async function getLatestAutoReplyV3DraftSummary(emailId) {
    return DraftReply.findOne({
        where: {
            emailId,
            status: 'pending',
            triggerType: 'auto_reply_v3',
        },
        attributes: ['id', 'status', 'subject', 'updatedAt', 'error', 'triggerType'],
        order: [['updatedAt', 'DESC'], ['id', 'DESC']],
    });
}

async function getLatestAutoReplyV3ApprovalSummary(emailId) {
    return AutoReplyApprovalTask.findOne({
        where: {
            emailId,
            status: { [Op.in]: ['pending', 'sending', 'error'] },
        },
        attributes: ['id', 'status', 'draftReplyId', 'updatedAt'],
        order: [['updatedAt', 'DESC'], ['id', 'DESC']],
    });
}

async function getLatestLegacyDraftSummary(emailId) {
    return DraftReply.findOne({
        where: {
            emailId,
            status: { [Op.in]: ['pending', 'approved', 'edited_approved', 'error'] },
            triggerType: { [Op.ne]: 'auto_reply_v3' },
        },
        attributes: ['id', 'status', 'subject', 'updatedAt', 'error', 'triggerType'],
        order: [['updatedAt', 'DESC'], ['id', 'DESC']],
    });
}

// Search emails with various filters
router.get('/emails/search', authMiddleware, async (req, res) => {
    try {
        const {
            q,           // General search query (searches subject, from, fromName, to, cc, bcc, body, preview, notes)
            subject,     // Search in subject only
            from,        // Search in sender email or name
            to,          // Search in recipient
            hasAttachment, // Filter by attachment
            isRead,      // Filter by read status
            folder,      // Filter by folder
            accountId,   // Filter by account
            dateFrom,    // Date range start
            dateTo,      // Date range end
            limit = 50,  // Max results
            assignedTo,  // Filter by assigned agent
            isReplied,   // Filter by replied status
            handlingStatus, // Filter by handling status
        } = req.query;

        const where = {};
        const conditions = [];

        // General search query - searches multiple fields
        if (q && q.trim()) {
            const searchTerm = `%${q.trim()}%`;
            conditions.push({
                [Op.or]: [
                    { subject: { [Op.iLike]: searchTerm } },
                    { from: { [Op.iLike]: searchTerm } },
                    { fromName: { [Op.iLike]: searchTerm } },
                    { to: { [Op.iLike]: searchTerm } },
                    { body: { [Op.iLike]: searchTerm } },
                    { preview: { [Op.iLike]: searchTerm } },
                    { cc:    { [Op.iLike]: searchTerm } },
                    { bcc:   { [Op.iLike]: searchTerm } },
                    { notes: { [Op.iLike]: searchTerm } },
                ]
            });
        }

        // Subject-specific search
        if (subject && subject.trim()) {
            conditions.push({ subject: { [Op.iLike]: `%${subject.trim()}%` } });
        }

        // Sender search
        if (from && from.trim()) {
            const fromTerm = `%${from.trim()}%`;
            conditions.push({
                [Op.or]: [
                    { from: { [Op.iLike]: fromTerm } },
                    { fromName: { [Op.iLike]: fromTerm } },
                ]
            });
        }

        // Recipient search
        if (to && to.trim()) {
            conditions.push({ to: { [Op.iLike]: `%${to.trim()}%` } });
        }

        // Attachment filter
        if (hasAttachment !== undefined) {
            where.hasAttachment = hasAttachment === 'true' || hasAttachment === true;
        }

        // Read status filter
        if (isRead !== undefined) {
            where.isRead = isRead === 'true' || isRead === true;
        }

        // Folder filter
        if (folder && folder.trim()) {
            where.folder = folder.trim();
        }

        // Account filter
        if (accountId) {
            where.accountId = parseInt(accountId);
        }

        const normalizedLimit = Math.min(Math.max(1, parseInt(limit, 10) || 100), 1000);
        const normalizedOffset = Math.max(0, parseInt(req.query.offset, 10) || 0);
        const hasWorkflowFilters = isReplied !== undefined || Boolean(handlingStatus && handlingStatus.trim()) || Boolean(assignedTo);
        const workflowDateRange = resolveWorkflowSearchDateRange({
            dateFrom,
            dateTo,
            hasWorkflowFilters,
            cutoverDateValue: process.env.WORKLOAD_STATS_CUTOVER_DATE,
        });

        if (shouldRestrictSearchToIncoming({ folder, hasWorkflowFilters })) {
            where.direction = buildIncomingDirectionWhere(Op);
        }

        if (workflowDateRange.emptyResult) {
            return res.json({
                results: [],
                count: 0,
                limit: normalizedLimit,
                offset: normalizedOffset,
                query: { q, subject, from, to, hasAttachment, isRead, folder, accountId, dateFrom, dateTo, assignedTo, isReplied, handlingStatus }
            });
        }

        // Date range filter
        if (workflowDateRange.effectiveDateFrom || workflowDateRange.effectiveDateTo) {
            where.receivedAt = {};
            if (workflowDateRange.effectiveDateFrom) {
                where.receivedAt[Op.gte] = workflowDateRange.effectiveDateFrom;
            }
            if (workflowDateRange.effectiveDateTo) {
                where.receivedAt[Op.lte] = workflowDateRange.effectiveDateTo;
            }
        }

        // Reply/process status filter
        if (isReplied !== undefined) {
            conditions.push(
                buildReplyProcessWhere({
                    handled: isReplied === 'true' || isReplied === true,
                    Op,
                })
            );
        }

        // Handling status filter
        if (handlingStatus && handlingStatus.trim()) {
            where.handlingStatus = handlingStatus.trim();
        }

        // Assigned to filter
        if (assignedTo) {
            if (assignedTo === 'unassigned') {
                where.assignedTo = null;
            } else {
                const agentId = parseInt(assignedTo);
                if (Number.isFinite(agentId)) {
                    where.assignedTo = agentId;
                }
            }
        }

        // Combine all conditions
        if (conditions.length > 0) {
            where[Op.and] = [...(where[Op.and] || []), ...conditions];
        }

        const { count, rows } = await Email.findAndCountAll({
            where,
            include: [
                {
                    model: MailAccount,
                    attributes: ['email'],
                },
                {
                    model: User,
                    as: 'assignee',
                    attributes: ['displayName'],
                },
            ],
            order: [['receivedAt', 'DESC']],
            limit: normalizedLimit,
            offset: normalizedOffset,
        });

        res.json({
            results: rows,
            count,
            limit: normalizedLimit,
            offset: normalizedOffset,
            query: { q, subject, from, to, hasAttachment, isRead, folder, accountId, dateFrom, dateTo, assignedTo, isReplied, handlingStatus }
        });
    } catch (error) {
        console.error('[API] Search emails error:', error);
        res.status(500).json({ error: 'Search failed' });
    }
});

// Get emails assigned to current user (My Tasks for agents) - Pending only
router.get('/emails/my-tasks', authMiddleware, async (req, res) => {
    try {
        const userId = req.user.id;

        const emails = await Email.findAll({
            where: {
                assignedTo: userId,
                status: { [Op.ne]: 'resolved' },
                isReplied: false  // Only pending (not replied) emails
            },
            include: [
                {
                    model: MailAccount,
                    attributes: ['email', 'externalCode'],
                },
            ],
            order: [
                ['isRead', 'ASC'],      // 未读优先
                ['receivedAt', 'DESC']  // 时间倒序
            ],
            limit: 100
        });

        console.log(`[API] My tasks (pending): ${emails.length} emails for user ${userId}`);

        res.json(emails);
    } catch (error) {
        console.error('[API] Get my tasks error:', error);
        res.status(500).json({ error: 'Failed to get assigned emails' });
    }
});

// Get processed emails assigned to current user (My Processed for agents)
router.get('/emails/my-processed', authMiddleware, async (req, res) => {
    try {
        const userId = req.user.id;

        const emails = await Email.findAll({
            where: {
                assignedTo: userId,
                isReplied: true  // Only processed (replied) emails
            },
            include: [
                {
                    model: MailAccount,
                    attributes: ['email', 'externalCode'],
                },
            ],
            order: [
                ['receivedAt', 'DESC']  // 时间倒序
            ],
            limit: 100
        });

        console.log(`[API] My processed: ${emails.length} emails for user ${userId}`);

        res.json(emails);
    } catch (error) {
        console.error('[API] Get my processed error:', error);
        res.status(500).json({ error: 'Failed to get processed emails' });
    }
});

// Get all emails for a specific account and folder
router.get('/emails', authMiddleware, async (req, res) => {
    try {
        const { accountId, folder, limit, offset } = req.query;

        const parseIntSafe = (value, defaultValue) => {
            if (value === undefined || value === null || value === '') return defaultValue;
            const parsed = Number.parseInt(String(value), 10);
            return Number.isFinite(parsed) ? parsed : defaultValue;
        };

        const clamp = (value, min, max) => Math.min(Math.max(value, min), max);
        const requestedLimit = parseIntSafe(limit, 100);
        const requestedOffset = parseIntSafe(offset, 0);
        const effectiveLimit = clamp(requestedLimit, 1, 1000);
        const effectiveOffset = Math.max(0, requestedOffset);

        const where = {};
        if (accountId) where.accountId = parseIntSafe(accountId, accountId);
        if (folder) where.folder = folder;

        // Exclude outgoing emails from inbox and other folders
        // Only show outgoing emails in "已发送" folder
        if (folder !== '已发送') {
            where.direction = { [Op.or]: [null, 'incoming'] };
        }

        const [count, emails] = await Promise.all([
            Email.count({ where }),
            Email.findAll({
                where,
                attributes: EMAIL_LIST_ATTRIBUTES,
                include: [
                    {
                        model: MailAccount,
                        attributes: ['email'],
                    },
                    {
                        model: User,
                        as: 'assignee',
                        attributes: ['displayName'],
                    },
                ],
                order: [['receivedAt', 'DESC']],
                limit: effectiveLimit,
                offset: effectiveOffset,
            }),
        ]);

        res.json({
            results: emails,
            count,
            limit: effectiveLimit,
            offset: effectiveOffset,
        });
    } catch (error) {
        console.error('[API] Get emails error:', error);
        res.status(500).json({ error: 'Failed to fetch emails' });
    }
});

// Get email conversation thread by RFC headers and local reply relation (two-round expansion)
router.get('/emails/:id/thread', authMiddleware, async (req, res) => {
    try {
        const thread = await getEmailThread(req.params.id);
        if (!thread) {
            return res.status(404).json({ error: 'Email not found' });
        }

        res.json({
            emailId: thread.seed.id,
            count: thread.emails.length,
            results: thread.emails.map(serializeEmailWithAttachmentCacheStatus),
        });
    } catch (error) {
        console.error('[API] Get email thread error:', error);
        res.status(500).json({ error: 'Failed to fetch email thread' });
    }
});

// Get sender-level customer note and read-only historical per-email notes
router.get('/emails/:id/sender-note', authMiddleware, async (req, res) => {
    try {
        const response = await getSenderNoteResponse(req.params.id);
        if (!response) {
            return res.status(404).json({ error: 'Email not found' });
        }
        res.json(response);
    } catch (error) {
        console.error('[API] Get sender note error:', error);
        res.status(500).json({ error: 'Failed to fetch sender note' });
    }
});

// Upsert sender-level customer note; existing per-email Email.notes remains unchanged
router.put('/emails/:id/sender-note', authMiddleware, requirePermission(PERMISSIONS.EMAIL_WRITE), async (req, res) => {
    try {
        const saved = await upsertSenderNoteForEmail(req.params.id, req.body?.note, req.user?.id);
        if (!saved) {
            return res.status(404).json({ error: 'Email not found' });
        }

        const response = await getSenderNoteResponse(req.params.id);
        res.json({
            success: true,
            senderNote: response.senderNote,
            data: response,
        });
    } catch (error) {
        if (error?.code === DISABLED_REASONS.UNRESOLVED_CUSTOMER_EMAIL) {
            return res.status(400).json({
                error: 'Unable to resolve customer email',
                disabledReason: DISABLED_REASONS.UNRESOLVED_CUSTOMER_EMAIL,
            });
        }
        console.error('[API] Upsert sender note error:', error);
        res.status(500).json({ error: 'Failed to save sender note' });
    }
});

// Get single email by ID
router.get('/emails/:id', authMiddleware, async (req, res) => {
    try {
        const email = await Email.findByPk(req.params.id, {
            include: [
                {
                    model: MailAccount,
                    attributes: ['email'],
                },
                {
                    model: User,
                    as: 'assignee',
                    attributes: ['displayName'],
                },
            ],
        });

        if (!email) {
            return res.status(404).json({ error: 'Email not found' });
        }

        // Some IMAP servers/timeouts may result in header-only inserts (empty body/htmlBody).
        // IMPORTANT: never block this HTTP request on IMAP; enqueue backfill asynchronously to avoid UI "infinite loading".
        if (!String(email.body || '').trim() && !String(email.htmlBody || '').trim()) {
            try {
                imapSync.queueBodyFetch(email.id, { reason: 'api_get_email', source: 'api' });
            } catch (err) {
                console.warn('[API] Enqueue email body backfill failed:', err.message);
            }
        }

        // Mark as read
        if (!email.isRead) {
            await email.update({ isRead: true });
        }

        const [latestDraft, latestApprovalTask, latestLegacyDraft] = await Promise.all([
            getLatestAutoReplyV3DraftSummary(email.id),
            getLatestAutoReplyV3ApprovalSummary(email.id),
            getLatestLegacyDraftSummary(email.id),
        ]);
        const hasV3Task = Boolean(latestDraft || latestApprovalTask);
        res.json({
            ...serializeEmailWithAttachmentCacheStatus(email),
            hasDraft: hasV3Task,
            draftStatus: latestApprovalTask?.status || latestDraft?.status || null,
            draftReplyId: latestDraft?.id || latestApprovalTask?.draftReplyId || null,
            draftSubject: latestDraft?.subject || null,
            draftError: latestDraft?.error || null,
            autoReplyV3ApprovalTaskId: latestApprovalTask?.id || null,
            legacyDraftStatus: latestLegacyDraft?.status || null,
            legacyDraftReplyId: latestLegacyDraft?.id || null,
        });
    } catch (error) {
        console.error('[API] Get email error:', error);
        res.status(500).json({ error: 'Failed to fetch email' });
    }
});

// Get same-sender emails within 24h window
router.get('/emails/:id/same-sender', authMiddleware, async (req, res) => {
    try {
        const email = await Email.findByPk(req.params.id, {
            attributes: ['id', 'from', 'receivedAt', 'accountId'],
        });
        if (!email) {
            return res.status(404).json({ error: 'Email not found' });
        }

        const windowMs = 24 * 60 * 60 * 1000;
        const receivedAt = new Date(email.receivedAt);
        const windowStart = new Date(receivedAt.getTime() - windowMs);
        const windowEnd = new Date(receivedAt.getTime() + windowMs);

        const others = await Email.findAll({
            where: {
                id: { [Op.ne]: email.id },
                direction: 'incoming',
                accountId: email.accountId,
                receivedAt: { [Op.between]: [windowStart, windowEnd] },
                [Op.and]: [
                    sequelize.where(
                        sequelize.fn('lower', sequelize.col('from')),
                        String(email.from || '').trim().toLowerCase()
                    ),
                    buildReplyProcessWhere({ handled: false, Op }),
                ],
            },
            attributes: ['id', 'subject', 'receivedAt', 'handlingStatus', 'isReplied'],
            order: [['receivedAt', 'DESC']],
            limit: 20,
        });

        res.json({ count: others.length, emails: others });
    } catch (error) {
        console.error('[API] Same-sender query error:', error);
        res.status(500).json({ error: 'Failed to query same-sender emails' });
    }
});

// Fetch attachments for a single email from source mailbox (without full resync)
router.post('/emails/:id/fetch-attachments', authMiddleware, requirePermission(PERMISSIONS.EMAIL_WRITE), async (req, res) => {
    try {
        const force = Boolean(req.body?.force);
        const email = await Email.findByPk(req.params.id, {
            include: [
                { model: MailAccount, attributes: ['email'] },
                { model: User, as: 'assignee', attributes: ['displayName'] },
            ],
        });

        if (!email) {
            return res.status(404).json({ error: 'Email not found' });
        }

        const result = await imapSync.fetchAttachmentsForEmail(email, { force });
        res.json({ success: true, ...result, email: serializeEmailWithAttachmentCacheStatus(email) });
    } catch (error) {
        console.error('[API] Fetch attachments error:', error);
        res.status(500).json({ error: error.message || 'Failed to fetch attachments' });
    }
});

// Assign email to agent (超级管理员 + 支持组)
router.post('/emails/:id/assign', authMiddleware, requirePermission(PERMISSIONS.EMAIL_ASSIGN), async (req, res) => {
    try {
        const { agentId } = req.body;
        const email = await Email.findByPk(req.params.id);

        if (!email) {
            return res.status(404).json({ error: 'Email not found' });
        }

        await email.update({
            assignedTo: agentId,
            status: 'assigned',
        });

        // Sync assignment to associated tickets + record assignment events
        const tickets = await EmailTicket.findAll({
            where: { emailId: email.id },
            attributes: ['id', 'assignedTo'],
            raw: true,
        });

        const assignedAt = new Date();
        const updatedTickets = tickets.filter(t => t.assignedTo !== agentId);
        const toUpdateIds = updatedTickets.map(t => t.id);

        if (toUpdateIds.length > 0) {
            await EmailTicket.update(
                { assignedTo: agentId, assignedAt },
                { where: { id: { [Op.in]: toUpdateIds } } }
            );
        }

        if (toUpdateIds.length > 0 && agentId !== null && agentId !== undefined) {
            try {
                await EmailTicketAssignment.bulkCreate(
                    toUpdateIds.map(ticketId => ({
                        ticketId,
                        assigneeId: agentId,
                        assignedByUserId: null,
                        assignedAt,
                    }))
                );
                const assignedTicketIds = updatedTickets.filter(ticket => !ticket.assignedTo).map(ticket => ticket.id);
                const reassignedTicketIds = updatedTickets.filter(ticket => ticket.assignedTo).map(ticket => ticket.id);

                if (assignedTicketIds.length > 0) {
                    await recordProcessingEvents({
                        emailId: email.id,
                        ticketIds: assignedTicketIds,
                        actorUserId: req.user?.id ?? null,
                        eventType: PROCESSING_EVENT_TYPES.ASSIGNED,
                        eventAt: assignedAt,
                        metadata: {
                            assigneeId: agentId,
                            source: 'email_assign',
                        },
                    });
                }

                if (reassignedTicketIds.length > 0) {
                    await recordProcessingEvents({
                        emailId: email.id,
                        ticketIds: reassignedTicketIds,
                        actorUserId: req.user?.id ?? null,
                        eventType: PROCESSING_EVENT_TYPES.REASSIGNED,
                        eventAt: assignedAt,
                        metadata: {
                            assigneeId: agentId,
                            source: 'email_assign',
                        },
                    });
                }
            } catch (err) {
                console.error('[API] Failed to record assignment events:', err);
            }
        }

        if (toUpdateIds.length > 0 && (agentId === null || agentId === undefined)) {
            try {
                await recordProcessingEvents({
                    emailId: email.id,
                    ticketIds: toUpdateIds,
                    actorUserId: req.user?.id ?? null,
                    eventType: PROCESSING_EVENT_TYPES.UNASSIGNED,
                    eventAt: assignedAt,
                    metadata: {
                        source: 'email_assign',
                    },
                });
            } catch (err) {
                console.error('[API] Failed to record unassign events:', err);
            }
        }

        console.log(`[API] Synced assignment to tickets for email #${email.id} (tickets updated: ${toUpdateIds.length})`);

        res.json({ success: true, email });
    } catch (error) {
        console.error('[API] Assign email error:', error);
        res.status(500).json({ error: 'Failed to assign email' });
    }
});

// Sync email category and status to associated tickets
router.post('/emails/:id/sync-to-tickets', authMiddleware, requirePermission(PERMISSIONS.EMAIL_WRITE), async (req, res) => {
    try {
        const { category, status } = req.body;
        const email = await Email.findByPk(req.params.id);

        if (!email) {
            return res.status(404).json({ error: 'Email not found' });
        }

        // First, update the Email record itself to persist the values
        const emailUpdateData = {};
        if (category !== undefined) emailUpdateData.category = category;
        if (status !== undefined) emailUpdateData.handlingStatus = status;
        if (status !== undefined) emailUpdateData.isReplied = deriveIsRepliedFromHandlingStatus(status);

        // If a terminal handling status is set, also mark the email as resolved/replied
        if (isTerminalReplyProcessStatus(status)) {
            emailUpdateData.status = 'resolved';
        }

        if (Object.keys(emailUpdateData).length > 0) {
            await email.update(emailUpdateData);
            console.log(`[API] Updated email #${email.id} with:`, emailUpdateData);
        }

        // Then, update associated tickets with category and status
        const ticketUpdateData = {};
        // Tickets currently store "category" (问题类型) but do not have "handlingStatus".
        // Keep the ticket workflow status (open/in_progress/resolved/closed) independent.
        if (category !== undefined) ticketUpdateData.category = category;

        let affectedRows = 0;
        if (Object.keys(ticketUpdateData).length > 0) {
            const result = await EmailTicket.update(
                ticketUpdateData,
                { where: { emailId: email.id } }
            );
            affectedRows = result[0] || 0;
        }

        // Keep ticket workflow aligned when user marks terminal handling status from mail center.
        try {
            if (status === 'on_hold') {
                await EmailTicket.update(
                    { status: 'closed', closedAt: sequelize.literal('COALESCE("closedAt", NOW())') },
                    { where: { emailId: email.id, status: { [Op.ne]: 'closed' } } }
                );
            } else if (status === 'replied_closed' || status === 'replied_followup') {
                await EmailTicket.update(
                    { status: 'resolved', resolvedAt: sequelize.literal('COALESCE("resolvedAt", NOW())') },
                    { where: { emailId: email.id, status: { [Op.in]: ['open', 'in_progress'] } } }
                );
            }
        } catch (err) {
            console.error('[API] Failed to align ticket workflow for email:', err?.message || err);
        }

        try {
            await recordManualHandlingEventForEmail({
                email,
                actorUserId: req.user?.id,
                handlingStatus: status,
                category,
                source: 'manual_status_sync',
            });
        } catch (err) {
            console.error('[API] Failed to record manual handling event:', err?.message || err);
        }

        console.log(`[API] Synced category/status to ${affectedRows} tickets for email #${email.id}`);

        res.json({
            success: true,
            updatedTickets: affectedRows,
            category,
            status
        });
    } catch (error) {
        console.error('[API] Sync to tickets error:', error);
        res.status(500).json({ error: 'Failed to sync to tickets' });
    }
});

// Get all agents (customer service users only - for assignment)
router.get('/agents', authMiddleware, async (req, res) => {
    try {
        const agents = await User.findAll({
            where: { role: 'agent', department: 'agent' },  // 仅客服组人员，排除支持组/运营组
            attributes: ['id', 'username', 'displayName', 'role', 'department'],
            order: [['displayName', 'ASC']]
        });
        res.json(agents);
    } catch (error) {
        console.error('[API] Get agents error:', error);
        res.status(500).json({ error: 'Failed to fetch agents' });
    }
});

// Get all handlers for ticket filter (all users including admins, excluding specific usernames)
router.get('/handlers', authMiddleware, async (req, res) => {
    try {
        // Excluded usernames for ticket handler filter
        const excludedUsernames = (process.env.EXCLUDED_HANDLER_USERNAMES || '').split(',').filter(Boolean);

        const handlers = await User.findAll({
            where: {
                username: { [Op.notIn]: excludedUsernames }
            },
            attributes: ['id', 'username', 'displayName', 'role'],
            order: [['displayName', 'ASC']]
        });
        res.json(handlers);
    } catch (error) {
        console.error('[API] Get handlers error:', error);
        res.status(500).json({ error: 'Failed to fetch handlers' });
    }
});

// Delete email (local database only, does not delete from email server)
router.delete('/emails/:id', authMiddleware, requirePermission(PERMISSIONS.EMAIL_DELETE), async (req, res) => {
    try {
        const email = await Email.findByPk(req.params.id);

        if (!email) {
            return res.status(404).json({ error: 'Email not found' });
        }

        // Delete only from local database, NOT from email server
        await email.destroy();

        console.log(`[API] ✅ Deleted email from local database (ID: ${req.params.id})`);
        console.log('[API] Note: Email still exists on the mail server and will be re-synced');

        res.json({
            success: true,
            message: 'Email deleted from local database only'
        });
    } catch (error) {
        console.error('[API] Delete email error:', error);
        res.status(500).json({ error: 'Failed to delete email' });
    }
});

// Update email (PATCH - partial update)
router.patch('/emails/:id', authMiddleware, requirePermission(PERMISSIONS.EMAIL_WRITE), async (req, res) => {
    try {
        const email = await Email.findByPk(req.params.id);

        if (!email) {
            return res.status(404).json({ error: 'Email not found' });
        }

        // Store original values for comparison
        const originalIsRead = email.isRead;
        const originalFolder = email.folder;

        // Update allowed fields
        // NOTE: category/handlingStatus are business fields and should be persisted for consistency
        // across mail center, tickets, and dashboard.
        const allowedUpdates = ['isRead', 'status', 'assignedTo', 'folder', 'category', 'handlingStatus', 'notes'];
        const updates = {};

        for (const key of allowedUpdates) {
            if (req.body[key] !== undefined) {
                updates[key] = req.body[key];
            }
        }

        if (Object.prototype.hasOwnProperty.call(updates, 'handlingStatus')) {
            updates.isReplied = deriveIsRepliedFromHandlingStatus(updates.handlingStatus);
        }

        // Update local database first
        await email.update(updates);

        console.log(`[API] ✅ Updated email (ID: ${req.params.id}):`, updates);

        // Sync category to associated tickets to keep "邮件工单" consistent with "邮件中心"
        if (updates.category !== undefined) {
            await EmailTicket.update(
                { category: updates.category },
                { where: { emailId: email.id } }
            );
        }

        if (Object.prototype.hasOwnProperty.call(updates, 'handlingStatus')) {
            try {
                await recordManualHandlingEventForEmail({
                    email,
                    actorUserId: req.user?.id,
                    handlingStatus: updates.handlingStatus,
                    category: updates.category,
                    source: 'manual_email_patch',
                });
            } catch (err) {
                console.error('[API] Failed to record manual patch handling event:', err?.message || err);
            }
        }

        // Sync to IMAP server (async, don't wait for completion to not block response)
        // But log any errors

        // Sync isRead change to server
        if (updates.isRead !== undefined && updates.isRead !== originalIsRead) {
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
        if (updates.folder !== undefined && updates.folder !== originalFolder) {
            setImmediate(async () => {
                try {
                    // Note: we need to use original folder as source
                    const emailWithOriginalFolder = { ...email.dataValues, folder: originalFolder };
                    await imapSync.moveEmailOnServer(emailWithOriginalFolder, updates.folder);
                } catch (err) {
                    console.error('[API] Failed to sync move to server:', err.message);
                }
            });
        }

        res.json({
            success: true,
            email
        });
    } catch (error) {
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
router.post('/emails/:id/close', authMiddleware, requirePermission(PERMISSIONS.EMAIL_WRITE), async (req, res) => {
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

        const email = await Email.findByPk(emailId, {
            include: [{ model: MailAccount }],
        });
        if (!email) {
            return res.status(404).json({ error: 'Email not found' });
        }

        const workflow = resolveCloseEmailWorkflow({
            reason,
            category,
            handlingStatus: requestedHandlingStatus,
            existingCategory: email.category,
            existingHandlingStatus: email.handlingStatus,
        });
        if (!workflow.ok) {
            return res.status(400).json({ error: workflow.error });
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
        await email.update(emailUpdates);

        // Update related tickets to keep ticket center consistent.
        const tickets = await EmailTicket.findAll({ where: { emailId: email.id } });
        const now = new Date();
        const reasonText = reason === 'duplicate' ? '重复邮件' : '无需回复';
        const categoryText = workflow.category ? `，分类=${workflow.category}` : '';
        const canonicalText = canonicalEmailId ? `，关联邮件ID=${canonicalEmailId}` : '';
        const userNoteText = note ? `\n备注：${note}` : '';
        const operatorName = req.user?.displayName || req.user?.username || '未知';
        const auditLine = `[系统结案 by ${operatorName}] ${reasonText}${categoryText}${canonicalText}${userNoteText}`.trim();

        // Get the current user's ID for assignment
        const operatorId = req.user?.id;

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
                await ticket.update(updates);
            }

            // Record assignment event if we just assigned the ticket
            if (updates.assignedTo && operatorId) {
                try {
                    await EmailTicketAssignment.create({
                        ticketId: ticket.id,
                        assigneeId: operatorId,
                        assignedByUserId: operatorId,
                        assignedAt: now,
                    });
                    await recordProcessingEvents({
                        emailId: email.id,
                        ticketIds: [ticket.id],
                        actorUserId: operatorId,
                        eventType: PROCESSING_EVENT_TYPES.ASSIGNED,
                        eventAt: now,
                        metadata: {
                            assigneeId: operatorId,
                            source: 'close_auto_assign',
                        },
                    });
                } catch (err) {
                    console.error('[API] Failed to record close assignment event:', err.message);
                }
            }
        }

        try {
            const eventType = workflow.category === SPAM_CATEGORY
                ? PROCESSING_EVENT_TYPES.MARKED_SPAM
                : (reason === 'duplicate' ? PROCESSING_EVENT_TYPES.CLOSED_DUPLICATE : PROCESSING_EVENT_TYPES.CLOSED_NO_REPLY);

            await recordProcessingEvents({
                emailId: email.id,
                ticketIds: tickets.map(ticket => ticket.id),
                actorUserId: operatorId || null,
                eventType,
                eventAt: now,
                metadata: {
                    reason,
                    category: workflow.category || null,
                    canonicalEmailId,
                    source: 'close_api',
                },
            });
        } catch (err) {
            console.error('[API] Failed to record close processing event:', err.message);
        }

        if (emailUpdates.folder && emailUpdates.folder !== originalFolder) {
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
            whereClause.accountId = accountId;
        }

        const [updatedCount] = await Email.update(
            { isRead: true },
            { where: whereClause }
        );

        console.log(`[API] ✅ Marked ${updatedCount} emails as read in folder: ${folder}`);

        // Sync to IMAP server asynchronously
        if (accountId) {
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
        console.error('[API] Mark all as read error:', error);
        res.status(500).json({ error: 'Failed to mark all as read' });
    }
});

// Get all mail accounts (All authenticated users - needed for sidebar account list)
router.get('/accounts', authMiddleware, async (req, res) => {
    try {
        const accounts = await MailAccount.findAll({
            attributes: ['id', 'email', 'imapHost', 'imapPort', 'smtpHost', 'smtpPort', 'username', 'isActive', 'folders', 'externalCode'],
            order: [['createdAt', 'DESC']],
        });
        const hydratedAccounts = await buildAccountExternalCodeMetadata(accounts);
        res.json(hydratedAccounts);
    } catch (error) {
        console.error('[API] Get accounts error:', error);
        res.status(500).json({ error: 'Failed to fetch accounts' });
    }
});

// Add new mail account (Admin only)
router.post('/accounts', authMiddleware, requirePermission(PERMISSIONS.SYSTEM_CONFIG), async (req, res) => {
    try {
        const { email, imapHost, imapPort, smtpHost, smtpPort, username, password, isActive, externalCode } = req.body;

        const account = await sequelize.transaction(async (transaction) => {
            const createdAccount = await MailAccount.create({
                email,
                imapHost,
                imapPort: imapPort || 993,
                smtpHost,
                smtpPort: smtpPort || 465,
                username,
                password, // Encrypted by model setter (AES-256-GCM)
                isActive: isActive !== undefined ? isActive : true,
            }, { transaction });

            const resolvedExternalCode = await buildAccountExternalCode({
                accountId: createdAccount.id,
                email,
                requestedCode: externalCode,
                excludeAccountId: createdAccount.id,
                findAccountByCode: (candidate) => MailAccount.findOne({
                    where: { externalCode: candidate },
                    transaction,
                }),
            });

            await createdAccount.update({ externalCode: resolvedExternalCode }, { transaction });
            return createdAccount;
        });

        await imapIdleService.syncAccount(account);

        console.log(`[API] Created mail account: ${email}`);
        res.json({ success: true, account });
    } catch (error) {
        console.error('[API] Create account error:', error);
        if (error?.message?.includes('externalCode')) {
            return res.status(400).json({ error: error.message });
        }
        res.status(500).json({ error: 'Failed to create account' });
    }
});

// Update mail account (Admin only)
router.put('/accounts/:id', authMiddleware, requirePermission(PERMISSIONS.SYSTEM_CONFIG), async (req, res) => {
    try {
        const { ExternalApiKey, ExternalApiLog } = require('../models');
        const { email, imapHost, imapPort, smtpHost, smtpPort, username, password, isActive, externalCode } = req.body;
        const account = await MailAccount.findByPk(req.params.id);

        if (!account) {
            return res.status(404).json({ error: 'Account not found' });
        }

        const updateData = {
            email,
            imapHost,
            imapPort,
            smtpHost,
            smtpPort,
            username,
            isActive,
        };

        // Only update password if provided
        if (password) {
            updateData.password = password;
        }

        const legacyExternalCode = getLegacyExternalCodeByAccountId(account.id);
        const requestedExternalCode = normalizeExternalCode(externalCode);
        const currentExternalCode = account.externalCode || legacyExternalCode || deriveExternalCodeFromEmail(account.email);

        if (legacyExternalCode) {
            updateData.externalCode = legacyExternalCode;
            if (requestedExternalCode && requestedExternalCode !== legacyExternalCode) {
                return res.status(400).json({ error: `Legacy account externalCode is fixed to ${legacyExternalCode}` });
            }
        } else {
            const nextExternalCode = await buildAccountExternalCode({
                accountId: account.id,
                email: email || account.email,
                requestedCode: requestedExternalCode || currentExternalCode,
                excludeAccountId: account.id,
                findAccountByCode: (candidate) => MailAccount.findOne({ where: { externalCode: candidate } }),
            });

            if (nextExternalCode !== currentExternalCode) {
                const [apiKeyCount, apiLogCount] = await Promise.all([
                    ExternalApiKey.count({ where: { accountId: account.id } }),
                    ExternalApiLog.count({ where: { accountId: account.id } }),
                ]);

                if (apiKeyCount > 0 || apiLogCount > 0) {
                    return res.status(400).json({ error: 'externalCode is locked after external API usage' });
                }
            }

            updateData.externalCode = nextExternalCode;
        }

        await account.update(updateData);
        await imapIdleService.syncAccount(account);

        console.log(`[API] Updated mail account: ${email}`);
        res.json({ success: true, account });
    } catch (error) {
        console.error('[API] Update account error:', error);
        if (error?.message?.includes('externalCode')) {
            return res.status(400).json({ error: error.message });
        }
        res.status(500).json({ error: 'Failed to update account' });
    }
});

// Test mail account connectivity (IMAP and SMTP) (Admin only)
router.post('/accounts/test', authMiddleware, requirePermission(PERMISSIONS.SYSTEM_CONFIG), async (req, res) => {
    try {
        const isProduction = process.env.NODE_ENV === 'production';
        const allowLoopback = getSafeAllowLoopback();
        const { accountId, imapHost, imapPort, smtpHost, smtpPort, username, password } = req.body;

        let testImapHost = imapHost;
        let testImapPort = imapPort;
        let testSmtpHost = smtpHost;
        let testSmtpPort = smtpPort;
        let testUsername = username;
        let testPassword = password;

        if (accountId) {
            const account = await MailAccount.findByPk(accountId);
            if (!account) {
                return res.status(404).json({ error: 'Account not found' });
            }

            testImapHost = account.imapHost;
            testImapPort = account.imapPort;
            testSmtpHost = account.smtpHost;
            testSmtpPort = account.smtpPort;
            testUsername = account.username;
            testPassword = account.password;
        } else if (isProduction) {
            return res.status(400).json({
                error: '生产环境禁止传入任意主机进行测试',
                details: '请先保存账号配置，再使用 accountId 进行连通性测试',
            });
        }

        // Validate required fields
        if (!testImapHost || !testImapPort || !testUsername || !testPassword) {
            return res.status(400).json({
                error: '缺少必填字段',
                details: 'IMAP主机、端口、用户名和密码为必填项'
            });
        }

        // SSRF guard (minimum): block metadata/link-local/loopback by default
        try {
            await assertSafeHost(testImapHost, { allowLoopback });
            if (testSmtpHost) {
                await assertSafeHost(testSmtpHost, { allowLoopback });
            }
        } catch (e) {
            return res.status(400).json({
                error: '目标地址不被允许',
                details: e.message,
            });
        }

        const results = {
            imap: { success: false, message: '', tested: false },
            smtp: { success: false, message: '', tested: false }
        };

        // Test IMAP connection
        console.log(`[API] Testing IMAP connection to ${testImapHost}:${testImapPort}...`);
        try {
            const imaps = require('imap-simple');
            // TLS Configuration: Set to 'false' in production for strict certificate validation
            const ALLOW_SELF_SIGNED_CERTS = process.env.ALLOW_SELF_SIGNED_CERTS !== 'false';
            const imapConfig = {
                imap: {
                    user: testUsername,
                    password: testPassword,
                    host: testImapHost,
                    port: parseInt(testImapPort) || 993,
                    tls: true,
                    tlsOptions: { rejectUnauthorized: !ALLOW_SELF_SIGNED_CERTS },
                    authTimeout: 15000,
                }
            };

            const connection = await imaps.connect(imapConfig);

            // Add error handler
            connection.on('error', (err) => {
                console.error('[API] IMAP test connection error:', err.message);
            });
            if (connection.imap) {
                connection.imap.on('error', (err) => {
                    console.error('[API] IMAP test underlying error:', err.message);
                });
            }

            // Try to get boxes to verify full connectivity
            await connection.getBoxes();

            connection.end();

            results.imap.success = true;
            results.imap.message = 'IMAP连接成功';
            results.imap.tested = true;
            console.log('[API] ✅ IMAP connection test passed');
        } catch (imapError) {
            results.imap.success = false;
            results.imap.message = `IMAP连接失败: ${imapError.message}`;
            results.imap.tested = true;
            console.error('[API] ❌ IMAP connection test failed:', imapError.message);
        }

        // Test SMTP connection (if provided)
        if (testSmtpHost && testSmtpPort) {
            console.log(`[API] Testing SMTP connection to ${testSmtpHost}:${testSmtpPort}...`);
            try {
                const nodemailer = require('nodemailer');
                const ALLOW_SELF_SIGNED_CERTS = process.env.ALLOW_SELF_SIGNED_CERTS !== 'false';
                const transporter = nodemailer.createTransport({
                    host: testSmtpHost,
                    port: parseInt(testSmtpPort) || 465,
                    secure: parseInt(testSmtpPort) === 465, // true for 465, false for other ports
                    auth: {
                        user: testUsername,
                        pass: testPassword
                    },
                    tls: {
                        rejectUnauthorized: !ALLOW_SELF_SIGNED_CERTS
                    }
                });

                // Verify connection
                await transporter.verify();

                results.smtp.success = true;
                results.smtp.message = 'SMTP连接成功';
                results.smtp.tested = true;
                console.log('[API] ✅ SMTP connection test passed');
            } catch (smtpError) {
                results.smtp.success = false;
                results.smtp.message = `SMTP连接失败: ${smtpError.message}`;
                results.smtp.tested = true;
                console.error('[API] ❌ SMTP connection test failed:', smtpError.message);
            }
        }

        // Determine overall success
        const overallSuccess = results.imap.success && (!results.smtp.tested || results.smtp.success);

        console.log(`[API] Account test completed - IMAP: ${results.imap.success}, SMTP: ${results.smtp.tested ? results.smtp.success : 'N/A'}`);

        res.json({
            success: overallSuccess,
            results,
            message: overallSuccess ? '邮箱配置测试通过' : '邮箱配置测试失败，请检查配置信息'
        });
    } catch (error) {
        console.error('[API] Account test error:', error);
        res.status(500).json({
            error: '测试过程中发生错误',
            details: error.message
        });
    }
});

// Delete mail account (Admin only)
router.delete('/accounts/:id', authMiddleware, requirePermission(PERMISSIONS.SYSTEM_CONFIG), async (req, res) => {
    try {
        const account = await MailAccount.findByPk(req.params.id);

        if (!account) {
            return res.status(404).json({ error: 'Account not found' });
        }

        imapIdleService.removeAccount(account.id);
        await account.destroy();

        console.log(`[API] Deleted mail account: ${account.email}`);
        res.json({ success: true });
    } catch (error) {
        console.error('[API] Delete account error:', error);
        res.status(500).json({ error: 'Failed to delete account' });
    }
});

// Get all agents (for assignment dropdown)
router.get('/users/agents', authMiddleware, async (req, res) => {
    try {
        const agents = await User.findAll({
            where: { role: { [Op.in]: ['superadmin', 'admin', 'agent'] } },
            attributes: ['id', 'displayName', 'username', 'role'],
        });
        res.json(agents);
    } catch (error) {
        console.error('[API] Get agents error:', error);
        res.status(500).json({ error: 'Failed to fetch agents' });
    }
});

// Reply to email
router.post('/emails/:id/reply', authMiddleware, requirePermission(PERMISSIONS.EMAIL_WRITE), async (req, res) => {
    try {
        const { content, isHtml = false, attachments = [], bcc = [], subject } = req.body;
        const emailId = req.params.id;

        // Get original email
        const originalEmail = await Email.findByPk(emailId, {
            include: [{ model: MailAccount }],
        });

        if (!originalEmail) {
            return res.status(404).json({ error: 'Original email not found' });
        }

        // Get mail account
        const account = originalEmail.MailAccount;
        if (!account) {
            return res.status(404).json({ error: 'Mail account not found' });
        }

        const { sendResult, sentEmail } = await sendReplyAndPersist({
            account,
            originalEmail,
            content,
            isHtml,
            attachments,
            bcc,
            subject,
            actorUserId: req.user?.id || null,
            source: 'reply_api',
        });

        console.log('[API] ✅ Reply sent successfully:', sendResult.messageId);

        res.json({
            success: true,
            messageId: sendResult.messageId,
            sentEmail: sentEmail,
        });
    } catch (error) {
        console.error('[API] Reply error:', error);
        res.status(500).json({ error: error.message || 'Failed to send reply' });
    }
});

// 搜索预设收件人地址（用于转发自动完成）
router.get('/addresses/search', authMiddleware, async (req, res) => {
    try {
        const { q } = req.query;
        const query = (q || '').toLowerCase().trim();

        // 预设的转发地址列表（从环境变量读取）
        const PRESET_ADDRESSES = (process.env.PRESET_FORWARD_ADDRESSES || '').split(',').filter(Boolean);

        if (!query) {
            // 没有查询时返回所有预设地址
            return res.json({ addresses: PRESET_ADDRESSES });
        }

        // 过滤匹配的地址
        const addresses = PRESET_ADDRESSES.filter(addr =>
            addr.toLowerCase().includes(query)
        );

        res.json({ addresses });
    } catch (error) {
        console.error('[API] Address search error:', error);
        res.status(500).json({ error: error.message || 'Failed to search addresses' });
    }
});

// Forward email
router.post('/emails/:id/forward', authMiddleware, requirePermission(PERMISSIONS.EMAIL_WRITE), async (req, res) => {
    try {
        const { to, message = '' } = req.body;
        const emailId = req.params.id;

        // Validate recipient email
        if (!to || !to.trim()) {
            return res.status(400).json({ error: '缺少收件人邮箱地址' });
        }

        // Get original email
        const originalEmail = await Email.findByPk(emailId, {
            include: [{ model: MailAccount }],
        });

        if (!originalEmail) {
            return res.status(404).json({ error: 'Original email not found' });
        }

        // Get mail account
        const account = originalEmail.MailAccount;
        if (!account) {
            return res.status(404).json({ error: 'Mail account not found' });
        }

        // Send email using email sender service
        const emailSender = require('../services/emailSender');
        const sendResult = await emailSender.sendForward({
            account,
            originalEmail,
            to: to.trim(),
            message,
        });

        // Save forwarded email to database
        const forwardedEmail = await Email.create({
            messageId: sendResult.messageId,
            accountId: account.id,
            folder: '已发送', // Sent folder
            from: account.email,
            fromName: account.email.split('@')[0],
            ...buildManualOutgoingRecipientFields({ to: to.trim() }),
            subject: originalEmail.subject.startsWith('Fwd:')
                ? originalEmail.subject
                : `Fwd: ${originalEmail.subject}`,
            body: message,
            htmlBody: message,
            preview: stripHtmlTags(message).substring(0, 200),
            receivedAt: new Date(),
            sentAt: new Date(),
            isRead: true,
            hasAttachment: false,
            status: 'resolved',
            direction: 'outgoing',
            sentBy: req.user?.id || null, // Use authenticated user
        });

        // Mark original email as forwarded
        await originalEmail.update({ isForwarded: true });

        try {
            const tickets = await EmailTicket.findAll({
                where: { emailId: originalEmail.id },
                attributes: ['id'],
                raw: true,
            });

            if (tickets.length > 0) {
                await recordProcessingEvents({
                    emailId: originalEmail.id,
                    ticketIds: tickets.map(ticket => ticket.id),
                    actorUserId: req.user?.id ?? null,
                    eventType: PROCESSING_EVENT_TYPES.FORWARD_SENT,
                    eventAt: forwardedEmail.sentAt || forwardedEmail.receivedAt || new Date(),
                    metadata: {
                        outgoingEmailId: forwardedEmail.id,
                        messageId: forwardedEmail.messageId,
                        source: 'forward_api',
                    },
                });
            }
        } catch (err) {
            console.error('[API] Failed to record forward processing event:', err.message);
        }

        console.log('[API] ✅ Email forwarded successfully:', sendResult.messageId);

        res.json({
            success: true,
            messageId: sendResult.messageId,
            forwardedEmail: forwardedEmail,
        });
    } catch (error) {
        console.error('[API] Forward error:', error);
        res.status(500).json({ error: error.message || 'Failed to forward email' });
    }
});

// ===== Announcement API =====
// GET /api/announcement - Read announcement (public)
router.get('/announcement', (req, res) => {
    res.json(loadAnnouncement());
});

// PUT /api/announcement - Update announcement (admin only)
router.put('/announcement', authMiddleware, requirePermission(PERMISSIONS.ANNOUNCEMENT_MANAGE), async (req, res) => {
    try {
        const { enabled, title, popupRule, startDate, endDate, sections } = req.body;
        const data = { enabled, title, popupRule, startDate, endDate, sections };
        res.json({ success: true, data: saveAnnouncement(data) });
    } catch (error) {
        console.error('[API] Update announcement error:', error);
        res.status(500).json({ error: 'Failed to update announcement' });
    }
});

// =============================================
// 争议查询日志 API
// =============================================

/**
 * GET /api/dispute-logs
 * 获取争议查询日志列表
 * Query params: page, limit, hasDispute, senderEmail, accountId
 */
router.get('/dispute-logs', authMiddleware, async (req, res) => {
    try {
        const { DisputeQueryLog } = require('../models');

        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
        const offset = (page - 1) * limit;

        const where = {};

        // 按是否有争议筛选
        if (req.query.hasDispute !== undefined && req.query.hasDispute !== '') {
            where.hasDispute = req.query.hasDispute === 'true';
        }

        // 按发件人邮箱搜索
        if (req.query.senderEmail) {
            where.senderEmail = { [Op.iLike]: `%${req.query.senderEmail}%` };
        }

        // 按业务线（accountId）过滤
        const accountId = req.query.accountId ? parseInt(req.query.accountId) : null;
        const emailWhere = accountId ? { accountId } : {};

        const { count, rows } = await DisputeQueryLog.findAndCountAll({
            where,
            order: [['queriedAt', 'DESC']],
            limit,
            offset,
            include: [{
                model: Email,
                as: 'email',
                attributes: ['id', 'subject', 'from', 'receivedAt', 'accountId'],
                where: emailWhere,
                required: !!accountId, // 如果指定 accountId，则必须匹配
            }],
        });

        res.json({
            logs: rows,
            pagination: {
                page,
                limit,
                total: count,
                totalPages: Math.ceil(count / limit),
            },
        });
    } catch (error) {
        console.error('[API] Get dispute logs error:', error);
        res.status(500).json({ error: '获取争议查询日志失败' });
    }
});

/**
 * GET /api/dispute-logs/stats
 * 获取争议查询统计
 */
router.get('/dispute-logs/stats', authMiddleware, async (req, res) => {
    try {
        const { DisputeQueryLog } = require('../models');

        const totalQueries = await DisputeQueryLog.count();
        const disputeQueries = await DisputeQueryLog.count({ where: { hasDispute: true } });
        const noDisputeQueries = await DisputeQueryLog.count({ where: { hasDispute: false, error: null } });
        const errorQueries = await DisputeQueryLog.count({ where: { error: { [Op.ne]: null } } });

        // 最近24小时的查询数
        const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const last24hQueries = await DisputeQueryLog.count({
            where: { queriedAt: { [Op.gte]: oneDayAgo } },
        });

        res.json({
            totalQueries,
            disputeQueries,
            noDisputeQueries,
            errorQueries,
            last24hQueries,
        });
    } catch (error) {
        console.error('[API] Get dispute stats error:', error);
        res.status(500).json({ error: '获取争议统计失败' });
    }
});

/**
 * POST /api/dispute-check
 * 手动查询争议状态（不更新数据库，仅查询）
 */
router.post('/dispute-check', authMiddleware, async (req, res) => {
    try {
        const { email } = req.body;
        if (!email) {
            return res.status(400).json({ error: '邮箱不能为空' });
        }

        const disputeService = require('../services/disputeService');
        const result = await disputeService.checkDispute(email);

        res.json(result);
    } catch (error) {
        console.error('[API] Manual dispute check error:', error);
        res.status(500).json({ error: '查询失败' });
    }
});

// =============================================
// 外部 API Key 管理
// =============================================

const crypto = require('crypto');

/**
 * 生成 API Key
 * 格式：{prefix}-{32字节随机hex}
 */
function generateApiKey(prefix = 'account') {
    return `${prefix}-` + crypto.randomBytes(16).toString('hex');
}

/**
 * 计算 API Key 的 SHA-256 哈希
 */
function hashApiKey(key) {
    return crypto.createHash('sha256').update(key).digest('hex');
}

/**
 * GET /api/external-api-keys
 * 获取所有 API Key 列表（不包含完整密钥）
 */
router.get('/external-api-keys', authMiddleware, requirePermission(PERMISSIONS.SYSTEM_CONFIG), async (req, res) => {
    try {
        const { ExternalApiKey, User, MailAccount } = require('../models');

        const keys = await ExternalApiKey.findAll({
            order: [['createdAt', 'DESC']],
            include: [{
                model: User,
                as: 'creator',
                attributes: ['id', 'displayName'],
            }, {
                model: MailAccount,
                as: 'account',
                attributes: ['id', 'email', 'externalCode'],
            }],
            attributes: ['id', 'name', 'keyPrefix', 'accountId', 'isActive', 'lastUsedAt', 'usageCount', 'createdAt'],
        });

        res.json({ keys });
    } catch (error) {
        console.error('[API] Get external API keys error:', error);
        res.status(500).json({ error: '获取 API Key 列表失败' });
    }
});

/**
 * POST /api/external-api-keys
 * 新增 API Key（返回一次性明文密钥）
 */
router.post('/external-api-keys', authMiddleware, requirePermission(PERMISSIONS.SYSTEM_CONFIG), async (req, res) => {
    try {
        const { ExternalApiKey, MailAccount } = require('../models');
        const { name, accountId } = req.body;

        if (!name || !name.trim()) {
            return res.status(400).json({ error: '密钥名称不能为空' });
        }
        const accountIdNum = Number(accountId);
        if (!Number.isFinite(accountIdNum)) {
            return res.status(400).json({ error: '业务线不能为空' });
        }
        const account = await MailAccount.findByPk(accountIdNum);
        if (!account) {
            return res.status(400).json({ error: '业务线不存在' });
        }

        // 生成新的 API Key（按业务线前缀）
        const rawKey = generateApiKey(buildApiKeyPrefix(accountIdNum, account.externalCode));
        const keyHash = hashApiKey(rawKey);
        // 提取前缀用于展示识别（包含业务线前缀和部分随机字符）
        const keyPrefix = rawKey.substring(0, 12);

        // 保存到数据库
        const apiKey = await ExternalApiKey.create({
            name: name.trim(),
            keyHash,
            keyPrefix,
            accountId: accountIdNum,
            isActive: true,
            createdBy: req.user?.id || null,
        });

        console.log(`[API] Created external API key: ${name} (prefix: ${keyPrefix})`);

        // 返回包含完整密钥的响应（仅此一次）
        res.json({
            success: true,
            apiKey: {
                id: apiKey.id,
                name: apiKey.name,
                keyPrefix: apiKey.keyPrefix,
                accountId: apiKey.accountId,
                isActive: apiKey.isActive,
                createdAt: apiKey.createdAt,
            },
            // ⚠️ 完整密钥仅返回一次，请妥善保存
            rawKey,
        });
    } catch (error) {
        console.error('[API] Create external API key error:', error);
        res.status(500).json({ error: '创建 API Key 失败' });
    }
});

/**
 * DELETE /api/external-api-keys/:id
 * 删除 API Key
 */
router.delete('/external-api-keys/:id', authMiddleware, requirePermission(PERMISSIONS.SYSTEM_CONFIG), async (req, res) => {
    try {
        const { ExternalApiKey } = require('../models');
        const keyId = parseInt(req.params.id);

        if (!Number.isFinite(keyId)) {
            return res.status(400).json({ error: '无效的 Key ID' });
        }

        const apiKey = await ExternalApiKey.findByPk(keyId);
        if (!apiKey) {
            return res.status(404).json({ error: 'API Key 不存在' });
        }

        await apiKey.destroy();

        console.log(`[API] Deleted external API key: ${apiKey.name} (id: ${keyId})`);

        res.json({ success: true });
    } catch (error) {
        console.error('[API] Delete external API key error:', error);
        res.status(500).json({ error: '删除 API Key 失败' });
    }
});

/**
 * GET /api/external-api-logs
 * 获取外部 API 调用日志
 */
router.get('/external-api-logs', authMiddleware, requirePermission(PERMISSIONS.SYSTEM_CONFIG), async (req, res) => {
    try {
        const { ExternalApiLog, ExternalApiKey, MailAccount } = require('../models');

        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
        const offset = (page - 1) * limit;

        const { count, rows } = await ExternalApiLog.findAndCountAll({
            order: [['createdAt', 'DESC']],
            limit,
            offset,
            where: req.query.queryEmail ? {
                queryEmail: {
                    [Op.iLike]: `%${req.query.queryEmail}%`
                }
            } : undefined,
            include: [{
                model: ExternalApiKey,
                as: 'apiKey',
                attributes: ['id', 'name', 'keyPrefix'],
            }, {
                model: MailAccount,
                as: 'account',
                attributes: ['id', 'email', 'externalCode'],
            }],
        });

        res.json({
            logs: rows,
            pagination: {
                page,
                limit,
                total: count,
                totalPages: Math.ceil(count / limit),
            },
        });
    } catch (error) {
        console.error('[API] Get external API logs error:', error);
        res.status(500).json({ error: '获取调用日志失败' });
    }
});

/**
 * DELETE /api/external-api-logs
 * 清空所有外部 API 调用日志
 */
router.delete('/external-api-logs', authMiddleware, requirePermission(PERMISSIONS.SYSTEM_CONFIG), async (req, res) => {
    try {
        const { ExternalApiLog } = require('../models');

        const deletedCount = await ExternalApiLog.destroy({
            where: {},
            truncate: true
        });

        console.log(`[API] Cleared all external API logs`);

        res.json({ success: true, deletedCount });
    } catch (error) {
        console.error('[API] Clear external API logs error:', error);
        res.status(500).json({ error: '清空调用日志失败' });
    }
});

// =============================================
// IMAP IDLE 连接状态查询
// =============================================

/**
 * GET /api/imap-idle/status
 * 获取 IMAP IDLE 服务的连接状态（管理员可见）
 */
router.get('/imap-idle/status', authMiddleware, requirePermission(PERMISSIONS.SYSTEM_CONFIG), async (req, res) => {
    try {
        const status = imapIdleService.getStatus();
        res.json(status);
    } catch (error) {
        console.error('[API] Get IMAP IDLE status error:', error);
        res.status(500).json({ error: '获取 IMAP IDLE 状态失败' });
    }
});

module.exports = router;
module.exports._internal = {
    getLatestAutoReplyV3ApprovalSummary,
    getLatestAutoReplyV3DraftSummary,
    getLatestLegacyDraftSummary,
};
