const { InvalidDateError } = require('../../utils/beijingDateRange');
const express = require('express');
const router = express.Router();
const {
    Email,
    MailAccount,
    User,
    sequelize,
} = require('../../models');
const { Op } = require('sequelize');
const imapSync = require('../../services/imapSync');
const { authMiddleware } = require('../../middleware/auth');
const {
    requirePermission,
    hasPermission,
    PERMISSIONS,
} = require('../../middleware/permissions');
const { buildReplyProcessWhere } = require('../../utils/replyProcessing');
const { getEmailThread, getThreadView } = require('../../services/emailThreadService');
const { SENT_FOLDERS, isSentFolder } = require('../../utils/sentFolders');
const {
    fetchRemoteImage,
    isReferencedByEmail,
    parseRemoteUrl,
} = require('../../services/remoteImageProxy');
const {
    issueScopedAccessToken,
    authenticateScopedAccessToken,
    SCOPED_ACCESS_PURPOSES,
} = require('../../services/scopedAccessTokens');
const {
    buildOperationalEmailWhere,
    findOperationalEmailByPk,
} = require('../../services/mailAccountLifecycleService');
const { InvalidSearchModeError } = require('../../services/emailSearchService');
const { executeEmailSearch } = require('../../services/emailSearchQueryService');
const {
    buildEmailListAttributes,
    serializeEmailWithAttachmentCacheStatus,
    syncEmailCategoryAndStatusToTickets,
} = require('../../services/emailDetailAndSyncService');
const {
    DISABLED_REASONS,
    getSenderNoteResponse,
    upsertSenderNoteForEmail,
} = require('../../services/senderNoteService');
const {
    requireOperationalEmail,
    requireMutableOperationalEmail,
    recordManualHandlingEventForEmail,
} = require('./shared');
const { assignEmailToAgent, serializeAssignment } = require('../../services/emailAssignmentService');
const { emailPaging, InvalidCursorError, unread } = require('../../services/emailPaging');

// Search emails with various filters
router.get('/emails/search', authMiddleware, requirePermission(PERMISSIONS.EMAIL_VIEW), async (req, res) => {
    try {
        const response = await executeEmailSearch(req.query, {
            userId: req.user.id,
            cutoverDateValue: process.env.WORKLOAD_STATS_CUTOVER_DATE,
        });
        res.json(response);
    } catch (error) {
        if (error instanceof InvalidCursorError || error instanceof InvalidDateError) return res.status(400).json({ error: error.message });
        if (error instanceof InvalidSearchModeError) {
            return res.status(400).json({ error: 'Invalid search mode' });
        }
        res.status(500).json({ error: 'Search failed' });
    }
});

async function listEmails(req, res, filters, scope, queue = false) {
    const { query } = req;
    const legacy = queue && !['limit', 'offset', 'cursor', 'paginated'].some(key => query[key] !== undefined);
    const paging = emailPaging(query, [scope, req.user.id, query.accountId, query.folder], scope === 'tasks');
    const base = buildOperationalEmailWhere(filters);
    const options = {
        where: paging.after ? { [Op.and]: [base, paging.after] } : base,
        attributes: buildEmailListAttributes(),
        include: [
            {
                model: MailAccount,
                attributes: queue ? ['email', 'externalCode'] : ['email'],
                where: { removedAt: null },
                required: true,
            },
            { model: User, as: 'assignee', attributes: ['displayName'] },
        ],
        order: paging.order,
        limit: legacy ? 100 : paging.limit + 1,
        offset: paging.offset,
    };
    if (legacy) return res.json(await Email.findAll(options));
    if (paging.skipCounts) return res.json(paging.page(await Email.findAll(options)));
    const [rows, count, unreadCount] = await Promise.all([
        Email.findAll(options),
        Email.count({ where: base }),
        Email.count({ where: { [Op.and]: [base, unread] } }),
    ]);
    return res.json({ ...paging.page(rows, count), unreadCount });
}

function listFailure(res, error) {
    if (error instanceof InvalidCursorError) return res.status(400).json({ error: error.message });
    console.error('[API] Get emails error:', error);
    res.status(500).json({ error: 'Failed to fetch emails' });
}

router.get('/emails/my-tasks', authMiddleware, requirePermission(PERMISSIONS.EMAIL_VIEW), async (req, res) => {
    try {
        await listEmails(req, res, {
            assignedTo: req.user.id, status: { [Op.ne]: 'resolved' }, isReplied: false,
        }, 'tasks', true);
    } catch (error) {
        listFailure(res, error);
    }
});

router.get('/emails/my-processed', authMiddleware, requirePermission(PERMISSIONS.EMAIL_VIEW), async (req, res) => {
    try {
        await listEmails(req, res, { assignedTo: req.user.id, isReplied: true }, 'processed', true);
    } catch (error) {
        listFailure(res, error);
    }
});

