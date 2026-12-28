const express = require('express');
const router = express.Router();
const {
    EmailTicket,
    EmailCategory,
    Email,
    User,
    sequelize,
} = require('../../models');
const { Op } = require('sequelize');
const { authMiddleware } = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/permissions');
const { buildIncomingInScopeEmailWhere } = require('../../utils/inScope');
const { buildOperationalEmailWhere } = require('../../services/mailAccountLifecycleService');
const {
    buildAgentStatsPeriod,
    loadAgentStatisticsContext,
} = require('../../services/agentStatisticsService');
const { buildAgentProcessingStats } = require('../../utils/agentProcessingStats');
const agentWorkloadExportService = require('../../services/agentWorkloadExportService');
const {
    resolveScopedAnalyticsAccountIds,
    sendRouteError,
} = require('./shared');
const { assertAnalyticsAccountAccess } = require('../../services/analyticsScopeService');

function buildEmptyTotals() {
    return {
        assigned: 0,
        completedAssigned: 0,
        pendingAssigned: 0,
        customerServiceAssigned: 0,
        customerServiceCompletedAssigned: 0,
        supportAssigned: 0,
        supportCompletedAssigned: 0,
        supportActualHandled: 0,
        uniqueHandled: 0,
    };
}

/**
 * GET /api/statistics/agents/summary
 * Agent & support summary statistics (assigned / completedAssigned / pending / actualHandled / deduplicated totals)
 */
router.get('/statistics/agents/summary', authMiddleware, requirePermission('analytics:view'), async (req, res) => {
    try {
        const { startDate, endDate, period, accountId } = req.query;
        const scopedAccountIds = await resolveScopedAnalyticsAccountIds(req.user, accountId);

        const { periodStart, periodEnd } = buildAgentStatsPeriod({ startDate, endDate, period });

        if (scopedAccountIds.length === 0) {
            return res.json({
                agents: [],
                dailyTrend: [],
                totals: buildEmptyTotals(),
                period: {
                    startDate: periodStart.toISOString(),
                    endDate: periodEnd.toISOString(),
                },
                generatedAt: new Date().toISOString(),
            });
        }

        const emailBaseWhere = { accountId: { [Op.in]: scopedAccountIds } };

        const {
            users,
            userGroupKindByUserId,
            userGroupHistoryByUserId,
            customerServiceUserIds,
            baseTicketRows,
            processingEvents,
        } = await loadAgentStatisticsContext({
            emailBaseWhere,
            periodStart,
            periodEnd,
        });

        const processingStats = buildAgentProcessingStats({
            ticketRows: baseTicketRows,
            eventRows: processingEvents,
            periodStart,
            periodEnd,
            assignableUserIds: customerServiceUserIds,
            userGroupKindByUserId,
            userGroupHistoryByUserId,
        });

        const agents = users.map(u => {
            const assignedTicketCount = processingStats.assignedTicketCountByUserId[u.id] || 0;
            const completedAssignedTicketCount = processingStats.completedAssignedTicketCountByUserId[u.id] || 0;
            const pendingTicketCount = processingStats.pendingAssignedTicketCountByUserId[u.id] || 0;
            const actualHandledTicketCount = processingStats.actualHandledTicketCountByUserId[u.id] || 0;
            const handledTicketCount = processingStats.handledTicketCountByUserId[u.id] || 0;
            return {
                id: u.id,
                username: u.username,
                displayName: u.displayName,
                role: u.role,
                department: u.department,
                groupKind: u.groupKind,
                assignedTicketCount,
                completedAssignedTicketCount,
                pendingTicketCount,
                actualHandledTicketCount,
                handledTicketCount,
            };
        });

        const trendMap = new Map();
        const getOrCreate = (date) => {
            const d = typeof date === 'string' ? date : new Date(date).toISOString().split('T')[0];
            if (!trendMap.has(d)) trendMap.set(d, { date: d, assigned: 0, handled: 0, completedAssigned: 0 });
            return trendMap.get(d);
        };

        processingStats.dailyAssigned.forEach(item => {
            getOrCreate(item.date).assigned = parseInt(item.assigned, 10) || 0;
        });

        processingStats.dailyHandled.forEach(item => {
            getOrCreate(item.date).handled = parseInt(item.handled, 10) || 0;
        });

        (processingStats.dailyCompletedAssigned || []).forEach(item => {
            getOrCreate(item.date).completedAssigned = parseInt(item.completedAssigned, 10) || 0;
        });

        const dailyTrend = Array.from(trendMap.values()).sort((a, b) => a.date.localeCompare(b.date));

        res.json({
            agents,
            dailyTrend,
            totals: processingStats.totals || buildEmptyTotals(),
            period: {
                startDate: periodStart.toISOString(),
                endDate: periodEnd.toISOString(),
            },
            generatedAt: new Date().toISOString(),
        });
    } catch (error) {
        console.error('[Agent Stats] Summary error:', error);
        sendRouteError(res, error, '获取客服数据失败');
    }
});

