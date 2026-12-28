const ExcelJS = require('exceljs');
const { Op } = require('sequelize');
const {
    MailAccount,
    PersonnelGroup,
    PersonnelGroupMembership,
    User,
} = require('../models');
const { buildAgentProcessingStats } = require('../utils/agentProcessingStats');
const {
    buildAgentStatsPeriod,
    loadAgentStatsRows,
    loadUserGroupHistoryByUserId,
} = require('./agentStatisticsService');
const qualityReviewService = require('./qualityReviewService');
const { assertMailAccountOperational } = require('./mailAccountLifecycleService');
const { sanitizeSpreadsheetCell } = require('../utils/spreadsheetSafe');

const MAX_EXPORT_DAYS = 31;
const DEFAULT_PERIOD = '30d';
const XLSX_MIME_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function badRequest(message) {
    return Object.assign(new Error(message), { status: 400 });
}

function parseAccountId(value) {
    const accountId = Number(value);
    if (!Number.isInteger(accountId) || accountId <= 0) {
        throw badRequest('accountId 无效');
    }
    return accountId;
}

function parseDateOnly(value, fieldName) {
    if (typeof value !== 'string' || !DATE_ONLY_PATTERN.test(value)) {
        throw badRequest(`${fieldName} 必须是 YYYY-MM-DD 格式`);
    }
    const [year, month, day] = value.split('-').map(Number);
    const normalized = new Date(Date.UTC(year, month - 1, day));
    if (
        normalized.getUTCFullYear() !== year
        || normalized.getUTCMonth() !== month - 1
        || normalized.getUTCDate() !== day
    ) {
        throw badRequest(`${fieldName} 不是有效日期`);
    }
    return { year, month, day };
}

function countNaturalDays(startParts, endParts) {
    const start = Date.UTC(startParts.year, startParts.month - 1, startParts.day);
    const end = Date.UTC(endParts.year, endParts.month - 1, endParts.day);
    return Math.floor((end - start) / (24 * 60 * 60 * 1000)) + 1;
}

function formatBeijingDateKey(value) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).formatToParts(value);
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
}

function resolveExportPeriod({ startDate, endDate, period, now = new Date() } = {}) {
    const hasStart = startDate !== undefined && startDate !== null && startDate !== '';
    const hasEnd = endDate !== undefined && endDate !== null && endDate !== '';

    if (hasStart !== hasEnd) {
        throw badRequest('startDate 和 endDate 必须同时提供');
    }

    if (hasStart && hasEnd) {
        const startParts = parseDateOnly(startDate, 'startDate');
        const endParts = parseDateOnly(endDate, 'endDate');
        const naturalDays = countNaturalDays(startParts, endParts);
        if (naturalDays <= 0) {
            throw badRequest('endDate 不能早于 startDate');
        }
        if (naturalDays > MAX_EXPORT_DAYS) {
            throw badRequest(`单次最多导出 ${MAX_EXPORT_DAYS} 个自然日`);
        }

        return {
            periodStart: new Date(`${startDate}T00:00:00.000+08:00`),
            periodEnd: new Date(`${endDate}T23:59:59.999+08:00`),
            startDate,
            endDate,
            naturalDays,
            period: null,
        };
    }

    const requestedPeriod = period || DEFAULT_PERIOD;
    if (requestedPeriod !== DEFAULT_PERIOD) {
        throw badRequest(`period 仅支持 ${DEFAULT_PERIOD}`);
    }
    const { periodStart, periodEnd } = buildAgentStatsPeriod({ period: DEFAULT_PERIOD, now });
    return {
        periodStart,
        periodEnd,
        startDate: formatBeijingDateKey(periodStart),
        endDate: formatBeijingDateKey(periodEnd),
        naturalDays: null,
        period: DEFAULT_PERIOD,
    };
}

function parseExcludedUsernames(value = process.env.EXCLUDED_HANDLER_USERNAMES || '') {
    return String(value)
        .split(',')
        .map(item => item.trim())
        .filter(Boolean);
}

async function loadCurrentCustomerServiceAgents({ excludedUsernames } = {}) {
    const excluded = excludedUsernames || parseExcludedUsernames();
    const usernameWhere = excluded.length > 0 ? { [Op.notIn]: excluded } : undefined;
    const users = await User.findAll({
        where: {
            isActive: true,
            ...(usernameWhere ? { username: usernameWhere } : {}),
        },
        attributes: ['id', 'username', 'displayName'],
        include: [{
            model: PersonnelGroupMembership,
            as: 'personnelGroupMembership',
            required: true,
            attributes: ['position'],
            include: [{
                model: PersonnelGroup,
                as: 'group',
                required: true,
                attributes: ['id', 'name', 'kind'],
                where: {
                    kind: 'customer_service',
                    isActive: true,
                },
            }],
        }],
        order: [['displayName', 'ASC'], ['id', 'ASC']],
    });

    return users.map(user => {
        const plain = typeof user.get === 'function' ? user.get({ plain: true }) : user;
        const membership = plain.personnelGroupMembership;
        return {
            id: Number(plain.id),
            username: plain.username,
            displayName: plain.displayName || plain.username,
            groupId: String(membership.group.id),
            groupName: membership.group.name,
        };
    });
}

