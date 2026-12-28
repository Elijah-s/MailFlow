const { Op } = require('sequelize');
const {
    AuditLog,
    Email,
    EmailTicket,
    EmailProcessingEvent,
    PersonnelGroup,
    PersonnelGroupMembership,
    User,
    sequelize,
} = require('../models');
const { buildIncomingInScopeEmailWhere } = require('../utils/inScope');
const { buildOperationalEmailWhere } = require('./mailAccountLifecycleService');
const { GROUP_KINDS } = require('../authorization/permissionCatalog');
const { inferGroupKindFromUserFallback } = require('./emailAssignmentEligibility');

function buildAgentStatsPeriod({ startDate, endDate, period, now = new Date() }) {
    const periodEnd = endDate
        ? new Date(`${endDate}T23:59:59.999+08:00`)
        : new Date(now);

    const periodStart = startDate
        ? new Date(`${startDate}T00:00:00.000+08:00`)
        : new Date(periodEnd.getTime() - (Number(period?.replace?.('d', '')) || 30) * 24 * 60 * 60 * 1000);

    return { periodStart, periodEnd };
}

function getBeijingDateKey(now = new Date()) {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).formatToParts(now);
    const byType = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${byType.year}-${byType.month}-${byType.day}`;
}

function buildTodayBeijingAgentStatsPeriod(now = new Date()) {
    const today = getBeijingDateKey(now);
    return buildAgentStatsPeriod({ startDate: today, endDate: today });
}

function parseExcludedHandlerUsernames(raw = process.env.EXCLUDED_HANDLER_USERNAMES || '') {
    return String(raw)
        .split(',')
        .map(item => item.trim())
        .filter(Boolean);
}

function resolveUserDirectoryGroupKind(user) {
    if (!user) return null;
    if (user.role === 'superadmin') return 'superadmin';
    const membershipGroupKind = user.personnelGroupMembership?.group?.kind;
    if (membershipGroupKind) return membershipGroupKind;
    return inferGroupKindFromUserFallback(user);
}

async function loadAgentStatisticsUsers({ excludedUsernames = parseExcludedHandlerUsernames() } = {}) {
    const where = excludedUsernames.length > 0
        ? { username: { [Op.notIn]: excludedUsernames } }
        : {};

    const users = await User.findAll({
        where,
        attributes: ['id', 'username', 'displayName', 'role', 'department', 'isActive'],
        include: PersonnelGroupMembership && PersonnelGroup
            ? [{
                model: PersonnelGroupMembership,
                as: 'personnelGroupMembership',
                required: false,
                attributes: ['groupId', 'position', 'allowEmailAssignment'],
                include: [{
                    model: PersonnelGroup,
                    as: 'group',
                    required: false,
                    attributes: ['id', 'name', 'kind', 'isActive'],
                }],
            }]
            : [],
        order: [['role', 'DESC'], ['displayName', 'ASC'], ['id', 'ASC']],
    });

    const userGroupKindByUserId = {};
    const customerServiceUserIds = [];
    const normalizedUsers = users.map(user => {
        const plain = typeof user.get === 'function' ? user.get({ plain: true }) : user;
        const groupKind = resolveUserDirectoryGroupKind(plain);
        const group = plain.personnelGroupMembership?.group || null;
        if (groupKind) {
            userGroupKindByUserId[Number(plain.id)] = groupKind;
        }
        if (groupKind === GROUP_KINDS.CUSTOMER_SERVICE) {
            customerServiceUserIds.push(Number(plain.id));
        }
        return {
            id: Number(plain.id),
            username: plain.username,
            displayName: plain.displayName,
            role: plain.role,
            department: plain.department,
            isActive: plain.isActive !== false,
            groupKind,
            groupName: group?.name || null,
            allowEmailAssignment: plain.personnelGroupMembership?.allowEmailAssignment === true,
        };
    });

    return {
        users: normalizedUsers,
        userGroupKindByUserId,
        customerServiceUserIds,
    };
}

async function loadAgentStatsRows({ emailBaseWhere, periodStart, periodEnd }) {
    const periodEventTicketRows = await EmailProcessingEvent.findAll({
        attributes: ['ticketId'],
        where: {
            ticketId: { [Op.ne]: null },
            eventAt: { [Op.gte]: periodStart, [Op.lte]: periodEnd },
        },
        raw: true,
    });

    const periodAssignedTicketRows = await EmailTicket.findAll({
        attributes: ['id'],
        where: {
            assignedAt: { [Op.gte]: periodStart, [Op.lte]: periodEnd },
        },
        include: [
            {
                model: Email,
                as: 'email',
                required: true,
                attributes: [],
                where: buildOperationalEmailWhere(buildIncomingInScopeEmailWhere(emailBaseWhere)),
            },
        ],
        raw: true,
    });

    const candidateTicketIds = [
        ...new Set([
            ...periodEventTicketRows.map(row => Number(row.ticketId)).filter(Number.isFinite),
            ...periodAssignedTicketRows.map(row => Number(row.id)).filter(Number.isFinite),
        ]),
    ];

    if (candidateTicketIds.length === 0) {
        return { baseTicketRows: [], processingEvents: [] };
    }

    const baseTicketRows = await EmailTicket.findAll({
        attributes: [
            'id',
            'emailId',
            'assignedTo',
            'assignedAt',
            [sequelize.col('email.status'), 'emailStatus'],
            [sequelize.col('email.handlingStatus'), 'handlingStatus'],
            [sequelize.col('email.isReplied'), 'isReplied'],
            [sequelize.col('email.isForwarded'), 'isForwarded'],
        ],
        where: { id: { [Op.in]: candidateTicketIds } },
        include: [
            {
                model: Email,
                as: 'email',
                required: true,
                attributes: [],
                where: buildOperationalEmailWhere(buildIncomingInScopeEmailWhere(emailBaseWhere)),
            },
        ],
        raw: true,
    });

    const scopedTicketIds = baseTicketRows.map(row => Number(row.id)).filter(Number.isFinite);
    const processingEvents = scopedTicketIds.length === 0 ? [] : await EmailProcessingEvent.findAll({
        attributes: ['id', 'emailId', 'ticketId', 'actorUserId', 'eventType', 'eventAt', 'metadata'],
        where: {
            ticketId: { [Op.in]: scopedTicketIds },
        },
        order: [['eventAt', 'ASC'], ['id', 'ASC']],
        raw: true,
    });

    return { baseTicketRows, processingEvents };
}

function parseAuditDetails(rawDetails) {
    if (!rawDetails) return null;
    if (typeof rawDetails === 'object') return rawDetails;
    if (typeof rawDetails === 'string') {
        try {
            return JSON.parse(rawDetails);
        } catch {
            return null;
        }
    }
    return null;
}

function resolveAuditStateGroupKind(state, groupKindByGroupId) {
    if (!state || typeof state !== 'object') return 'unknown';
    if (state.role === 'superadmin') return 'superadmin';
    if (state.groupId !== undefined && state.groupId !== null && groupKindByGroupId.has(String(state.groupId))) {
        return groupKindByGroupId.get(String(state.groupId));
    }
    if (state.department === 'agent') return GROUP_KINDS.CUSTOMER_SERVICE;
    if (state.department === 'support') return GROUP_KINDS.SUPPORT;
    if (state.department === 'operations') return GROUP_KINDS.OPERATIONS;
    return 'unknown';
}

async function loadUserGroupHistoryByUserId({ userIds = null } = {}) {
    if (!AuditLog || typeof AuditLog.findAll !== 'function') {
        return {};
    }

    const normalizedUserIds = Array.isArray(userIds)
        ? [...new Set(userIds.map(Number).filter(id => Number.isInteger(id) && id > 0))]
        : null;
    if (normalizedUserIds && normalizedUserIds.length === 0) {
        return {};
    }

    const auditWhere = {
        resource: 'personnel_authorization',
        action: { [Op.in]: ['personnel.membership.move', 'personnel.account.update'] },
        success: true,
    };
    if (normalizedUserIds) {
        auditWhere.resourceId = { [Op.in]: normalizedUserIds };
    }

    const [groups, auditRows] = await Promise.all([
        PersonnelGroup && typeof PersonnelGroup.findAll === 'function'
            ? PersonnelGroup.findAll({ attributes: ['id', 'kind'], raw: true })
            : [],
        AuditLog.findAll({
            where: auditWhere,
            attributes: ['id', 'action', 'resourceId', 'details', 'createdAt'],
            order: [['createdAt', 'ASC'], ['id', 'ASC']],
            raw: true,
        }),
    ]);

    const groupKindByGroupId = new Map(
        (groups || []).map(group => [String(group.id), group.kind]).filter(([, kind]) => Boolean(kind))
    );

    const historyByUserId = {};
    for (const row of auditRows || []) {
        const details = parseAuditDetails(row.details);
        const targetUserId = Number(details?.target?.userId ?? row.resourceId);
        if (!Number.isInteger(targetUserId) || targetUserId <= 0) continue;
        if (!row.createdAt) continue;

        const beforeGroupKind = resolveAuditStateGroupKind(details?.before, groupKindByGroupId);
        const afterGroupKind = resolveAuditStateGroupKind(details?.after, groupKindByGroupId);
        if (row.action === 'personnel.account.update' && beforeGroupKind === afterGroupKind) {
            continue;
        }
        if (beforeGroupKind === 'unknown' && afterGroupKind === 'unknown') {
            continue;
        }

        if (!historyByUserId[targetUserId]) {
            historyByUserId[targetUserId] = [];
        }
        historyByUserId[targetUserId].push({
            changedAt: row.createdAt,
            beforeGroupKind,
            afterGroupKind,
        });
    }

    return historyByUserId;
}

async function loadAgentStatisticsContext({ emailBaseWhere, periodStart, periodEnd, excludedUsernames } = {}) {
    const [directory, rows, userGroupHistoryByUserId] = await Promise.all([
        loadAgentStatisticsUsers({ excludedUsernames }),
        loadAgentStatsRows({ emailBaseWhere, periodStart, periodEnd }),
        loadUserGroupHistoryByUserId(),
    ]);
    return {
        ...directory,
        ...rows,
        userGroupHistoryByUserId,
    };
}

module.exports = {
    buildAgentStatsPeriod,
    buildTodayBeijingAgentStatsPeriod,
    getBeijingDateKey,
    loadAgentStatsRows,
    loadUserGroupHistoryByUserId,
    loadAgentStatisticsContext,
};