/**
 * GET /api/statistics/agents/export
 * Export current customer-service workload and quality-review aggregates.
 */
router.get(
    '/statistics/agents/export',
    authMiddleware,
    requirePermission('analytics:view'),
    requirePermission('quality-review:view'),
    async (req, res) => {
        try {
            await assertAnalyticsAccountAccess(req.user, req.query.accountId);
            const result = await agentWorkloadExportService.createAgentWorkloadExport(req.query);
            const encodedFilename = encodeURIComponent(result.filename);
            res.setHeader('Content-Type', result.mimeType);
            res.setHeader(
                'Content-Disposition',
                `attachment; filename="agent-workload.xlsx"; filename*=UTF-8''${encodedFilename}`
            );
            res.setHeader('Content-Length', String(result.buffer.length));
            res.send(result.buffer);
        } catch (error) {
            console.error('[Agent Stats] Export error:', error);
            sendRouteError(res, error, '导出客服工作量失败');
        }
    }
);

/**
 * GET /api/statistics/agents/:userId/detail
 * Agent/support detail: ticket lists (default handled, metric=assignedCompleted, metric=actualHandled) + pending + distributions
 */
router.get('/statistics/agents/:userId/detail', authMiddleware, requirePermission('analytics:view'), async (req, res) => {
    try {
        const userId = Number(req.params.userId);
        if (!Number.isInteger(userId) || userId <= 0) {
            return res.status(400).json({ error: 'userId 无效' });
        }

        const {
            startDate,
            endDate,
            period,
            page,
            limit,
            pendingPage,
            pendingLimit,
            handlingStatus,
            category,
            accountId,
            metric,
        } = req.query;

        const normalizedMetric = metric ? String(metric).trim() : 'handled';
        if (!['handled', 'assignedCompleted', 'actualHandled'].includes(normalizedMetric)) {
            return res.status(400).json({ error: 'metric 参数无效' });
        }

        const scopedAccountIds = await resolveScopedAnalyticsAccountIds(req.user, accountId);

        const { periodStart, periodEnd } = buildAgentStatsPeriod({ startDate, endDate, period });

        const pageNum = Math.max(1, Number(page) || 1);
        const limitNum = Math.min(100, Math.max(1, Number(limit) || 15));
        const offset = (pageNum - 1) * limitNum;
        const pendingPageNum = Math.max(1, Number(pendingPage) || 1);
        const pendingLimitNum = Math.min(100, Math.max(1, Number(pendingLimit) || 50));
        const pendingOffset = (pendingPageNum - 1) * pendingLimitNum;
        const emailBaseWhere = scopedAccountIds.length > 0
            ? { accountId: { [Op.in]: scopedAccountIds } }
            : { accountId: -1 };

        const {
            users,
            userGroupKindByUserId,
            userGroupHistoryByUserId,
            customerServiceUserIds,
            baseTicketRows,
            processingEvents,
        } = await loadAgentStatisticsContext({
            emailBaseWhere,
            periodStart,
            periodEnd,
        });

        const agent = users.find(item => item.id === userId);
        if (!agent) {
            return res.status(404).json({ error: '客服不存在' });
        }

        const processingStats = buildAgentProcessingStats({
            ticketRows: baseTicketRows,
            eventRows: processingEvents,
            periodStart,
            periodEnd,
            assignableUserIds: customerServiceUserIds,
            userGroupKindByUserId,
            userGroupHistoryByUserId,
        });

        const assignedTicketIds = processingStats.assignedTicketIdsByUserId[userId] || [];
        const completedAssignedTicketIds = processingStats.completedAssignedTicketIdsByUserId[userId] || [];
        const actualHandledTicketIds = processingStats.actualHandledTicketIdsByUserId[userId] || [];
        const defaultHandledTicketIds = processingStats.handledTicketIdsByUserId[userId] || [];
        const pendingTicketIds = processingStats.pendingAssignedTicketIdsByUserId[userId] || [];

        const selectedTicketIds = normalizedMetric === 'assignedCompleted'
            ? completedAssignedTicketIds
            : (normalizedMetric === 'actualHandled' ? actualHandledTicketIds : defaultHandledTicketIds);

        const latestAssignedAtByTicketId = processingStats.latestAssignedAtByTicketId;
        const effectiveSegmentByTicketId = processingStats.effectiveSegmentByTicketId;
        const handledAtByTicketId = new Map(
            Array.from(processingStats.handledEventByTicketId.entries())
                .map(([ticketId, event]) => [Number(ticketId), event.eventAt])
        );

        // Filters only affect the selected list/pagination (summary keeps base date range scope)
        let filteredTicketIds = selectedTicketIds;
        if (handlingStatus || category) {
            if (selectedTicketIds.length === 0) {
                filteredTicketIds = [];
            } else {
                const filtered = await EmailTicket.findAll({
                    where: { id: { [Op.in]: selectedTicketIds } },
                    attributes: ['id'],
                    include: [
                        {
                            model: Email,
                            as: 'email',
                            required: true,
                            attributes: [],
                            where: buildOperationalEmailWhere({
                                ...buildIncomingInScopeEmailWhere(emailBaseWhere),
                                ...(handlingStatus ? { handlingStatus } : {}),
                                ...(category ? { category } : {}),
                            }),
                        },
                    ],
                    raw: true,
                });
                const allowed = new Set(filtered.map(r => Number(r.id)));
                filteredTicketIds = selectedTicketIds.filter(id => allowed.has(id));
            }
        }

        filteredTicketIds = [...filteredTicketIds].sort((leftTicketId, rightTicketId) => {
            const leftHandledAt = handledAtByTicketId.get(leftTicketId);
            const rightHandledAt = handledAtByTicketId.get(rightTicketId);
            const leftTime = leftHandledAt ? new Date(leftHandledAt).getTime() : 0;
            const rightTime = rightHandledAt ? new Date(rightHandledAt).getTime() : 0;

            if (leftTime !== rightTime) {
                return rightTime - leftTime;
            }

            return rightTicketId - leftTicketId;
        });

        const pagedTicketIds = filteredTicketIds.slice(offset, offset + limitNum);
        const sortedPendingTicketIds = [...pendingTicketIds].sort((leftTicketId, rightTicketId) => {
            const leftAssignedAt = latestAssignedAtByTicketId.get(leftTicketId);
            const rightAssignedAt = latestAssignedAtByTicketId.get(rightTicketId);
            const leftTime = leftAssignedAt ? new Date(leftAssignedAt).getTime() : 0;
            const rightTime = rightAssignedAt ? new Date(rightAssignedAt).getTime() : 0;

            if (leftTime !== rightTime) {
                return rightTime - leftTime;
            }

            return rightTicketId - leftTicketId;
        });

        const loadTicketRows = async (targetTicketIds) => {
            if (targetTicketIds.length === 0) return [];
            const tickets = await EmailTicket.findAll({
                where: { id: { [Op.in]: targetTicketIds } },
                include: [
                    {
                        model: Email,
                        as: 'email',
                        required: true,
                        where: buildOperationalEmailWhere(buildIncomingInScopeEmailWhere(emailBaseWhere)),
                        attributes: ['id', 'subject', 'from', 'receivedAt', 'folder', 'category', 'handlingStatus', 'isReplied', 'isForwarded', 'notes'],
                    },
                ],
                raw: false,
            });

            const ticketById = new Map(tickets.map(t => [t.id, t]));
            const relatedUserIds = new Set();
            for (const ticketId of targetTicketIds) {
                const actorId = Number(processingStats.handledEventByTicketId.get(ticketId)?.actorUserId);
                if (Number.isInteger(actorId) && actorId > 0) relatedUserIds.add(actorId);
                const ownerId = Number(effectiveSegmentByTicketId.get(ticketId)?.assigneeUserId);
                if (Number.isInteger(ownerId) && ownerId > 0) relatedUserIds.add(ownerId);
            }
            const relatedUsers = relatedUserIds.size === 0 ? [] : await User.findAll({
                where: { id: { [Op.in]: [...relatedUserIds] } },
                attributes: ['id', 'username', 'displayName', 'role', 'department'],
                raw: true,
            });
            const userById = new Map(relatedUsers.map(item => [Number(item.id), item]));

            return targetTicketIds.map(ticketId => {
                const ticket = ticketById.get(ticketId);
                if (!ticket) return null;
                const handlerId = Number(processingStats.handledEventByTicketId.get(ticketId)?.actorUserId);
                const handledBy = Number.isInteger(handlerId) && handlerId > 0
                    ? userById.get(handlerId) || null
                    : null;
                const ownerId = Number(effectiveSegmentByTicketId.get(ticketId)?.assigneeUserId);
                const assignedTo = Number.isInteger(ownerId) && ownerId > 0
                    ? userById.get(ownerId) || null
                    : null;
                return {
                    ticketId: ticket.id,
                    emailId: ticket.emailId,
                    latestAssignedAt: latestAssignedAtByTicketId.get(ticketId) || null,
                    handledAt: handledAtByTicketId.get(ticketId) || null,
                    assignedTo,
                    handledBy,
                    email: ticket.email,
                };
            })
                .filter(Boolean);
        };

        const rows = await loadTicketRows(pagedTicketIds);
        const pendingRows = await loadTicketRows(sortedPendingTicketIds.slice(pendingOffset, pendingOffset + pendingLimitNum));

        // Distributions for the selected distinct tickets in range
        const categoryStats = selectedTicketIds.length === 0 ? [] : await EmailTicket.findAll({
            attributes: [
                [sequelize.col('email.category'), 'category'],
                [sequelize.fn('COUNT', sequelize.fn('DISTINCT', sequelize.col('EmailTicket.id'))), 'count'],
            ],
            where: { id: { [Op.in]: selectedTicketIds } },
            include: [
                {
                    model: Email,
                    as: 'email',
                    required: true,
                    attributes: [],
                    where: buildOperationalEmailWhere(buildIncomingInScopeEmailWhere(emailBaseWhere)),
                },
            ],
            group: [sequelize.col('email.category')],
            raw: true,
        });

        const statusStats = selectedTicketIds.length === 0 ? [] : await EmailTicket.findAll({
            attributes: [
                [sequelize.col('email.handlingStatus'), 'handlingStatus'],
                [sequelize.fn('COUNT', sequelize.fn('DISTINCT', sequelize.col('EmailTicket.id'))), 'count'],
            ],
            where: { id: { [Op.in]: selectedTicketIds } },
            include: [
                {
                    model: Email,
                    as: 'email',
                    required: true,
                    attributes: [],
                    where: buildOperationalEmailWhere(buildIncomingInScopeEmailWhere(emailBaseWhere)),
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
                    count: parseInt(s.count, 10) || 0,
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
            if (s.handlingStatus && Object.prototype.hasOwnProperty.call(statusDistribution, s.handlingStatus)) {
                statusDistribution[s.handlingStatus] = parseInt(s.count, 10) || 0;
            } else {
                statusDistribution.unset += parseInt(s.count, 10) || 0;
            }
        });

        const assignedTicketCount = assignedTicketIds.length;
        const completedAssignedTicketCount = completedAssignedTicketIds.length;
        const actualHandledTicketCount = actualHandledTicketIds.length;
        const handledTicketCount = defaultHandledTicketIds.length;
        const pendingTicketCount = pendingTicketIds.length;

        res.json({
            agent: {
                id: agent.id,
                username: agent.username,
                displayName: agent.displayName,
                role: agent.role,
                department: agent.department,
                groupKind: agent.groupKind,
            },
            metric: normalizedMetric,
            summary: {
                assignedTicketCount,
                completedAssignedTicketCount,
                actualHandledTicketCount,
                handledTicketCount,
                pendingTicketCount,
            },
            categoryDistribution,
            statusDistribution,
            tickets: rows,
            pendingTickets: pendingRows,
            pagination: {
                page: pageNum,
                limit: limitNum,
                total: filteredTicketIds.length,
                totalPages: Math.ceil(filteredTicketIds.length / limitNum) || 1,
            },
            pendingPagination: {
                page: pendingPageNum,
                limit: pendingLimitNum,
                total: pendingTicketCount,
                totalPages: Math.ceil(pendingTicketCount / pendingLimitNum) || 1,
            },
            period: {
                startDate: periodStart.toISOString(),
                endDate: periodEnd.toISOString(),
            },
            generatedAt: new Date().toISOString(),
        });
    } catch (error) {
        console.error('[Agent Stats] Detail error:', error);
        sendRouteError(res, error, '获取客服详情失败');
    }
});

module.exports = router;