router.get('/emails', authMiddleware, requirePermission(PERMISSIONS.EMAIL_VIEW), async (req, res) => {
    try {
        const { accountId, folder } = req.query;
        const where = {};
        if (accountId) where.accountId = Number.parseInt(accountId, 10) || accountId;
        if (folder) {
            if (isSentFolder(folder)) {
                where.folder = { [Op.in]: [...new Set([...SENT_FOLDERS, 'SENT', folder])] };
            } else {
                where.folder = folder;
            }
        }

        // Exclude outgoing emails from inbox and other folders
        // Only show outgoing emails in Sent folders
        if (!folder || !isSentFolder(folder)) {
            where.direction = { [Op.or]: [null, 'incoming'] };
        }

        await listEmails(req, res, where, 'folder');
    } catch (error) {
        listFailure(res, error);
    }
});
// Get email conversation thread by RFC headers and local reply relation (two-round expansion)
router.get('/emails/:id/thread', authMiddleware, requirePermission(PERMISSIONS.EMAIL_VIEW), requireOperationalEmail, async (req, res) => {
    try {
        const {view,itemId} = req.query || {};
        if (view !== undefined) {
            if (view !== 'item' && view !== 'summary') return res.status(400).json({error:'Invalid thread view'});
            const result = await getThreadView(req.params.id,view,itemId);
            if (!result) return res.status(404).json({error:'Email not found'});
            return res.json(view === 'item' ? await serializeEmailWithAttachmentCacheStatus(await require('../../services/historyProjection').display(result)) : result);
        }
        const thread = await getEmailThread(req.params.id);
        if (!thread) {
            return res.status(404).json({ error: 'Email not found' });
        }

        res.json({
            emailId: thread.seed.id,
            count: thread.emails.length,
            results: await Promise.all(thread.emails.map(serializeEmailWithAttachmentCacheStatus)),
        });
    } catch (error) {
        console.error('[API] Get email thread error:', error);
        res.status(500).json({ error: 'Failed to fetch email thread' });
    }
});

