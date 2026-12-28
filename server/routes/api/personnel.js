const express = require('express');
const router = express.Router();
const {
    User,
} = require('../../models');
const { Op } = require('sequelize');
const { authMiddleware } = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/permissions');
const { buildAgentProcessingStats } = require('../../utils/agentProcessingStats');
const {
    buildTodayBeijingAgentStatsPeriod,
    loadAgentStatsRows,
    loadUserGroupHistoryByUserId,
} = require('../../services/agentStatisticsService');
const { GROUP_KINDS } = require('../../authorization/permissionCatalog');
const { loadEligibleAssignees } = require('../../services/emailAssignmentEligibility');

// Get all eligible assignees (active customer-service members + opted-in support members)
router.get('/agents', authMiddleware, requirePermission('personnel:view'), async (req, res) => {
    try {
        const candidates = await loadEligibleAssignees();
        if (candidates.length === 0) {
            return res.json([]);
        }

        const { periodStart, periodEnd } = buildTodayBeijingAgentStatsPeriod();
        const userGroupKindByUserId = {};
        const customerServiceUserIds = [];
        for (const item of candidates) {
            const userId = Number(item.user.id);
            const groupKind = item.group?.kind || null;
            if (groupKind) userGroupKindByUserId[userId] = groupKind;
            if (groupKind === GROUP_KINDS.CUSTOMER_SERVICE) {
                customerServiceUserIds.push(userId);
            }
        }

        const candidateUserIds = candidates.map(item => Number(item.user.id));
        const [{ baseTicketRows, processingEvents }, userGroupHistoryByUserId] = await Promise.all([
            loadAgentStatsRows({
                emailBaseWhere: {},
                periodStart,
                periodEnd,
            }),
            loadUserGroupHistoryByUserId({ userIds: candidateUserIds }),
        ]);
        const processingStats = buildAgentProcessingStats({
            ticketRows: baseTicketRows,
            eventRows: processingEvents,
            periodStart,
            periodEnd,
            assignableUserIds: customerServiceUserIds,
            userGroupKindByUserId,
            userGroupHistoryByUserId,
        });

        const serializedAgents = candidates.map(({ user, membership, group }) => ({
            id: user.id,
            username: user.username,
            displayName: user.displayName,
            role: user.role,
            department: user.department,
            group: group ? {
                id: String(group.id),
                name: group.name,
                kind: group.kind,
            } : null,
            position: group?.kind === GROUP_KINDS.CUSTOMER_SERVICE ? (membership?.position || null) : null,
            todayAssignedCount: processingStats.assignedTicketCountByUserId[user.id] || 0,
        })).sort((left, right) => {
            const countCompare = left.todayAssignedCount - right.todayAssignedCount;
            if (countCompare !== 0) return countCompare;
            const nameCompare = String(left.displayName || '').localeCompare(String(right.displayName || ''), 'zh-Hans-CN');
            if (nameCompare !== 0) return nameCompare;
            return Number(left.id) - Number(right.id);
        });

        res.json(serializedAgents);
    } catch (error) {
        console.error('[API] Get agents error:', error);
        res.status(500).json({ error: 'Failed to fetch agents' });
    }
});

// Get all handlers for ticket/mail filter (all users including admins, excluding specific usernames)
router.get('/handlers', authMiddleware, requirePermission('personnel:view'), async (req, res) => {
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

module.exports = router;
