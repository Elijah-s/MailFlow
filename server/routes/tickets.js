const express = require('express');
const { EmailTicket, EmailCategory, Email, User, EmailTicketAssignment, sequelize } = require('../models');
const { Op } = require('sequelize');
const { authMiddleware } = require('../middleware/auth');
const { requirePermission, PERMISSIONS } = require('../middleware/permissions');
const { buildIncomingInScopeEmailWhere, buildIncomingInboxEmailWhere, IN_SCOPE_FOLDERS, OUT_OF_SCOPE_FOLDERS } = require('../utils/inScope');
const conversationStats = require('../services/conversationStats');

const router = express.Router();

/**
 * GET /api/categories
 * Get all active email categories
 */
router.get('/categories', async (req, res) => {
    try {
        const categories = await EmailCategory.findAll({
            where: { isActive: true },
            order: [['sortOrder', 'ASC']]
        });
        res.json(categories);
    } catch (error) {
        console.error('[Categories API] Get all error:', error);
        res.status(500).json({ error: '获取问题类型失败' });
    }
});

/**
 * POST /api/categories
 * Create new category (admin only)
 */
router.post('/categories', authMiddleware, requirePermission(PERMISSIONS.SYSTEM_CONFIG), async (req, res) => {
    try {
        const { name, displayName, color, icon, sortOrder } = req.body;

        const category = await EmailCategory.create({
            name,
            displayName,
            color,
            icon,
            sortOrder: sortOrder || 0
        });

        res.status(201).json(category);
    } catch (error) {
        console.error('[Categories API] Create error:', error);
        res.status(500).json({ error: '创建问题类型失败' });
    }
});

/**
 * GET /api/tickets
 * Get tickets with filters and pagination
 * Query params: status, category, assignedTo, startDate, endDate, from, page (default 1), limit (default 15)
 * 
 * Note: assignedTo filter matches BOTH:
 *   - Tickets where assignedTo = userId (assigned tickets)
 *   - Tickets where the user replied to the email (replier)
 */
router.get('/tickets', authMiddleware, async (req, res) => {
    try {
        const { status, category, assignedTo, startDate, endDate, from, handlingStatus, accountId, hasNotes } = req.query;

        // Parse pagination params with defaults
        const page = Math.max(1, Number(req.query.page) || 1);
        const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 15));
        const offset = (page - 1) * limit;

        // Build where clause
        const where = {};
        if (status) where.status = status;
        if (category) where.category = category;
        // Note: assignedTo is handled separately below with OR logic
        if (startDate || endDate) {
            where.receivedAt = {};
            if (startDate) {
                const d = new Date(startDate);
                if (String(startDate).length === 10) d.setHours(0, 0, 0, 0);
                where.receivedAt[Op.gte] = d;
            }
            if (endDate) {
                const d = new Date(endDate);
                // Include the full end day when client sends YYYY-MM-DD.
                if (String(endDate).length === 10) d.setHours(23, 59, 59, 999);
                where.receivedAt[Op.lte] = d;
            }
        }
        // Sender filter - search in related email's from field
        if (from) {
            where['$email.from$'] = { [Op.like]: `%${from}%` };
        }
        // Handling status filter - search in related email's handlingStatus field
        if (handlingStatus) {
            where['$email.handlingStatus$'] = handlingStatus;
        }
        // Notes filter - filter by whether email has notes
        if (hasNotes === 'yes') {
            where['$email.notes$'] = { [Op.and]: [{ [Op.not]: null }, { [Op.ne]: '' }] };
        } else if (hasNotes === 'no') {
            where['$email.notes$'] = { [Op.or]: [{ [Op.eq]: null }, { [Op.eq]: '' }] };
        }

        // Build email where clause with optional accountId filter
        // By default, exclude spam category tickets (unless explicitly filtering for spam)
        const emailBaseWhere = {
            ...(accountId ? { accountId: Number(accountId) } : {}),
            ...(category !== 'spam' ? { category: { [Op.or]: [{ [Op.ne]: 'spam' }, { [Op.is]: null }] } } : {})
        };

        // Handle assignedTo filter: match BOTH assigned tickets AND replied tickets
        let repliedEmailIds = [];
        if (assignedTo) {
            // Find all emails that this user has replied to
            const repliedEmails = await Email.findAll({
                attributes: ['replyTo'],
                where: {
                    direction: 'outgoing',
                    sentBy: Number(assignedTo),
                    replyTo: { [Op.not]: null }
                },
                raw: true
            });
            repliedEmailIds = repliedEmails.map(e => e.replyTo).filter(Boolean);

            // Use OR: assignedTo = userId OR emailId in repliedEmailIds
            if (repliedEmailIds.length > 0) {
                where[Op.or] = [
                    { assignedTo: Number(assignedTo) },
                    { emailId: { [Op.in]: repliedEmailIds } }
                ];
            } else {
                // No replied emails, just filter by assignedTo
                where.assignedTo = Number(assignedTo);
            }
        }

        // Query with pagination
        const { count, rows } = await EmailTicket.findAndCountAll({
            where,
            include: [
                {
                    model: Email,
                    as: 'email',
                    required: true,
                    where: buildIncomingInScopeEmailWhere(emailBaseWhere),
                    attributes: ['id', 'subject', 'from', 'receivedAt', 'folder', 'category', 'handlingStatus', 'isReplied', 'preview', 'notes'],
                },
                { model: User, as: 'assignee', attributes: ['id', 'displayName'] }
            ],
            order: [['receivedAt', 'DESC']],
            limit,
            offset
        });

        // For each ticket, find the actual replier from outgoing emails
        const ticketsWithReplier = await Promise.all(rows.map(async (ticket) => {
            const ticketData = ticket.toJSON();

            // Find the first outgoing reply to this email
            if (ticketData.email?.id) {
                const outgoingReply = await Email.findOne({
                    where: {
                        replyTo: ticketData.email.id,
                        direction: 'outgoing',
                        sentBy: { [Op.not]: null }
                    },
                    include: [{ model: User, as: 'sender', attributes: ['id', 'displayName'] }],
                    order: [['sentAt', 'ASC']]
                });

                ticketData.replier = outgoingReply?.sender || null;
            } else {
                ticketData.replier = null;
            }

            return ticketData;
        }));

        // Return structured response
        res.json({
            tickets: ticketsWithReplier,
            total: count,
            page,
            limit,
            totalPages: Math.ceil(count / limit)
        });
    } catch (error) {
        console.error('[Tickets API] Get all error:', error);
        res.status(500).json({ error: '获取工单列表失败' });
    }
});