function sumQuality(rows = []) {
    return rows.reduce((total, row) => total + (Number(row.reviewedCount) || 0), 0);
}

function buildExportRows({ agents = [], processingStats = {}, agentQuality = {}, allQuality = {} } = {}) {
    const qualityByHandlerId = new Map(
        (agentQuality.handlerQuality || [])
            .filter(item => Number.isInteger(Number(item.handlerId)) && Number(item.handlerId) > 0)
            .map(item => [Number(item.handlerId), item])
    );
    const currentAgentIds = new Set(agents.map(agent => Number(agent.id)));

    const assignedMap = processingStats.customerServiceAssignedTicketCountByUserId
        || processingStats.assignedTicketCountByUserId
        || {};
    const handledMap = processingStats.customerServiceCompletedAssignedTicketCountByUserId
        || processingStats.completedAssignedTicketCountByUserId
        || processingStats.handledTicketCountByUserId
        || {};
    const pendingMap = processingStats.customerServicePendingAssignedTicketCountByUserId
        || processingStats.pendingAssignedTicketCountByUserId
        || {};

    const rows = agents.map(agent => {
        const userId = Number(agent.id);
        const quality = qualityByHandlerId.get(userId) || {};
        const assignedCount = Number(assignedMap[userId]) || 0;
        const handledCount = Number(handledMap[userId]) || 0;
        const pendingCount = Number(pendingMap[userId]) || 0;
        const reviewedCount = Number(quality.reviewedCount) || 0;
        const passedCount = Number(quality.passedCount) || 0;
        const failedCount = Number(quality.failedCount) || 0;
        return {
            userId,
            displayName: agent.displayName || agent.username,
            groupName: agent.groupName,
            assignedCount,
            handledCount,
            pendingCount,
            completionRate: assignedCount > 0 ? handledCount / assignedCount : null,
            reviewedCount,
            passedCount,
            failedCount,
            qualityPassRate: reviewedCount > 0 ? passedCount / reviewedCount : null,
        };
    }).sort((left, right) => (
        right.handledCount - left.handledCount
        || String(left.displayName).localeCompare(String(right.displayName), 'zh-CN')
    ));

    const allValidSamples = sumQuality(allQuality.handlerQuality);
    const agentSnapshotSamples = sumQuality(agentQuality.handlerQuality);
    const matchedCurrentAgents = (agentQuality.handlerQuality || [])
        .filter(item => currentAgentIds.has(Number(item.handlerId)))
        .reduce((total, item) => total + (Number(item.reviewedCount) || 0), 0);
    if (matchedCurrentAgents > agentSnapshotSamples || agentSnapshotSamples > allValidSamples) {
        throw new Error('质检样本对账失败，请稍后重试');
    }
    const unmatchedAgentSnapshot = agentSnapshotSamples - matchedCurrentAgents;
    const otherOrUnknown = allValidSamples - agentSnapshotSamples;

    const totals = rows.reduce((result, row) => ({
        assignedCount: result.assignedCount + row.assignedCount,
        handledCount: result.handledCount + row.handledCount,
        pendingCount: result.pendingCount + row.pendingCount,
        reviewedCount: result.reviewedCount + row.reviewedCount,
        passedCount: result.passedCount + row.passedCount,
        failedCount: result.failedCount + row.failedCount,
    }), {
        assignedCount: 0,
        handledCount: 0,
        pendingCount: 0,
        reviewedCount: 0,
        passedCount: 0,
        failedCount: 0,
    });

    return {
        rows,
        totals: {
            ...totals,
            completionRate: totals.assignedCount > 0 ? totals.handledCount / totals.assignedCount : null,
            qualityPassRate: totals.reviewedCount > 0 ? totals.passedCount / totals.reviewedCount : null,
        },
        reconciliation: {
            allValidSamples,
            agentSnapshotSamples,
            matchedCurrentAgents,
            unmatchedAgentSnapshot,
            otherOrUnknown,
        },
    };
}

function formatBeijingDateTime(value) {
    return new Intl.DateTimeFormat('zh-CN', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
    }).format(value).replace(/\//g, '-');
}

