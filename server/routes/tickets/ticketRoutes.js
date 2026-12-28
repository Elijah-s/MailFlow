const express = require('express');
const router = express.Router();
const { EmailTicket, Email, EmailProcessingEvent, SenderNote, User, sequelize } = require('../../models');
const { Op, literal } = require('sequelize');
const { ticketHasNotes } = require('../../services/emailNoteSql');
const { normalizeCustomerEmail } = require('../../services/senderNoteService');
const { beijingDateRange } = require('../../utils/beijingDateRange');
const { authMiddleware } = require('../../middleware/auth');
const { requirePermission, PERMISSIONS } = require('../../middleware/permissions');
const { buildIncomingInScopeEmailWhere } = require('../../utils/inScope');
const { buildOperationalEmailWhere } = require('../../services/mailAccountLifecycleService');
const {
    HANDLING_EVENT_TYPE_VALUES,
    resolveOperationalAccountId,
    assertEmailOperational,
    findTicketWithOperationalEmail,
    sendRouteError,
    applyTicketDisplayHandlers,
} = require('./shared');

// Tickets only include incoming messages. Look up just the unique account/address pairs on this page.
async function attachSenderNotePreviews(tickets) {
    const pairs = new Map();
    const keys = tickets.map(({ email }) => {
        const address = normalizeCustomerEmail(email?.from);
        if (!address) return null;
        const key = email.accountId + ':' + address;
        pairs.set(key, { accountId: email.accountId, normalizedSenderEmail: address });
        return key;
    });
    const notes = pairs.size ? await SenderNote.findAll({
        attributes: ['accountId', 'normalizedSenderEmail', 'note'],
        where: { [Op.or]: [...pairs.values()] }, raw: true,
    }) : [];
    const previews = new Map(notes.map(row => [row.accountId + ':' + row.normalizedSenderEmail, row.note?.trim()]));
    tickets.forEach(({ email }, index) => {
        if (email) email.senderNotePreview = previews.get(keys[index]) || null;
    });
}

/**
 * GET /api/tickets
 * Get tickets with filters and pagination
 * Query params: status, category, assignedTo, startDate, endDate, from, page (default 1), limit (default 15)
 *
 * assignedTo includes direct assignments, replies and handling events.
 */
router.get('/tickets', authMiddleware, requirePermission(PERMISSIONS.EMAIL_VIEW), async (req, res) => {
    try {
        const { status, category, assignedTo, startDate, endDate, from, content, handlingStatus, accountId, hasNotes } = req.query;
        const scopedAccountId = await resolveOperationalAccountId(accountId);

        // Parse pagination params with defaults
        const page = Math.max(1, Number(req.query.page) || 1);
        const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 15));
        const offset = (page - 1) * limit;

        // Build where clause
        const where = {};
        const bind = {};
        function filterValue(key, value) {
            bind[key] = value;
            return literal('$' + key);
        }
        if (status) where.status = { [Op.eq]: filterValue('status', status) };
        if (category) where.category = { [Op.eq]: filterValue('category', category) };
        if (startDate || endDate) {
            const { start, endExclusive, endInclusive } = beijingDateRange(startDate, endDate);
            where.receivedAt = {};
            if (start) where.receivedAt[Op.gte] = start;
            if (endExclusive) where.receivedAt[Op.lt] = endExclusive;
            else if (endInclusive) where.receivedAt[Op.lte] = endInclusive;
        }
        // Sender filter - search in related email's from field
        if (from) {
            where['$email.from$'] = { [Op.like]: filterValue('fromPattern', `%${from}%`) };
        }
        // Content filter - search in related email's body and preview fields
        if (content && String(content).trim()) {
            const contentTerm = filterValue('contentPattern', `%${String(content).trim()}%`);
            where[Op.and] = [
                ...(where[Op.and] || []),
                {
                    [Op.or]: [
                        { '$email.body$': { [Op.iLike]: contentTerm } },
                        { '$email.preview$': { [Op.iLike]: contentTerm } }
                    ]
                }
            ];
        }
        // Handling status filter - search in related email's handlingStatus field
        if (handlingStatus) {
            where['$email.handlingStatus$'] = { [Op.eq]: filterValue('handlingStatus', handlingStatus) };
        }
        // Notes filter - filter by whether email has notes
        if (hasNotes === 'yes' || hasNotes === 'no') {
            where[Op.and] = [...(where[Op.and] || []), literal(hasNotes === 'yes' ? ticketHasNotes : 'NOT ' + ticketHasNotes)];
        }

        // Build email where clause with optional accountId filter
        // By default, exclude spam category tickets (unless explicitly filtering for spam)
        const emailBaseWhere = {
            ...(scopedAccountId ? { accountId: scopedAccountId } : {}),
            ...(category !== 'spam' ? { category: { [Op.or]: [{ [Op.ne]: 'spam' }, { [Op.is]: null }] } } : {})
        };

        if (assignedTo) {
            const assignedUserId = Number(assignedTo);
            if (!Number.isSafeInteger(assignedUserId) || assignedUserId <= 0) {
                return res.status(400).json({ error: '处理人编号无效' });
            }
            where[Op.or] = [
                { assignedTo: assignedUserId },
                literal(`EXISTS (
                    SELECT 1 FROM "Emails" AS reply
                    JOIN "MailAccounts" AS account ON account."id" = reply."accountId" AND account."removedAt" IS NULL
                    WHERE reply."replyTo" = "EmailTicket"."emailId"
                      AND reply."direction" = 'outgoing' AND reply."sentBy" = $ticketActor
                )`),
                literal(`EXISTS (
                    SELECT 1 FROM "EmailProcessingEvents" AS event
                    WHERE event."ticketId" = "EmailTicket"."id" AND event."actorUserId" = $ticketActor
                      AND event."eventType" = ANY($handlingEvents::text[])
                )`),
            ];
            bind.ticketActor = assignedUserId;
            bind.handlingEvents = HANDLING_EVENT_TYPE_VALUES;
        }

        // Query with pagination
        const options = {
            where, bind,
            include: [
                {
                    model: Email,
                    as: 'email',
                    required: true,
                    where: buildOperationalEmailWhere(buildIncomingInScopeEmailWhere(emailBaseWhere)),
                    attributes: [
                        'id', 'accountId', 'subject', 'from', 'receivedAt', 'folder', 'category', 'handlingStatus',
                        'isReplied', 'isForwarded', 'preview', 'notes', [literal(ticketHasNotes), 'hasNotes'],
                    ],
                },
                { model: User, as: 'assignee', attributes: ['id', 'displayName'] }
            ],
            order: [['receivedAt', 'DESC NULLS LAST'], ['id', 'DESC']],
            limit,
            offset,
        };
        // PostgreSQL overestimates correlated subplan costs and spends more time compiling
        // than running this paged query. Limit the change to this transaction only.
        const { count, rows } = assignedTo && sequelize.getDialect() === 'postgres'
            ? await sequelize.transaction(async transaction => {
                await sequelize.query('SET LOCAL jit = off', { transaction });
                return EmailTicket.findAndCountAll({ ...options, transaction });
            })
            : await EmailTicket.findAndCountAll(options);

        const ticketRows = rows.map(ticket => ticket.toJSON());
        const pageEmailIds = [...new Set(ticketRows.map(ticket => ticket.email?.id).filter(Boolean))];
        const pageTicketIds = [...new Set(ticketRows.map(ticket => ticket.id).filter(Boolean))];

        await attachSenderNotePreviews(ticketRows);
        const outgoingReplies = pageEmailIds.length === 0 ? [] : await Email.findAll({
            attributes: ['id', 'replyTo', 'sentBy', 'sentAt', 'createdAt'],
            where: buildOperationalEmailWhere({
                replyTo: { [Op.in]: pageEmailIds },
                direction: 'outgoing',
                sentBy: { [Op.not]: null }
            }),
            include: [{ model: User, as: 'sender', attributes: ['id', 'displayName'] }],
            order: [['replyTo', 'ASC'], ['sentAt', 'ASC'], ['createdAt', 'ASC'], ['id', 'ASC']]
        });

        const handlingEvents = pageTicketIds.length === 0 ? [] : await EmailProcessingEvent.findAll({
            attributes: ['id', 'ticketId', 'actorUserId', 'eventType', 'eventAt'],
            where: {
                ticketId: { [Op.in]: pageTicketIds },
                actorUserId: { [Op.not]: null },
                eventType: { [Op.in]: HANDLING_EVENT_TYPE_VALUES }
            },
            include: [{ model: User, as: 'actor', attributes: ['id', 'displayName'] }],
            order: [['ticketId', 'ASC'], ['eventAt', 'DESC'], ['id', 'DESC']]
        });

        const ticketsWithHandlers = applyTicketDisplayHandlers(ticketRows, outgoingReplies, handlingEvents);

        // Return structured response
        res.json({
            tickets: ticketsWithHandlers,
            total: count,
            page,
            limit,
            totalPages: Math.ceil(count / limit)
        });
    } catch (error) {
        console.error('[Tickets API] Get all error:', error);
        sendRouteError(res, error, '获取工单列表失败');
    }
});

