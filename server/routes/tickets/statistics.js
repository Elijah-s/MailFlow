const express = require('express');
const router = express.Router();
const {
    EmailTicket,
    EmailCategory,
    Email,
    sequelize,
} = require('../../models');
const { Op } = require('sequelize');
const { authMiddleware } = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/permissions');
const {
    buildIncomingInScopeEmailWhere,
    buildIncomingInboxEmailWhere,
    INBOX_FOLDERS,
    OUT_OF_SCOPE_FOLDERS,
} = require('../../utils/inScope');
const { buildOperationalEmailWhere } = require('../../services/mailAccountLifecycleService');
const conversationStats = require('../../services/conversationStats');
const {
    resolveScopedAnalyticsAccountIds,
    sendRouteError,
} = require('./shared');

/**
 * GET /api/statistics/tickets
 * Get ticket statistics
 */
router.get('/statistics/tickets', authMiddleware, requirePermission('analytics:view'), async (req, res) => {
    try {
        const { startDate, endDate, accountId } = req.query;
        const scopedAccountIds = await resolveScopedAnalyticsAccountIds(req.user, accountId);
        if (scopedAccountIds.length === 0) {
            return res.json({
                totalTickets: 0,
                openTickets: 0,
                resolvedTickets: 0,
                todayNew: 0,
            });
        }
        const where = {};

        if (startDate || endDate) {
            where.receivedAt = {};
            if (startDate) where.receivedAt[Op.gte] = new Date(startDate);
            if (endDate) where.receivedAt[Op.lte] = new Date(endDate);
        }

        // Basic counts
        const ticketEmailInclude = [{
            model: Email,
            as: 'email',
            required: true,
            attributes: [],
            where: buildOperationalEmailWhere({ accountId: { [Op.in]: scopedAccountIds } }),
        }];
        const totalTickets = await EmailTicket.count({ where, include: ticketEmailInclude });
        const openTickets = await EmailTicket.count({ where: { ...where, status: 'open' }, include: ticketEmailInclude });
        const resolvedTickets = await EmailTicket.count({ where: { ...where, status: 'resolved' }, include: ticketEmailInclude });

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
            },
            include: ticketEmailInclude,
        });

        res.json({
            totalTickets,
            openTickets,
            resolvedTickets,
            todayNew
        });
    } catch (error) {
        console.error('[Tickets API] Statistics error:', error);
        sendRouteError(res, error, '获取统计数据失败');
    }
});

/**
 * GET /api/statistics/overview
 * Comprehensive dashboard statistics for Data Overview module
 */
