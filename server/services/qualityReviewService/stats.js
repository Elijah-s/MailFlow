const { Op } = require('sequelize');
const {
    QualityReviewCase,
    Email,
    EmailCategory,
    User,
} = require('../../models');
const {
    ACTIVE_STATUSES,
    HANDLER_GROUPS,
    requireOperationalAccountId,
    parsePositiveInt,
    buildOperationalAccountInclude,
    normalizeDateRangeParams,
    serializeReviewResult,
} = require('./shared');

function getDefaultRange() {
    const now = new Date();
    return {
        from: new Date(now.getFullYear(), now.getMonth(), 1),
        to: now,
    };
}

function parseOptionalDateRange(params = {}) {
    if (!params.from && !params.to && !params.receivedFrom && !params.receivedTo) return getDefaultRange();
    return normalizeDateRangeParams(params);
}

function parseStatsDateRange(params = {}) {
    if (!params.from && !params.to) return null;
    return normalizeDateRangeParams(params);
}

function buildStatsTargetEmailIncludes(range) {
    if (!range) return [];
    return [{
        model: Email,
        as: 'targetEmail',
        attributes: [],
        required: true,
        where: {
            receivedAt: { [Op.between]: [range.from, range.to] },
        },
    }];
}

async function getOverview({ accountId, from, to, userId }) {
    const parsedAccountId = await requireOperationalAccountId(accountId);
    const range = parseOptionalDateRange({ from, to });
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayEnd = new Date();
    todayEnd.setHours(23, 59, 59, 999);
    const base = { accountId: parsedAccountId };
    const [pending, unassigned, mineActive, mineCompletedToday, completed, failed] = await Promise.all([
        QualityReviewCase.count({ where: { ...base, status: { [Op.in]: ACTIVE_STATUSES } } }),
        QualityReviewCase.count({ where: { ...base, status: { [Op.in]: ACTIVE_STATUSES }, assignedReviewerId: { [Op.is]: null } } }),
        QualityReviewCase.count({ where: { ...base, status: { [Op.in]: ACTIVE_STATUSES }, assignedReviewerId: userId } }),
        QualityReviewCase.count({ where: { ...base, status: 'completed', assignedReviewerId: userId, reviewedAt: { [Op.between]: [todayStart, todayEnd] } } }),
        QualityReviewCase.count({ where: { ...base, status: 'completed', reviewedAt: { [Op.between]: [range.from, range.to] } } }),
        QualityReviewCase.count({ where: { ...base, status: 'completed', reviewResult: 'failed', reviewedAt: { [Op.between]: [range.from, range.to] } } }),
    ]);
    return {
        range: { from: range.from.toISOString(), to: range.to.toISOString() },
        accountId: parsedAccountId,
        pending,
        unassigned,
        mineActive,
        mineCompletedToday,
        completed,
        failed,
        failedRate: completed > 0 ? failed / completed : 0,
    };
}