function applyHeaderStyle(row) {
    row.height = 24;
    row.eachCell(cell => {
        cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2563EB' } };
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
        cell.border = {
            bottom: { style: 'thin', color: { argb: 'FFD0D5DD' } },
        };
    });
}

function addWorkloadRow(sheet, row, label = null) {
    const values = [
        sanitizeSpreadsheetCell(label || row.displayName),
        label ? '' : sanitizeSpreadsheetCell(row.groupName),
        row.assignedCount,
        row.handledCount,
        row.pendingCount,
        row.completionRate === null ? '无指派' : row.completionRate,
        row.reviewedCount,
        row.passedCount,
        row.failedCount,
        row.qualityPassRate === null ? '无样本' : row.qualityPassRate,
    ];
    const excelRow = sheet.addRow(values);
    excelRow.getCell(6).numFmt = row.completionRate === null ? 'General' : '0.00%';
    excelRow.getCell(10).numFmt = row.qualityPassRate === null ? 'General' : '0.00%';
    for (const column of [3, 4, 5, 7, 8, 9]) {
        excelRow.getCell(column).numFmt = '0';
    }
    return excelRow;
}

function buildWorkbook({ account, period, generatedAt, rows, totals, reconciliation }) {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'MailFlow';
    workbook.created = generatedAt;
    workbook.modified = generatedAt;

    const workloadSheet = workbook.addWorksheet('客服工作量', {
        views: [{ state: 'frozen', ySplit: 1 }],
    });
    workloadSheet.columns = [
        { header: '客服姓名', key: 'displayName', width: 18 },
        { header: '客服组', key: 'groupName', width: 20 },
        { header: '周期内指派量', key: 'assignedCount', width: 15 },
        { header: '已处理量', key: 'handledCount', width: 13 },
        { header: '当前待处理量', key: 'pendingCount', width: 15 },
        { header: '完成率', key: 'completionRate', width: 13 },
        { header: '质检样本数', key: 'reviewedCount', width: 14 },
        { header: '质检通过数', key: 'passedCount', width: 14 },
        { header: '质检不通过数', key: 'failedCount', width: 16 },
        { header: '质检通过率', key: 'qualityPassRate', width: 14 },
    ];
    applyHeaderStyle(workloadSheet.getRow(1));
    workloadSheet.autoFilter = { from: 'A1', to: 'J1' };
    rows.forEach(row => addWorkloadRow(workloadSheet, row));
    const totalRow = addWorkloadRow(workloadSheet, totals, '合计');
    totalRow.font = { bold: true };
    totalRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF6FF' } };
    workloadSheet.eachRow((row, rowNumber) => {
        if (rowNumber === 1) return;
        row.alignment = { vertical: 'middle' };
        for (const column of [3, 4, 5, 6, 7, 8, 9, 10]) {
            row.getCell(column).alignment = { vertical: 'middle', horizontal: 'center' };
        }
    });

    const notesSheet = workbook.addWorksheet('口径说明', {
        views: [{ state: 'frozen', ySplit: 1 }],
    });
    notesSheet.columns = [
        { header: '项目', key: 'item', width: 28 },
        { header: '说明', key: 'description', width: 96 },
    ];
    applyHeaderStyle(notesSheet.getRow(1));
    const accountLabel = sanitizeSpreadsheetCell(account.externalCode || account.email || String(account.id));
    const noteRows = [
        ['业务线', accountLabel],
        ['统计范围', `${formatBeijingDateTime(period.periodStart)} 至 ${formatBeijingDateTime(period.periodEnd)}（北京时间）`],
        ['导出时间', `${formatBeijingDateTime(generatedAt)}（北京时间）`],
        ['人员范围', '只列导出时账号启用、且属于启用中客服组的人员。已离组、已停用或支持组人员不会进入本导出表；客服组名称也是导出时的当前值，不代表历史归属。'],
        ['周期内指派量', '按客服承担该任务责任段的指派时间落入所选范围统计，同一任务按现有客服数据页的事件回放规则计算。'],
        ['已处理量', '所选周期分给客服的任务中，截至导出时最终已经完成的数量；实际处理动作可能发生在周期结束之后。'],
        ['当前待处理量', '所选周期分给客服、截至导出时仍未完成的数量，不是历史月末快照。'],
        ['完成率', '已处理量 ÷ 周期内指派量。没有指派任务时显示“无指派”，不显示成 0%。'],
        ['质检样本', '只算已完成且结果明确为通过或不通过的质检。质检是抽样结果，按被质检原始邮件的收件时间归入所选范围，与工作量使用的指派时间不是同一个时间口径。'],
        ['质检通过率', '质检通过数 ÷（质检通过数 + 质检不通过数）。没有有效样本时显示“无样本”，不显示成 0%。'],
        ['业务线全部有效质检样本', reconciliation.allValidSamples],
        ['客服组快照质检样本', reconciliation.agentSnapshotSamples],
        ['已关联当前客服名单', reconciliation.matchedCurrentAgents],
        ['客服组快照但未关联当前名单', reconciliation.unmatchedAgentSnapshot],
        ['其他组或未知归属', reconciliation.otherOrUnknown],
        ['质检对账关系', '业务线全部有效质检样本 = 客服组快照质检样本 + 其他组或未知归属；客服组快照质检样本 = 已关联当前客服名单 + 客服组快照但未关联当前名单。'],
    ];
    noteRows.forEach(values => notesSheet.addRow(values));
    notesSheet.eachRow((row, rowNumber) => {
        if (rowNumber === 1) return;
        row.alignment = { vertical: 'top', wrapText: true };
        row.getCell(1).font = { bold: true };
    });

    return workbook;
}