router.get('/statistics/overview', authMiddleware, requirePermission('analytics:view'), async (req, res) => {
    try {
        const { period = '30d', startDate, endDate, accountId } = req.query;
        const scopedAccountIds = await resolveScopedAnalyticsAccountIds(req.user, accountId);
        if (scopedAccountIds.length === 0) {
            return res.json({
                summary: { totalReceived: 0, totalSent: 0, todayNew: 0, pending: 0 },
                trend: { labels: [], received: [] },
                categoryDistribution: [],
                statusDistribution: {
                    replied_closed: 0,
                    replied_followup: 0,
                    pending_verification: 0,
                    on_hold: 0,
                    unset: 0,
                },
                hourlyActivity: Array(24).fill(0),
                responseEfficiency: { '1h': 0, '4h': 0, '24h': 0, more: 0 },
                period,
                generatedAt: new Date().toISOString(),
            });
        }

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

        // Build base where clause strictly scoped to authorized accountIds
        const baseWhere = { accountId: { [Op.in]: scopedAccountIds } };

        // Common Include for EmailTicket -> Email
        // NOTE: for consistency, overview stats use the same in-scope folder logic as tickets.

        const periodReceivedAtWhere = {
            [Op.gte]: periodStart,
            [Op.lte]: periodEnd
        };

        // === 1. Summary Metrics (Source Data) ===
        // Total Received (Incoming) - Only count INBOX emails
        const totalReceived = await Email.count({
            where: buildOperationalEmailWhere(buildIncomingInboxEmailWhere({ ...baseWhere, receivedAt: periodReceivedAtWhere }))
        });

        // Total Sent (Outgoing)
        const totalSent = await Email.count({
            where: buildOperationalEmailWhere({
                ...baseWhere,
                direction: 'outgoing',
                folder: { [Op.notIn]: ['Trash', 'Deleted'] },
                receivedAt: periodReceivedAtWhere
            })
        });

        // Today New (Incoming) - Only count INBOX emails
        const todayNew = await Email.count({
            where: buildOperationalEmailWhere(buildIncomingInboxEmailWhere({ ...baseWhere, receivedAt: { [Op.gte]: todayStart } }))
        });

        // Pending (Incoming & Pending Status) - INBOX only
        const pendingCount = await Email.count({
            where: buildOperationalEmailWhere(buildIncomingInboxEmailWhere({ ...baseWhere, status: 'pending', receivedAt: periodReceivedAtWhere }))
        });

        // Replied Rate is less relevant if we show Total Sent, but let's keep it based on ratio
        // or remove it? User asked for "Total Received, Total Sent, Pending, Today New".
        // I will return these 4.

        // === 2. Trend Data (daily) ===
        // Only count incoming emails in inbox folders (Beijing time UTC+8)
        const trendData = await Email.findAll({
            attributes: [
                [sequelize.literal("DATE(\"receivedAt\" AT TIME ZONE 'Asia/Shanghai')"), 'date'],
                [sequelize.fn('COUNT', sequelize.col('id')), 'received']
            ],
            where: buildOperationalEmailWhere(buildIncomingInboxEmailWhere({
                ...baseWhere,
                receivedAt: {
                    [Op.gte]: periodStart,
                    [Op.lte]: periodEnd
                }
            })),
            group: [sequelize.literal("DATE(\"receivedAt\" AT TIME ZONE 'Asia/Shanghai')")],
            order: [[sequelize.literal("DATE(\"receivedAt\" AT TIME ZONE 'Asia/Shanghai')"), 'ASC']],
            raw: true
        });

        const trend = {
            labels: trendData.map(d => d.date),
            received: trendData.map(d => parseInt(d.received) || 0)
        };

        // === 3. Category Distribution ===
        // Count Emails per Email Category (INBOX only, unified with 数据分析)
        const categoryStats = await Email.findAll({
            attributes: [
                [sequelize.col('category'), 'category'],
                [sequelize.fn('COUNT', sequelize.col('Email.id')), 'count']
            ],
            where: buildOperationalEmailWhere(buildIncomingInboxEmailWhere({
                ...baseWhere,
                receivedAt: {
                    [Op.gte]: periodStart,
                    [Op.lte]: periodEnd
                }
            })),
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
        // Count Emails per Handling Status (INBOX only, unified with 数据分析)
        const statusStats = await Email.findAll({
            attributes: [
                [sequelize.col('handlingStatus'), 'handlingStatus'],
                [sequelize.fn('COUNT', sequelize.col('Email.id')), 'count']
            ],
            where: buildOperationalEmailWhere(buildIncomingInboxEmailWhere({
                ...baseWhere,
                receivedAt: {
                    [Op.gte]: periodStart,
                    [Op.lte]: periodEnd
                }
            })),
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
            if (s.handlingStatus && Object.prototype.hasOwnProperty.call(statusDistribution, s.handlingStatus)) {
                statusDistribution[s.handlingStatus] = parseInt(s.count) || 0;
            } else {
                statusDistribution.unset += parseInt(s.count) || 0;
            }
        });

        // === 5. Hourly Activity (Heatmap) ===
        // Based on Email Received Time (INBOX only, Beijing time UTC+8)
        const hourlyStats = await sequelize.query(`
            SELECT
                EXTRACT(HOUR FROM "email"."receivedAt" AT TIME ZONE 'Asia/Shanghai') as hour,
                COUNT(*) as count
            FROM "Emails" as "email"
            WHERE "email"."direction" = 'incoming'
            AND "email"."folder" IN (:inboxFolders)
            AND "email"."folder" NOT IN (:outOfScopeFolders)
            AND "email"."receivedAt" >= :periodStart
            AND "email"."receivedAt" <= :periodEnd
            AND "email"."accountId" IN (:accountIds)
            AND EXISTS (
                SELECT 1 FROM "MailAccounts" ma
                WHERE ma."id" = "email"."accountId"
                AND ma."removedAt" IS NULL
            )
            GROUP BY hour
            ORDER BY hour ASC
        `, {
            replacements: { periodStart, periodEnd, accountIds: scopedAccountIds, inboxFolders: INBOX_FOLDERS, outOfScopeFolders: OUT_OF_SCOPE_FOLDERS },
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
                    ...buildOperationalEmailWhere(buildIncomingInScopeEmailWhere(baseWhere))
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
            if (Object.prototype.hasOwnProperty.call(responseEfficiency, s.bucket)) {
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
        sendRouteError(res, error, '获取数据总览失败');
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
router.get('/statistics/conversations', authMiddleware, requirePermission('analytics:view'), async (req, res) => {
    try {
        const { periodStart, periodEnd, asOf, cutoverDate, cutoverApplied, includeLegacy } = conversationStats.resolvePeriodRange(req.query);
        const scopedAccountIds = await resolveScopedAnalyticsAccountIds(req.user, req.query.accountId);

        const data = await conversationStats.getConversationOverviewStats({
            accountIds: scopedAccountIds,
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
        sendRouteError(res, error, '获取会话统计失败');
    }
});

/**
 * GET /api/statistics/conversations/incomplete
 *
 * Drill-down list for uncompleted sessions within the selected date range.
 */
router.get('/statistics/conversations/incomplete', authMiddleware, requirePermission('analytics:view'), async (req, res) => {
    try {
        const { periodStart, periodEnd, asOf, cutoverDate, cutoverApplied, includeLegacy } = conversationStats.resolvePeriodRange(req.query);
        const scopedAccountIds = await resolveScopedAnalyticsAccountIds(req.user, req.query.accountId);
        const page = req.query.page ? Number(req.query.page) : 1;
        const limit = req.query.limit ? Number(req.query.limit) : 50;

        const result = await conversationStats.getIncompleteConversationSessions({
            accountIds: scopedAccountIds,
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
        sendRouteError(res, error, '获取未完成会话列表失败');
    }
});

module.exports = router;