/**
 * GET /api/emails/:emailId/tickets
 * Get all tickets for specific email
 */
router.get('/emails/:emailId/tickets', authMiddleware, requirePermission(PERMISSIONS.EMAIL_VIEW), async (req, res) => {
    try {
        const emailId = await assertEmailOperational(req.params.emailId);
        const tickets = await EmailTicket.findAll({
            where: { emailId },
            include: [
                { model: User, as: 'assignee', attributes: ['id', 'displayName'] }
            ],
            order: [['createdAt', 'DESC']]
        });

        res.json(tickets);
    } catch (error) {
        console.error('[Tickets API] Get email tickets error:', error);
        sendRouteError(res, error, '获取邮件工单失败');
    }
});

/**
 * GET /api/tickets/:id
 * Get single ticket
 */
router.get('/tickets/:id', authMiddleware, requirePermission(PERMISSIONS.EMAIL_VIEW), async (req, res) => {
    try {
        const ticket = await findTicketWithOperationalEmail(req.params.id, {
            emailInclude: {},
            include: [
                { model: User, as: 'assignee', attributes: ['id', 'displayName'] }
            ]
        });

        if (!ticket) {
            return res.status(404).json({ error: '工单不存在' });
        }

        res.json(ticket);
    } catch (error) {
        console.error('[Tickets API] Get one error:', error);
        sendRouteError(res, error, '获取工单失败');
    }
});

/**
 * POST /api/tickets
 * Create new ticket (auto-called by IMAP sync)
 */
router.post('/tickets', authMiddleware, requirePermission(PERMISSIONS.EMAIL_WRITE), async (req, res) => {
    try {
        const { emailId, receivedAt } = req.body;

        if (!emailId) {
            return res.status(400).json({ error: 'emailId is required' });
        }
        const operationalEmailId = await assertEmailOperational(emailId);

        const ticket = await EmailTicket.create({
            emailId: operationalEmailId,
            receivedAt: receivedAt || new Date(),
            status: 'open'
        });

        console.log(`[Tickets API] Created ticket #${ticket.id} for email #${emailId}`);
        res.status(201).json(ticket);
    } catch (error) {
        console.error('[Tickets API] Create error:', error);
        sendRouteError(res, error, '创建工单失败');
    }
});

module.exports = router;