// Get sender-level customer note and read-only historical per-email notes
router.get('/emails/:id/sender-note', authMiddleware, requirePermission(PERMISSIONS.EMAIL_VIEW), requireOperationalEmail, async (req, res) => {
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
router.put('/emails/:id/sender-note', authMiddleware, requirePermission(PERMISSIONS.EMAIL_WRITE), requireMutableOperationalEmail, async (req, res) => {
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
router.get('/emails/:id', authMiddleware, requirePermission(PERMISSIONS.EMAIL_VIEW), requireOperationalEmail, async (req, res) => {
    try {
        const email = await Email.findByPk(req.params.id, {
            include: [
                {
                    model: MailAccount,
                    attributes: ['email'],
                    where: { removedAt: null },
                    required: true,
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
                const queue=require('../../services/backgroundCommands');
                if (queue.web()) await queue.submit('body',{id:email.id,accountId:email.accountId});
                else imapSync.queueBodyFetch(email.id, {
                    accountId: email.accountId,
                    reason: 'api_get_email',
                    source: 'api',
                });
            } catch (err) {
                console.warn('[API] Enqueue email body backfill failed:', err.message);
            }
        }

        // Mark as read
        if (!email.isRead) {
            await email.update({ isRead: true });
        }

        res.json(await serializeEmailWithAttachmentCacheStatus(await require('../../services/historyProjection').display(email)));
    } catch (error) {
        console.error('[API] Get email error:', error);
        res.status(500).json({ error: 'Failed to fetch email' });
    }
});

// Remote images in email HTML are loaded through this server so senders cannot track opens or the office IP.
// The browser gets a short-lived, per-email token (an <img> cannot send the Authorization header).
router.post('/emails/:id/remote-image-token', authMiddleware, requirePermission('email:view'), requireOperationalEmail, (req, res) => {
    res.json({
        token: issueScopedAccessToken(req.user, {
            purpose: SCOPED_ACCESS_PURPOSES.REMOTE_IMAGE,
            resource: String(req.params.id),
            expiresIn: '30m',
        }),
        expiresIn: 1800,
    });
});

// Single per-email short-lived token for externalized inline raster images (/api/uploads/mail-inline/:refId).
router.post('/emails/:id/inline-image-token', authMiddleware, requirePermission(PERMISSIONS.EMAIL_VIEW), requireOperationalEmail, (req, res) => {
    const emailId = String(req.params.id);
    res.json({
        token: issueScopedAccessToken(req.user, {
            purpose: SCOPED_ACCESS_PURPOSES.MAIL_INLINE_IMAGE,
            resource: emailId,
            expiresIn: '10m',
        }),
        expiresIn: 600,
        expiresInSeconds: 600,
        purpose: SCOPED_ACCESS_PURPOSES.MAIL_INLINE_IMAGE,
        resource: emailId,
    });
});

router.get('/emails/:id/remote-image', async (req, res) => {
    const rawUrl = typeof req.query.u === 'string' ? req.query.u : '';
    const scopedToken = typeof req.query.access_token === 'string' ? req.query.access_token : null;
    try {
        const user = await authenticateScopedAccessToken(scopedToken, {
            purpose: SCOPED_ACCESS_PURPOSES.REMOTE_IMAGE,
            resource: String(req.params.id),
        });
        if (!hasPermission(user, 'email:view')) {
            return res.status(403).json({ error: '没有查看邮件的权限' });
        }
        const email = await findOperationalEmailByPk(req.params.id, { attributes: ['id', 'htmlBody'] });
        if (!email) return res.status(404).json({ error: '邮件不存在' });
        const url = parseRemoteUrl(rawUrl).toString();
        if (!isReferencedByEmail(rawUrl, email.htmlBody) && !isReferencedByEmail(url, email.htmlBody)) {
            return res.status(403).json({ error: '图片不属于这封邮件' });
        }
        const image = await fetchRemoteImage(url);
        res.setHeader('Content-Type', image.contentType);
        res.setHeader('Content-Length', String(image.body.length));
        res.setHeader('Cache-Control', 'private, max-age=86400');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
        res.setHeader('Content-Disposition', 'inline');
        return res.end(image.body);
    } catch (error) {
        const status = Number.isInteger(error.status) ? error.status : 502;
        return res.status(status).json({ error: status === 401 ? '短期访问令牌无效或已过期' : '图片无法加载' });
    }
});

// Get same-sender emails within 24h window
router.get('/emails/:id/same-sender', authMiddleware, requirePermission(PERMISSIONS.EMAIL_VIEW), requireOperationalEmail, async (req, res) => {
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
router.post('/emails/:id/fetch-attachments', authMiddleware, requirePermission(PERMISSIONS.EMAIL_WRITE), requireMutableOperationalEmail, async (req, res) => {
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
        res.json({ success: true, ...result, email: await serializeEmailWithAttachmentCacheStatus(email) });
    } catch (error) {
        console.error('[API] Fetch attachments error:', error);
        res.status(500).json({ error: error.message || 'Failed to fetch attachments' });
    }
});

// Assign email to eligible agent or opted-in support member
router.post('/emails/:id/assign', authMiddleware, requirePermission(PERMISSIONS.EMAIL_ASSIGN), requireMutableOperationalEmail, async (req, res) => {
    try {
        if (!req.body || !Object.prototype.hasOwnProperty.call(req.body, 'agentId')) {
            return res.status(400).json({
                code: 'INVALID_ASSIGNEE',
                error: '缺少指派目标参数',
            });
        }
        const { agentId } = req.body;
        const assignment = await assignEmailToAgent({
            emailId: req.params.id,
            agentId,
            actorUserId: req.user?.id ?? null,
            source: 'email_assign',
            markStatusAssigned: true,
            requiredActorPermissions: [PERMISSIONS.EMAIL_ASSIGN],
        });

        if (!assignment) {
            return res.status(404).json({ error: 'Email not found' });
        }

        console.log(`[API] Synced assignment to tickets for email #${assignment.email.id} (tickets updated: ${assignment.updatedTicketIds.length})`);

        res.json({ success: true, email: await serializeAssignment(assignment.email) });
    } catch (error) {
        if (error?.status === 400 || error?.status === 401 || error?.status === 403) {
            return res.status(error.status).json({
                code: error.code || (error.status === 400 ? 'INVALID_ASSIGNEE' : 'PERMISSION_DENIED'),
                error: error.message,
            });
        }
        console.error('[API] Assign email error:', error);
        res.status(500).json({ error: 'Failed to assign email' });
    }
});

// Sync email category and status to associated tickets
router.post('/emails/:id/sync-to-tickets', authMiddleware, requirePermission(PERMISSIONS.EMAIL_WRITE), requireMutableOperationalEmail, async (req, res) => {
    try {
        const { category, status } = req.body;
        const syncResult = await syncEmailCategoryAndStatusToTickets({
            emailId: req.params.id,
            category,
            status,
            actorUserId: req.user?.id,
            requiredPermissions: [PERMISSIONS.EMAIL_WRITE],
            recordManualHandlingEvent: recordManualHandlingEventForEmail,
        });

        if (!syncResult) {
            return res.status(404).json({ error: 'Email not found' });
        }

        console.log(`[API] Synced category/status to ${syncResult.affectedRows} tickets for email #${syncResult.email.id}`);

        res.json({
            success: true,
            updatedTickets: syncResult.affectedRows,
            category,
            status,
        });
    } catch (error) {
        if (error?.status === 401 || error?.status === 403) {
            return res.status(error.status).json({
                code: error.code || 'PERMISSION_DENIED',
                error: error.message,
            });
        }
        console.error('[API] Sync to tickets error:', error);
        res.status(500).json({ error: 'Failed to sync to tickets' });
    }
});

module.exports = router;