async function getStats({ accountId, businessScope = 'single', from, to, handlerGroup = 'agent', reviewerId } = {}) {
    const range = parseStatsDateRange({ from, to });
    const accountWhere = {};
    const operationalCaseIncludes = [];
    if (businessScope === 'single') {
        accountWhere.accountId = await requireOperationalAccountId(accountId);
    } else if (businessScope !== 'all') {
        throw Object.assign(new Error('Invalid businessScope'), { status: 400 });
    } else {
        operationalCaseIncludes.push(buildOperationalAccountInclude());
    }
    const handlerWhere = {};
    if (handlerGroup && handlerGroup !== 'all') {
        if (!HANDLER_GROUPS.has(handlerGroup)) throw Object.assign(new Error('Invalid handlerGroup'), { status: 400 });
        handlerWhere.reviewedHandlerDepartmentSnapshot = handlerGroup;
    }
    const reviewerFilter = reviewerId ? { assignedReviewerId: parsePositiveInt(reviewerId, 'reviewerId') } : {};
    const reviewedWhere = {
        ...accountWhere,
        ...handlerWhere,
        status: { [Op.ne]: 'ignored' },
    };

    const reviewerRows = await QualityReviewCase.findAll({
        where: {
            ...accountWhere,
            ...handlerWhere,
            ...reviewerFilter,
            status: { [Op.ne]: 'ignored' },
            assignedReviewerId: reviewerFilter.assignedReviewerId || { [Op.ne]: null },
        },
        include: [
            ...operationalCaseIncludes,
            ...buildStatsTargetEmailIncludes(range),
            { model: User, as: 'assignedReviewer', attributes: ['id', 'username', 'displayName', 'role', 'department'] },
        ],
        attributes: ['id', 'assignedReviewerId', 'assignedReviewerAt', 'reviewedAt', 'reviewResult', 'status', 'autoClaimedOnComplete'],
    });
    const reviewerWorkload = buildReviewerWorkload(reviewerRows);

    const handlerRows = await QualityReviewCase.findAll({
        where: reviewedWhere,
        include: [
            ...operationalCaseIncludes,
            ...buildStatsTargetEmailIncludes(range),
            { model: User, as: 'reviewedHandler', attributes: ['id', 'username', 'displayName', 'role', 'department'] },
        ],
        attributes: ['id', 'reviewedHandlerId', 'reviewResult', 'reviewedAt', 'status', 'category'],
    });
    const handlerQuality = buildHandlerQuality(handlerRows);
    const failedCategoryRows = await QualityReviewCase.findAll({
        where: {
            ...accountWhere,
            ...handlerWhere,
            status: 'completed',
            reviewResult: 'failed',
            category: { [Op.ne]: null },
        },
        include: [
            ...operationalCaseIncludes,
            ...buildStatsTargetEmailIncludes(range),
        ],
        attributes: ['category'],
    });
    const failedCategories = buildCategoryCounts(failedCategoryRows, 5);

    return {
        range: range ? { from: range.from.toISOString(), to: range.to.toISOString() } : { from: null, to: null },
        failedCategories,
        reviewerWorkload,
        handlerQuality,
    };
}

function buildReviewerWorkload(rows) {
    const reviewerMap = new Map();
    for (const row of rows) {
        const id = row.assignedReviewerId;
        if (!id) continue;
        if (!reviewerMap.has(id)) {
            reviewerMap.set(id, {
                reviewerId: id,
                reviewerName: row.assignedReviewer?.displayName || row.assignedReviewer?.username || String(id),
                claimedCount: 0,
                completedCount: 0,
                activeCount: 0,
                passedCount: 0,
                failedCount: 0,
                autoClaimCompletedCount: 0,
            });
        }
        const item = reviewerMap.get(id);
        item.claimedCount += 1;
        if (ACTIVE_STATUSES.includes(row.status)) item.activeCount += 1;
        if (row.status === 'completed') {
            item.completedCount += 1;
            if (serializeReviewResult(row.reviewResult) === 'passed') item.passedCount += 1;
            if (serializeReviewResult(row.reviewResult) === 'failed') item.failedCount += 1;
            if (row.autoClaimedOnComplete) item.autoClaimCompletedCount += 1;
        }
    }
    return [...reviewerMap.values()];
}