/**
 * GET /api/emails/:emailId/tickets
 * Get all tickets for specific email
 */
router.get('/emails/:emailId/tickets', authMiddleware, async (req, res) => {
    try {
        const tickets = await EmailTicket.findAll({
            where: { emailId: req.params.emailId },
            include: [
                { model: User, as: 'assignee', attributes: ['id', 'displayName'] }
            ],
            order: [['createdAt', 'DESC']]
        });

        res.json(tickets);
    } catch (error) {
        console.error('[Tickets API] Get email tickets error:', error);
        res.status(500).json({ error: '获取邮件工单失败' });
    }
});

/**
 * GET /api/tickets/:id
 * Get single ticket
 */
router.get('/tickets/:id', authMiddleware, async (req, res) => {
    try {
        const ticket = await EmailTicket.findByPk(req.params.id, {
            include: [
                { model: Email, as: 'email' },
                { model: User, as: 'assignee', attributes: ['id', 'displayName'] }
            ]
        });

        if (!ticket) {
            return res.status(404).json({ error: '工单不存在' });
        }

        res.json(ticket);
    } catch (error) {
        console.error('[Tickets API] Get one error:', error);
        res.status(500).json({ error: '获取工单失败' });
    }
});

/**
 * POST /api/tickets
 * Create new ticket (auto-called by IMAP sync)
 */
router.post('/tickets', authMiddleware, async (req, res) => {
    try {
        const { emailId, receivedAt } = req.body;

        if (!emailId) {
            return res.status(400).json({ error: 'emailId is required' });
        }

        const ticket = await EmailTicket.create({
            emailId,
            receivedAt: receivedAt || new Date(),
            status: 'open'
        });

        console.log(`[Tickets API] Created ticket #${ticket.id} for email #${emailId}`);
        res.status(201).json(ticket);
    } catch (error) {
        console.error('[Tickets API] Create error:', error);
        res.status(500).json({ error: '创建工单失败' });
    }
});

/**
 * PATCH /api/tickets/:id
 * Update ticket (category, priority, status, notes)
 */