function sanitizeFilenamePart(value, fallback) {
    const normalized = String(value || '')
        .trim()
        .replace(/[^A-Za-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '');
    return normalized || fallback;
}

async function createAgentWorkloadExport(params = {}, options = {}) {
    const dependencies = options.dependencies || {};
    const accountId = parseAccountId(params.accountId);
    const generatedAt = options.now instanceof Date ? options.now : new Date();
    const period = resolveExportPeriod({
        startDate: params.startDate,
        endDate: params.endDate,
        period: params.period,
        now: generatedAt,
    });
    const findAccount = dependencies.findAccount || ((id, findOptions) => MailAccount.findByPk(id, findOptions));
    const account = await findAccount(accountId, {
        attributes: ['id', 'email', 'externalCode', 'removedAt'],
    });
    assertMailAccountOperational(account);

    const loadAgents = dependencies.loadAgents || loadCurrentCustomerServiceAgents;
    const loadStatsRows = dependencies.loadAgentStatsRows || loadAgentStatsRows;
    const loadUserGroupHistory = dependencies.loadUserGroupHistory
        || (dependencies.loadAgentStatsRows ? (async () => ({})) : loadUserGroupHistoryByUserId);
    const getQualityStats = dependencies.getQualityStats || (query => qualityReviewService.getStats(query));
    const buildProcessingStats = dependencies.buildAgentProcessingStats || buildAgentProcessingStats;
    const buildExportWorkbook = dependencies.buildWorkbook || buildWorkbook;
    const agents = await loadAgents();
    const periodStartIso = period.periodStart.toISOString();
    const periodEndIso = period.periodEnd.toISOString();
    const [workloadSource, userGroupHistoryByUserId, agentQuality, allQuality] = await Promise.all([
        loadStatsRows({
            emailBaseWhere: { accountId },
            periodStart: period.periodStart,
            periodEnd: period.periodEnd,
        }),
        loadUserGroupHistory(),
        getQualityStats({
            accountId,
            businessScope: 'single',
            from: periodStartIso,
            to: periodEndIso,
            handlerGroup: 'agent',
        }),
        getQualityStats({
            accountId,
            businessScope: 'single',
            from: periodStartIso,
            to: periodEndIso,
            handlerGroup: 'all',
        }),
    ]);
    const processingStats = buildProcessingStats({
        ticketRows: workloadSource.baseTicketRows,
        eventRows: workloadSource.processingEvents,
        periodStart: period.periodStart,
        periodEnd: period.periodEnd,
        assignableUserIds: agents.map(agent => agent.id),
        userGroupHistoryByUserId,
    });
    const exportRows = buildExportRows({ agents, processingStats, agentQuality, allQuality });
    const workbook = buildExportWorkbook({
        account,
        period,
        generatedAt,
        ...exportRows,
    });
    const buffer = await workbook.xlsx.writeBuffer();
    const businessLine = sanitizeFilenamePart(account.externalCode, `account-${account.id}`);
    const filename = `客服工作量_${businessLine}_${period.startDate}_${period.endDate}.xlsx`;

    return {
        buffer: Buffer.from(buffer),
        filename,
        mimeType: XLSX_MIME_TYPE,
        period,
        reconciliation: exportRows.reconciliation,
    };
}

module.exports = {
    MAX_EXPORT_DAYS,
    XLSX_MIME_TYPE,
    createAgentWorkloadExport,
    _internal: {
        buildExportRows,
        buildWorkbook,
        countNaturalDays,
        formatBeijingDateKey,
        loadCurrentCustomerServiceAgents,
        parseAccountId,
        parseDateOnly,
        parseExcludedUsernames,
        resolveExportPeriod,
        sanitizeFilenamePart,
    },
};