function buildHandlerQuality(rows) {
    const handlerMap = new Map();
    for (const row of rows) {
        if (row.status !== 'completed') continue;
        const result = serializeReviewResult(row.reviewResult);
        if (result !== 'passed' && result !== 'failed') continue;
        const id = row.reviewedHandlerId || 0;
        if (!handlerMap.has(id)) {
            handlerMap.set(id, {
                handlerId: row.reviewedHandlerId,
                handlerName: row.reviewedHandler?.displayName || row.reviewedHandler?.username || '未分配',
                reviewedCount: 0,
                passedCount: 0,
                failedCount: 0,
                categoryCounts: new Map(),
            });
        }
        const item = handlerMap.get(id);
        item.reviewedCount += 1;
        if (result === 'passed') item.passedCount += 1;
        if (result === 'failed') item.failedCount += 1;
        if (row.category) {
            item.categoryCounts.set(row.category, (item.categoryCounts.get(row.category) || 0) + 1);
        }
    }
    return [...handlerMap.values()].map(item => {
        const completedCount = item.passedCount + item.failedCount;
        return {
            handlerId: item.handlerId,
            handlerName: item.handlerName,
            reviewedCount: item.reviewedCount,
            passedCount: item.passedCount,
            failedCount: item.failedCount,
            passedRate: completedCount > 0 ? item.passedCount / completedCount : 0,
            failedRate: completedCount > 0 ? item.failedCount / completedCount : 0,
            topCategories: [...item.categoryCounts.entries()]
                .sort((a, b) => b[1] - a[1])
                .slice(0, 5)
                .map(([category, count]) => ({ category, count })),
        };
    });
}

function buildCategoryCounts(rows, limit = 5) {
    const counts = new Map();
    for (const row of rows || []) {
        if (!row.category) continue;
        counts.set(row.category, (counts.get(row.category) || 0) + 1);
    }
    return [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
        .slice(0, limit)
        .map(([category, count]) => ({ category, count }));
}

const { sanitizeSpreadsheetCell } = require('../../utils/spreadsheetSafe');

function escapeCsvValue(value) {
    if (value === null || value === undefined) return '';
    const text = sanitizeSpreadsheetCell(String(value));
    if (!/[",\n\r]/.test(text)) return text;
    return `"${text.replace(/"/g, '""')}"`;
}

async function getCategoryLabelMap() {
    const rows = await EmailCategory.findAll({
        attributes: ['name', 'displayName'],
        raw: true,
    });
    return Object.fromEntries(rows.map(row => [row.name, row.displayName || row.name]));
}

function formatTopCategories(topCategories = [], categoryLabels = {}) {
    return topCategories
        .map(item => `${categoryLabels[item.category] || item.category}:${item.count}`)
        .join('; ');
}

function buildStatsCsv(stats, categoryLabels = {}) {
    const lines = [];
    lines.push(['统计类型', '人员ID', '人员', '接单数', '完成数', '待完成', '通过数', '不通过数', '自动接单即完成', '通过率'].map(escapeCsvValue).join(','));
    for (const row of stats.reviewerWorkload || []) {
        lines.push([
            '质检人工作量',
            row.reviewerId,
            row.reviewerName,
            row.claimedCount,
            row.completedCount,
            row.activeCount,
            row.passedCount,
            row.failedCount,
            row.autoClaimCompletedCount,
            row.completedCount > 0 ? (row.passedCount / row.completedCount).toFixed(4) : '0',
        ].map(escapeCsvValue).join(','));
    }
    lines.push('');
    lines.push(['统计类型', '人员ID', '人员', '被质检量', '通过数', '不通过数', '通过率', '不通过率', '主要问题类型'].map(escapeCsvValue).join(','));
    for (const row of stats.handlerQuality || []) {
        lines.push([
            '客服质量',
            row.handlerId || '',
            row.handlerName,
            row.reviewedCount,
            row.passedCount,
            row.failedCount,
            Number(row.passedRate || 0).toFixed(4),
            Number(row.failedRate || 0).toFixed(4),
            formatTopCategories(row.topCategories || [], categoryLabels),
        ].map(escapeCsvValue).join(','));
    }
    return `\uFEFF${lines.join('\n')}`;
}

module.exports = {
    getOverview,
    getStats,
    getCategoryLabelMap,
    buildStatsCsv,
    parseStatsDateRange,
    buildStatsTargetEmailIncludes,
    buildReviewerWorkload,
    buildHandlerQuality,
    buildCategoryCounts,
    formatTopCategories,
};