router.patch('/tickets/:id', authMiddleware, async (req, res) => {
    try {
        const ticket = await EmailTicket.findByPk(req.params.id);

        if (!ticket) {
            return res.status(404).json({ error: '工单不存在' });
        }

        const { category, handlingStatus, priority, status, notes, assignedTo } = req.body;
        const previousAssignedTo = ticket.assignedTo;
        const updates = {};
        const now = new Date();

        if (category !== undefined) updates.category = category;
        if (priority !== undefined) updates.priority = priority;
        if (notes !== undefined) updates.notes = notes;

        // Status transitions with timestamps
        if (status !== undefined && status !== ticket.status) {
            updates.status = status;

            if (status === 'in_progress' && !ticket.assignedAt) {
                updates.assignedAt = new Date();
            }
            if (status === 'resolved' && !ticket.resolvedAt) {
                updates.resolvedAt = new Date();
                // Calculate resolution time
                if (ticket.receivedAt) {
                    const minutes = Math.round((new Date() - new Date(ticket.receivedAt)) / 60000);
                    updates.resolutionTime = minutes;
                }
            }
            if (status === 'closed' && !ticket.closedAt) {
                updates.closedAt = new Date();
            }
        }

        // Assignment
        if (assignedTo !== undefined && assignedTo !== ticket.assignedTo) {
            updates.assignedTo = assignedTo;
            if (!ticket.assignedAt) {
                updates.assignedAt = new Date();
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

        await ticket.update(updates);

        // Record assignment event (for agent statistics)
        if (assignedTo !== undefined && assignedTo !== previousAssignedTo && assignedTo !== null) {
            try {
                await EmailTicketAssignment.create({
                    ticketId: ticket.id,
                    assigneeId: assignedTo,
                    assignedByUserId: req.user?.id ?? null,
                    assignedAt: new Date(),
                });
            } catch (err) {
                console.error('[Tickets API] Failed to record assignment event:', err);
            }
        }

        // Keep Email.category consistent with ticket.category (single source of truth for manual classification)
        if (category !== undefined) {
            await Email.update(
                { category },
                { where: { id: ticket.emailId } }
            );
        }

        // Keep Email.handlingStatus consistent when edited from ticket center
        if (handlingStatus !== undefined) {
            const emailUpdates = { handlingStatus };

            // If a terminal handling status is set, also mark the email as resolved/replied.
            if (handlingStatus === 'on_hold' || handlingStatus === 'replied_closed' || handlingStatus === 'replied_followup') {
                emailUpdates.status = 'resolved';
                emailUpdates.isReplied = true;
            }

            await Email.update(emailUpdates, { where: { id: ticket.emailId } });
        }

        // Reload with associations
        const updatedTicket = await EmailTicket.findByPk(ticket.id, {
            include: [
                { model: User, as: 'assignee', attributes: ['id', 'displayName'] }
            ]
        });

        console.log(`[Tickets API] Updated ticket #${ticket.id}`);
        res.json(updatedTicket);
    } catch (error) {
        console.error('[Tickets API] Update error:', error);
        res.status(500).json({ error: '更新工单失败' });
    }
});

/**
 * GET /api/statistics/tickets
 * Get ticket statistics
 */
router.get('/statistics/tickets', authMiddleware, async (req, res) => {
    try {
        const { startDate, endDate, groupBy } = req.query;
        const where = {};

        if (startDate || endDate) {
            where.receivedAt = {};
            if (startDate) where.receivedAt[Op.gte] = new Date(startDate);
            if (endDate) where.receivedAt[Op.lte] = new Date(endDate);
        }

        // Basic counts
        const totalTickets = await EmailTicket.count({ where });
        const openTickets = await EmailTicket.count({ where: { ...where, status: 'open' } });
        const resolvedTickets = await EmailTicket.count({ where: { ...where, status: 'resolved' } });

        // Today's new tickets (using China timezone UTC+8)
        const now = new Date();
        // Calculate today's start in China timezone
        // China is UTC+8, so we need to offset by 8 hours
        const chinaOffset = 8 * 60 * 60 * 1000; // 8 hours in milliseconds
        const chinaTime = new Date(now.getTime() + chinaOffset);
        const todayStart = new Date(Date.UTC(
            chinaTime.getUTCFullYear(),
            chinaTime.getUTCMonth(),
            chinaTime.getUTCDate()
        ) - chinaOffset); // Convert back to UTC

        console.log(`[Statistics] todayStart (China): ${todayStart.toISOString()}`);

        const todayNew = await EmailTicket.count({
            where: {
                receivedAt: { [Op.gte]: todayStart }
            }
        });

        res.json({
            totalTickets,
            openTickets,
            resolvedTickets,
            todayNew
        });
    } catch (error) {
        console.error('[Tickets API] Statistics error:', error);
        res.status(500).json({ error: '获取统计数据失败' });
    }
});

/**
 * GET /api/statistics/overview
 * Comprehensive dashboard statistics for Data Overview module
 */
router.get('/statistics/overview', authMiddleware, async (req, res) => {
    try {
        const { period = '30d', startDate, endDate, accountId } = req.query;

        // Calculate date range based on period
        const chinaOffset = 8 * 60 * 60 * 1000;
        const now = new Date();
        const chinaTime = new Date(now.getTime() + chinaOffset);

        // Today start in China timezone (for Today's New metric)
        const todayStart = new Date(Date.UTC(
            chinaTime.getUTCFullYear(),
            chinaTime.getUTCMonth(),
            chinaTime.getUTCDate()
        ) - chinaOffset);

        // Determine Period Start and End
        let periodStart;
        let periodEnd = new Date(); // Default to now

        if (startDate && endDate) {
            // 使用 +08:00 后缀构造日期，避免 setHours() 的 UTC 时区陷阱
            periodStart = startDate.length === 10
                ? new Date(startDate + 'T00:00:00+08:00')
                : new Date(startDate);
            periodEnd = endDate.length === 10
                ? new Date(endDate + 'T23:59:59+08:00')
                : new Date(endDate);
        } else {
            // Fallback to presets
            let periodDays = 30;
            if (period === '7d') periodDays = 7;
            else if (period === '90d') periodDays = 90;
            periodStart = new Date(todayStart.getTime() - periodDays * 24 * 60 * 60 * 1000);
        }

        // Build base where clause with optional accountId filter
        const baseWhere = accountId ? { accountId: Number(accountId) } : {};

        // Common Include for EmailTicket -> Email
        // NOTE: for consistency, overview stats use the same in-scope folder logic as tickets.

        // === 1. Summary Metrics (Source Data) ===
        // Total Received (Incoming) - Only count INBOX emails
        const totalReceived = await Email.count({
            where: buildIncomingInboxEmailWhere(baseWhere)
        });

        // Total Sent (Outgoing)
        const totalSent = await Email.count({
            where: {
                ...baseWhere,
                direction: 'outgoing',
                folder: { [Op.notIn]: ['Trash', 'Deleted'] }
            }
        });

        // Today New (Incoming) - Only count INBOX emails
        const todayNew = await Email.count({
            where: buildIncomingInboxEmailWhere({ ...baseWhere, receivedAt: { [Op.gte]: todayStart } })
        });

        // Pending (Incoming & Pending Status)
        const pendingCount = await Email.count({
            where: buildIncomingInScopeEmailWhere({ ...baseWhere, status: 'pending' })
        });

        // Replied Rate is less relevant if we show Total Sent, but let's keep it based on ratio
        // or remove it? User asked for "Total Received, Total Sent, Pending, Today New".
        // I will return these 4.

        // === 2. Trend Data (daily) ===
        // Only count incoming emails in inbox folders
        const trendData = await Email.findAll({
            attributes: [
                [sequelize.literal("DATE(\"receivedAt\" + INTERVAL '8 hours')"), 'date'],
                [sequelize.fn('COUNT', sequelize.col('id')), 'received']
            ],
            where: buildIncomingInboxEmailWhere({
                ...baseWhere,
                receivedAt: {
                    [Op.gte]: periodStart,
                    [Op.lte]: periodEnd
                }
            }),
            group: [sequelize.literal("DATE(\"receivedAt\" + INTERVAL '8 hours')")],
            order: [[sequelize.literal("DATE(\"receivedAt\" + INTERVAL '8 hours')"), 'ASC']],
            raw: true
        });

        const trend = {
            labels: trendData.map(d => d.date),
            received: trendData.map(d => parseInt(d.received) || 0)
        };

        // === 3. Category Distribution ===
        // Count Emails per Email Category (date range should follow Email.receivedAt)
        const categoryStats = await Email.findAll({
            attributes: [
                [sequelize.col('category'), 'category'],
                [sequelize.fn('COUNT', sequelize.col('Email.id')), 'count']
            ],
            where: buildIncomingInScopeEmailWhere({
                ...baseWhere,
                receivedAt: {
                    [Op.gte]: periodStart,
                    [Op.lte]: periodEnd
                }
            }),
            group: [sequelize.col('category')],
            raw: true
        });

        const looksChinese = (value) => /[\u4e00-\u9fff\u3400-\u4dbf\uff00-\uffef\u3000-\u303f]/.test(String(value || ''));
        const resolveCategoryDisplayName = (key, meta) => {
            if (meta?.displayName) return meta.displayName;
            if (!key || key === 'uncategorized') return '未分类';
            return looksChinese(key) ? key : key; // show raw key to avoid misleading "未设置"
        };
        const normalizeCategoryKey = (value) => {
            const raw = String(value ?? '').trim();
            return raw || 'uncategorized';
        };

        // Get category display info (include inactive so historical categories still display correctly)
        const categories = await EmailCategory.findAll({ raw: true });
        const categoryMap = {};
        categories.forEach(c => { categoryMap[c.name] = c; });

        // Merge categories that should be treated as "uncategorized" to avoid duplicate "未分类" bars.
        const mergedCounts = new Map();
        for (const row of categoryStats) {
            const originalKey = normalizeCategoryKey(row.category);
            const hasMeta = Boolean(categoryMap[originalKey]);
            const normalizedKey = hasMeta || looksChinese(originalKey) ? originalKey : 'uncategorized';
            const prev = mergedCounts.get(normalizedKey) || 0;
            mergedCounts.set(normalizedKey, prev + (parseInt(row.count) || 0));
        }

        // System categories to hide from statistics chart
        const hiddenSystemCategories = ['duplicate', 'uncategorized', 'spam'];

        const categoryDistribution = Array.from(mergedCounts.entries())
            .filter(([key]) => !hiddenSystemCategories.includes(key))
            .map(([key, count]) => {
                const meta = categoryMap[key];
                return {
                    name: key,
                    displayName: resolveCategoryDisplayName(key, meta),
                    count: Number(count) || 0,
                    color: meta?.color || '#95A5A6',
                };
            }).sort((a, b) => b.count - a.count);

        // === 4. Status Distribution ===
        // Count Emails per Handling Status (date range should follow Email.receivedAt)
        const statusStats = await Email.findAll({
            attributes: [
                [sequelize.col('handlingStatus'), 'handlingStatus'],
                [sequelize.fn('COUNT', sequelize.col('Email.id')), 'count']
            ],
            where: buildIncomingInScopeEmailWhere({
                ...baseWhere,
                receivedAt: {
                    [Op.gte]: periodStart,
                    [Op.lte]: periodEnd
                }
            }),
            group: [sequelize.col('handlingStatus')],
            raw: true
        });

        const statusDistribution = {
            replied_closed: 0,
            replied_followup: 0,
            pending_verification: 0,
            on_hold: 0,
            unset: 0
        };

        statusStats.forEach(s => {
            if (s.handlingStatus && statusDistribution.hasOwnProperty(s.handlingStatus)) {
                statusDistribution[s.handlingStatus] = parseInt(s.count) || 0;
            } else {
                statusDistribution.unset += parseInt(s.count) || 0;
            }
        });

        // === 5. Hourly Activity (Heatmap) ===
        // Based on Email Received Time
        const hourlyStats = await sequelize.query(`
            SELECT 
                EXTRACT(HOUR FROM "email"."receivedAt" + INTERVAL '8 hours') as hour,
                COUNT(*) as count
            FROM "Emails" as "email"
            WHERE "email"."direction" = 'incoming'
            AND "email"."folder" IN (:inScopeFolders)
            AND "email"."folder" NOT IN (:outOfScopeFolders)
            AND "email"."receivedAt" >= :periodStart
            AND "email"."receivedAt" <= :periodEnd
            GROUP BY hour
            ORDER BY hour ASC
        `, {
            replacements: { periodStart, periodEnd, inScopeFolders: IN_SCOPE_FOLDERS, outOfScopeFolders: OUT_OF_SCOPE_FOLDERS },
            type: sequelize.QueryTypes.SELECT
        });

        const hourlyActivity = Array(24).fill(0);
        hourlyStats.forEach(stat => {
            hourlyActivity[parseInt(stat.hour)] = parseInt(stat.count);
        });

        // === 6. Response Efficiency (Histogram) ===
        // Base on EmailTicket (Already was)
        const efficiencyStats = await EmailTicket.findAll({
            attributes: [
                [sequelize.literal(`
                    CASE 
                        WHEN "resolutionTime" <= 60 THEN '1h'
                        WHEN "resolutionTime" <= 240 THEN '4h'
                        WHEN "resolutionTime" <= 1440 THEN '24h'
                        ELSE 'more'
                    END
                `), 'bucket'],
                [sequelize.fn('COUNT', sequelize.col('EmailTicket.id')), 'count']
            ],
            include: [{
                model: Email,
                as: 'email',
                where: {
                    ...buildIncomingInScopeEmailWhere()
                },
                attributes: []  // Important: don't select any columns from Email
            }],
            where: {
                resolvedAt: {
                    [Op.gte]: periodStart,
                    [Op.lte]: periodEnd
                },
                resolutionTime: { [Op.not]: null }
            },
            group: ['bucket'],
            raw: true
        });

        const responseEfficiency = {
            '1h': 0,
            '4h': 0,
            '24h': 0,
            'more': 0
        };

        efficiencyStats.forEach(s => {
            if (responseEfficiency.hasOwnProperty(s.bucket)) {
                responseEfficiency[s.bucket] = parseInt(s.count) || 0;
            }
        });

        res.json({
            summary: {
                totalReceived,
                totalSent,
                todayNew,
                pending: pendingCount
            },
            trend,
            categoryDistribution,
            statusDistribution,
            hourlyActivity,
            responseEfficiency,
            period,
            generatedAt: new Date().toISOString()
        });
    } catch (error) {
        console.error('[Statistics] Overview error:', error);
        res.status(500).json({ error: '获取数据总览失败' });
    }
});

/**
 * GET /api/statistics/conversations
 *
 * Management/ops overview based on "会话" rather than raw email count.
 * This avoids the "one user sends multiple emails but only needs one reply" mismatch.
 *
 * Query params:
 * - period: 7d|30d|90d (fallback presets)
 * - startDate, endDate: YYYY-MM-DD (preferred, linked to existing date picker)
 * - accountId: optional account filter
 */
router.get('/statistics/conversations', authMiddleware, async (req, res) => {
    try {
        const { periodStart, periodEnd, asOf, cutoverDate, cutoverApplied, includeLegacy } = conversationStats.resolvePeriodRange(req.query);
        const accountId = req.query.accountId ? Number(req.query.accountId) : null;

        const data = await conversationStats.getConversationOverviewStats({
            accountId,
            periodStart,
            periodEnd,
            asOf,
            inboxFolders: ['INBOX', '收件箱'],
            outOfScopeFolders: OUT_OF_SCOPE_FOLDERS,
        });

        res.json({
            ...data,
            meta: {
                ...(data.meta || {}),
                asOf,
                cutoverDate,
                cutoverApplied,
                includeLegacy,
            },
            range: {
                start: periodStart,
                end: periodEnd,
            },
        });
    } catch (error) {
        console.error('[Statistics] Conversations overview error:', error);
        res.status(500).json({ error: '获取会话统计失败' });
    }
});

/**
 * GET /api/statistics/conversations/incomplete
 *
 * Drill-down list for uncompleted sessions within the selected date range.
 */
router.get('/statistics/conversations/incomplete', authMiddleware, async (req, res) => {
    try {
        const { periodStart, periodEnd, asOf, cutoverDate, cutoverApplied, includeLegacy } = conversationStats.resolvePeriodRange(req.query);
        const accountId = req.query.accountId ? Number(req.query.accountId) : null;
        const page = req.query.page ? Number(req.query.page) : 1;
        const limit = req.query.limit ? Number(req.query.limit) : 50;

        const result = await conversationStats.getIncompleteConversationSessions({
            accountId,
            periodStart,
            periodEnd,
            asOf,
            inboxFolders: ['INBOX', '收件箱'],
            outOfScopeFolders: OUT_OF_SCOPE_FOLDERS,
            page,
            limit,
        });

        res.json({
            ...result,
            meta: {
                asOf,
                cutoverDate,
                cutoverApplied,
                includeLegacy,
            },
            range: {
                start: periodStart,
                end: periodEnd,
            },
        });
    } catch (error) {
        console.error('[Statistics] Conversations incomplete error:', error);
        res.status(500).json({ error: '获取未完成会话列表失败' });
    }
});

/**
 * GET /api/statistics/agents/summary
 * Agent summary statistics (assigned unique tickets / handled unique tickets)
 * Query params:
 *   startDate, endDate (YYYY-MM-DD), or period (default 30d)
 */
router.get('/statistics/agents/summary', authMiddleware, async (req, res) => {
    try {
        const { startDate, endDate, period, accountId } = req.query;

        // 使用 +08:00 后缀构造日期，避免 setHours() 的 UTC 时区陷阱
        const periodEnd = endDate
            ? new Date(endDate + 'T23:59:59+08:00')
            : new Date();

        const periodStart = startDate
            ? new Date(startDate + 'T00:00:00+08:00')
            : new Date(periodEnd.getTime() - (Number(period?.replace?.('d', '')) || 30) * 24 * 60 * 60 * 1000);

        // Build base where clause with optional accountId filter
        const emailBaseWhere = accountId ? { accountId: Number(accountId) } : {};

        // Exclude special users
        const excludedUsernames = (process.env.EXCLUDED_HANDLER_USERNAMES || '').split(',').filter(Boolean);

        const users = await User.findAll({
            where: {
                username: { [Op.notIn]: excludedUsernames },
            },
            attributes: ['id', 'username', 'displayName', 'role', 'department'],
            order: [['role', 'DESC'], ['displayName', 'ASC']],
            raw: true,
        });

        const userMap = new Map(users.map(u => [u.id, u]));

        // Assigned unique tickets per assignee (date by assignment event)
        const assignedRows = await EmailTicketAssignment.findAll({
            attributes: [
                [sequelize.col('assigneeId'), 'assigneeId'],
                [sequelize.fn('COUNT', sequelize.fn('DISTINCT', sequelize.col('EmailTicketAssignment.ticketId'))), 'assignedTicketCount'],
            ],
            where: {
                assignedAt: { [Op.gte]: periodStart, [Op.lte]: periodEnd },
                assigneeId: { [Op.in]: users.map(u => u.id) },
            },
            include: [
                {
                    model: EmailTicket,
                    as: 'ticket',
                    required: true,
                    attributes: [],
                    include: [
                        {
                            model: Email,
                            as: 'email',
                            required: true,
                            attributes: [],
                            where: buildIncomingInScopeEmailWhere(emailBaseWhere),
                        },
                    ],
                },
            ],
            group: [sequelize.col('assigneeId')],
            raw: true,
        });

        const assignedCountByAssignee = new Map(
            assignedRows.map(r => [Number(r.assigneeId), Number(r.assignedTicketCount) || 0])
        );

        // Handled unique tickets per assignee (within the assigned ticket set in range)
        const handledStatuses = ['replied_closed', 'replied_followup', 'pending_verification', 'on_hold'];
        const handledRows = await EmailTicketAssignment.findAll({
            attributes: [
                [sequelize.col('assigneeId'), 'assigneeId'],
                [sequelize.fn('COUNT', sequelize.fn('DISTINCT', sequelize.col('EmailTicketAssignment.ticketId'))), 'handledTicketCount'],
            ],
            where: {
                assignedAt: { [Op.gte]: periodStart, [Op.lte]: periodEnd },
                assigneeId: { [Op.in]: users.map(u => u.id) },
            },
            include: [
                {
                    model: EmailTicket,
                    as: 'ticket',
                    required: true,
                    attributes: [],
                    include: [
                        {
                            model: Email,
                            as: 'email',
                            required: true,
                            attributes: [],
                            where: {
                                ...buildIncomingInScopeEmailWhere(emailBaseWhere),
                                handlingStatus: { [Op.in]: handledStatuses },
                            },
                        },
                    ],
                },
            ],
            group: [sequelize.col('assigneeId')],
            raw: true,
        });

        const handledCountByAssignee = new Map(
            handledRows.map(r => [Number(r.assigneeId), Number(r.handledTicketCount) || 0])
        );

        // Additionally count sent emails per user (for users who reply directly without assignment)
        const sentEmailRows = await Email.findAll({
            attributes: [
                'sentBy',
                [sequelize.fn('COUNT', sequelize.col('id')), 'sentCount']
            ],
            where: {
                ...emailBaseWhere,  // Apply accountId filter
                direction: 'outgoing',
                sentBy: { [Op.in]: users.map(u => u.id) },
                receivedAt: { [Op.gte]: periodStart, [Op.lte]: periodEnd },
            },
            group: ['sentBy'],
            raw: true,
        });

        const sentCountByUser = new Map(
            sentEmailRows.map(r => [Number(r.sentBy), Number(r.sentCount) || 0])
        );

        const agents = users.map(u => {
            const assignedCount = assignedCountByAssignee.get(u.id) || 0;
            const handledFromAssignment = handledCountByAssignee.get(u.id) || 0;
            const sentEmailCount = sentCountByUser.get(u.id) || 0;

            // Use the max of handled tickets and sent emails as "handled" count
            // This ensures users who reply directly (without assignment) are counted
            const handledCount = Math.max(handledFromAssignment, sentEmailCount);

            // For admin users, unify assigned and handled counts
            // Admins typically handle emails directly without needing to be assigned first
            // superadmin 和 admin 都视为管理员
            const isAdmin = u.role === 'superadmin' || u.role === 'admin';
            const effectiveAssignedCount = isAdmin ? handledCount : assignedCount;

            return {
                id: u.id,
                username: u.username,
                displayName: u.displayName,
                role: u.role,
                department: u.department, // Add department field
                assignedTicketCount: effectiveAssignedCount,
                handledTicketCount: handledCount,
                sentEmailCount: sentEmailCount,  // Additional field for transparency
            };
        });

        // === Daily Trend (Assigned vs Handled) ===
        // 1. Daily Assigned (Team Total) - grouped by assignedAt date
        const dailyAssigned = await EmailTicketAssignment.findAll({
            attributes: [
                [sequelize.fn('DATE', sequelize.col('assignedAt')), 'date'],
                [sequelize.fn('COUNT', sequelize.fn('DISTINCT', sequelize.col('ticketId'))), 'count']
            ],
            where: {
                assignedAt: { [Op.gte]: periodStart, [Op.lte]: periodEnd },
                assigneeId: { [Op.in]: users.map(u => u.id) }
            },
            group: [sequelize.fn('DATE', sequelize.col('assignedAt'))],
            order: [[sequelize.fn('DATE', sequelize.col('assignedAt')), 'ASC']],
            raw: true
        });

        // 2. Daily Handled (Team Total) - grouped by receivedAt date (Outgoing Emails sent)
        // Count all outgoing emails as "handled" work
        const dailyHandled = await Email.findAll({
            attributes: [
                [sequelize.fn('DATE', sequelize.col('receivedAt')), 'date'],
                [sequelize.fn('COUNT', sequelize.col('id')), 'count']
            ],
            where: {
                receivedAt: { [Op.gte]: periodStart, [Op.lte]: periodEnd },
                direction: 'outgoing'
            },
            group: [sequelize.fn('DATE', sequelize.col('receivedAt'))],
            order: [[sequelize.fn('DATE', sequelize.col('receivedAt')), 'ASC']],
            raw: true
        });

        const trendMap = new Map();
        const getOrCreate = (date) => {
            const d = typeof date === 'string' ? date : new Date(date).toISOString().split('T')[0];
            if (!trendMap.has(d)) trendMap.set(d, { date: d, assigned: 0, handled: 0 });
            return trendMap.get(d);
        };

        dailyAssigned.forEach(item => {
            getOrCreate(item.date).assigned = parseInt(item.count, 10) || 0;
        });

        dailyHandled.forEach(item => {
            getOrCreate(item.date).handled = parseInt(item.count, 10) || 0;
        });

        const dailyTrend = Array.from(trendMap.values()).sort((a, b) => new Date(a.date) - new Date(b.date));

        res.json({
            agents,
            dailyTrend,

            period: {
                startDate: periodStart.toISOString(),
                endDate: periodEnd.toISOString(),
            },
            generatedAt: new Date().toISOString(),
        });
    } catch (error) {
        console.error('[Agent Stats] Summary error:', error);
        res.status(500).json({ error: '获取客服数据失败' });
    }
});

/**
 * GET /api/statistics/agents/:userId/detail
 * Agent detail: assigned unique ticket list + distributions
 */
router.get('/statistics/agents/:userId/detail', authMiddleware, async (req, res) => {
    try {
        const userId = Number(req.params.userId);
        if (!Number.isFinite(userId)) {
            return res.status(400).json({ error: 'userId 无效' });
        }

        const { startDate, endDate, period, page, limit, handlingStatus, category } = req.query;

        const periodEnd = endDate ? new Date(endDate) : new Date();
        if (endDate) periodEnd.setHours(23, 59, 59, 999);

        const periodStart = startDate
            ? new Date(startDate)
            : new Date(periodEnd.getTime() - (Number(period?.replace?.('d', '')) || 30) * 24 * 60 * 60 * 1000);
        if (startDate) periodStart.setHours(0, 0, 0, 0);

        const pageNum = Math.max(1, Number(page) || 1);
        const limitNum = Math.min(100, Math.max(1, Number(limit) || 15));
        const offset = (pageNum - 1) * limitNum;

        const excludedUsernames = (process.env.EXCLUDED_HANDLER_USERNAMES || '').split(',').filter(Boolean);
        const agent = await User.findByPk(userId, { attributes: ['id', 'username', 'displayName', 'role'], raw: true });
        if (!agent || excludedUsernames.includes(agent.username)) {
            return res.status(404).json({ error: '客服不存在' });
        }

        // Base: distinct ticketIds assigned to this agent within range (date by assignment event)
        const baseAssignedTicketRows = await EmailTicketAssignment.findAll({
            attributes: [
                [sequelize.col('ticketId'), 'ticketId'],
                [sequelize.fn('MAX', sequelize.col('EmailTicketAssignment.assignedAt')), 'latestAssignedAt'],
            ],
            where: {
                assigneeId: userId,
                assignedAt: { [Op.gte]: periodStart, [Op.lte]: periodEnd },
            },
            include: [
                {
                    model: EmailTicket,
                    as: 'ticket',
                    required: true,
                    attributes: [],
                    include: [
                        {
                            model: Email,
                            as: 'email',
                            required: true,
                            attributes: [],
                            where: buildIncomingInScopeEmailWhere(),
                        },
                    ],
                },
            ],
            group: [sequelize.col('ticketId')],
            order: [[sequelize.fn('MAX', sequelize.col('EmailTicketAssignment.assignedAt')), 'DESC']],
            raw: true,
        });

        const assignedTicketIds = baseAssignedTicketRows.map(r => Number(r.ticketId));

        // Additionally: find tickets where this user directly replied (for users without assignment)
        // Query outgoing emails sent by this user
        const repliedEmails = await Email.findAll({
            attributes: ['replyTo'],
            where: {
                direction: 'outgoing',
                sentBy: userId,
                replyTo: { [Op.not]: null },
                receivedAt: { [Op.gte]: periodStart, [Op.lte]: periodEnd },
            },
            raw: true,
        });

        const repliedToEmailIds = repliedEmails.map(e => e.replyTo).filter(Boolean);

        // Find tickets for those replied-to emails
        let repliedTicketIds = [];
        if (repliedToEmailIds.length > 0) {
            const repliedTickets = await EmailTicket.findAll({
                attributes: ['id'],
                where: { emailId: { [Op.in]: repliedToEmailIds } },
                include: [{
                    model: Email,
                    as: 'email',
                    required: true,
                    attributes: [],
                    where: buildIncomingInScopeEmailWhere(),
                }],
                raw: true,
            });
            repliedTicketIds = repliedTickets.map(t => Number(t.id));
        }

        // Merge assigned tickets and replied tickets (deduplicated)
        const baseTicketIds = [...new Set([...assignedTicketIds, ...repliedTicketIds])];

        // Filters only affect the list/pagination (distributions keep base date range scope)
        let filteredTicketIds = baseTicketIds;
        if (handlingStatus || category) {
            const filtered = await EmailTicket.findAll({
                where: { id: { [Op.in]: baseTicketIds } },
                attributes: ['id'],
                include: [
                    {
                        model: Email,
                        as: 'email',
                        required: true,
                        attributes: [],
                        where: {
                            ...buildIncomingInScopeEmailWhere(),
                            ...(handlingStatus ? { handlingStatus } : {}),
                            ...(category ? { category } : {}),
                        },
                    },
                ],
                raw: true,
            });
            const allowed = new Set(filtered.map(r => Number(r.id)));
            filteredTicketIds = baseTicketIds.filter(id => allowed.has(id));
        }

        const pagedTicketIds = filteredTicketIds.slice(offset, offset + limitNum);

        const tickets = pagedTicketIds.length === 0 ? [] : await EmailTicket.findAll({
            where: { id: { [Op.in]: pagedTicketIds } },
            include: [
                {
                    model: Email,
                    as: 'email',
                    required: true,
                    where: buildIncomingInScopeEmailWhere(),
                    attributes: ['id', 'subject', 'from', 'receivedAt', 'folder', 'category', 'handlingStatus', 'isReplied', 'notes'],
                },
            ],
            raw: false,
        });

        const ticketById = new Map(tickets.map(t => [t.id, t]));
        const rows = pagedTicketIds
            .map(ticketId => {
                const ticket = ticketById.get(ticketId);
                if (!ticket) return null;
                // For assigned tickets, use assignment time; for replied tickets, use email receivedAt
                const latestAssignedAt = baseAssignedTicketRows.find(r => Number(r.ticketId) === ticketId)?.latestAssignedAt
                    || ticket.email?.receivedAt;
                return {
                    ticketId: ticket.id,
                    emailId: ticket.emailId,
                    latestAssignedAt,
                    email: ticket.email,
                };
            })
            .filter(Boolean);

        // Distributions for all distinct tickets in range
        const handledStatuses = ['replied_closed', 'replied_followup', 'pending_verification', 'on_hold'];

        const categoryStats = baseTicketIds.length === 0 ? [] : await EmailTicket.findAll({
            attributes: [
                [sequelize.col('email.category'), 'category'],
                [sequelize.fn('COUNT', sequelize.fn('DISTINCT', sequelize.col('EmailTicket.id'))), 'count'],
            ],
            where: { id: { [Op.in]: baseTicketIds } },
            include: [
                {
                    model: Email,
                    as: 'email',
                    required: true,
                    attributes: [],
                    where: buildIncomingInScopeEmailWhere(),
                },
            ],
            group: [sequelize.col('email.category')],
            raw: true,
        });

        const statusStats = baseTicketIds.length === 0 ? [] : await EmailTicket.findAll({
            attributes: [
                [sequelize.col('email.handlingStatus'), 'handlingStatus'],
                [sequelize.fn('COUNT', sequelize.fn('DISTINCT', sequelize.col('EmailTicket.id'))), 'count'],
            ],
            where: { id: { [Op.in]: baseTicketIds } },
            include: [
                {
                    model: Email,
                    as: 'email',
                    required: true,
                    attributes: [],
                    where: buildIncomingInScopeEmailWhere(),
                },
            ],
            group: [sequelize.col('email.handlingStatus')],
            raw: true,
        });

        const looksChinese = (value) => /[\u4e00-\u9fff\u3400-\u4dbf\uff00-\uffef\u3000-\u303f]/.test(String(value || ''));
        const resolveCategoryDisplayName = (key, meta) => {
            if (meta?.displayName) return meta.displayName;
            if (!key || key === 'uncategorized') return '未分类';
            return looksChinese(key) ? key : key;
        };

        const categories = await EmailCategory.findAll({ raw: true });
        const categoryMap = {};
        categories.forEach(c => { categoryMap[c.name] = c; });

        const categoryDistribution = categoryStats
            .map(s => {
                const key = s.category || 'uncategorized';
                const meta = categoryMap[key];
                return {
                    name: key,
                    displayName: resolveCategoryDisplayName(key, meta),
                    count: parseInt(s.count) || 0,
                    color: meta?.color || '#95A5A6',
                };
            })
            .sort((a, b) => b.count - a.count);

        const statusDistribution = {
            replied_closed: 0,
            replied_followup: 0,
            pending_verification: 0,
            on_hold: 0,
            unset: 0,
        };
        statusStats.forEach(s => {
            if (s.handlingStatus && statusDistribution.hasOwnProperty(s.handlingStatus)) {
                statusDistribution[s.handlingStatus] = parseInt(s.count) || 0;
            } else {
                statusDistribution.unset += parseInt(s.count) || 0;
            }
        });

        const assignedTicketCount = baseTicketIds.length;

        // handled unique ticket count based on email.handlingStatus
        const handledTicketCount = baseTicketIds.length === 0 ? 0 : await EmailTicket.count({
            where: { id: { [Op.in]: baseTicketIds } },
            include: [{
                model: Email,
                as: 'email',
                required: true,
                where: {
                    ...buildIncomingInScopeEmailWhere(),
                    handlingStatus: { [Op.in]: handledStatuses },
                },
                attributes: [],
            }],
            distinct: true,
        });

        res.json({
            agent,
            summary: { assignedTicketCount, handledTicketCount },
            categoryDistribution,
            statusDistribution,
            tickets: rows,
            pagination: {
                page: pageNum,
                limit: limitNum,
                total: filteredTicketIds.length,
                totalPages: Math.ceil(filteredTicketIds.length / limitNum) || 1,
            },
            period: {
                startDate: periodStart.toISOString(),
                endDate: periodEnd.toISOString(),
            },
            generatedAt: new Date().toISOString(),
        });
    } catch (error) {
        console.error('[Agent Stats] Detail error:', error);
        res.status(500).json({ error: '获取客服详情失败' });
    }
});

module.exports = router;
