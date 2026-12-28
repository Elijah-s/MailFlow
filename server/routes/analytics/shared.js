const { assertCalendarDate, beijingDate: formatDate, beijingDateRange, beijingWeek, shiftDateStr } = require('../../utils/beijingDateRange');
const { Email, MailAccount, sequelize } = require('../../models');
const { Op } = require('sequelize');
const {
    assertMailAccountOperational,
} = require('../../services/mailAccountLifecycleService');
const { buildIncomingInboxEmailWhere } = require('../../utils/inScope');
const {
    buildFallbackSnapshotMeta,
    buildReportStaleness,
} = require('../../utils/analyticsSnapshot');

const HIDDEN_SYSTEM_CATEGORIES = ['duplicate', 'uncategorized', 'spam'];
const ANALYSIS_REPORT_SECTION_TITLES = Object.freeze([
    '1. 数据总览',
    '2. 重点变化',
    '3. 问题类型拆解',
    '4. 需要产品/运营关注的问题',
    '5. 客服侧建议',
]);

function validAnalysis(text) {
    return typeof text === 'string' && !!text.trim() && !/^生成分析失败，请重试。?$/.test(text.trim());
}

function buildAnalysisReportTitle(accountLabel) {
    return `# ${accountLabel} 项目周度用户反馈分析报告`;
}

function sendBusyJson(res, err) {
    return res.status(503).json({
        error: err?.message || 'AI provider is busy',
        code: 'AI_PROVIDER_BUSY',
        retryable: true,
    });
}

function parseAccountId(value) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        const error = new Error('accountId is invalid');
        error.statusCode = 400;
        throw error;
    }
    return parsed;
}

async function loadOperationalAnalyticsAccount(accountId) {
    const account = await MailAccount.findByPk(parseAccountId(accountId), {
        attributes: ['id', 'email', 'externalCode', 'removedAt'],
    });
    return assertMailAccountOperational(account);
}

function formatShortDate(date) {
    return formatDate(date).slice(5).replace('-', '.');
}

/**
 * Helper: Calculate change rate
 */
function calcChangeRate(current, previous) {
    if (previous === 0) {
        return current > 0 ? '+100.00%' : '0.00%';
    }
    const rate = ((current - previous) / previous) * 100;
    const sign = rate >= 0 ? '+' : '';
    return `${sign}${rate.toFixed(2)}%`;
}

function buildOverallDedupeStats(rows = []) {
    const senderCounts = {};

    for (const row of rows) {
        const sender = normalizeSender(row?.from);
        if (!sender) continue;
        senderCounts[sender] = (senderCounts[sender] || 0) + 1;
    }

    const counts = Object.values(senderCounts);
    const repeatCounts = counts.filter(count => count > 1);

    return {
        uniqueSenders: counts.length,
        repeatSenderCount: repeatCounts.length,
        extraRepeatEmails: repeatCounts.reduce((sum, count) => sum + (count - 1), 0),
    };
}

/**
 * Helper: Get account label from email
 */
function getAccountLabel(email) {
    if (!email) return 'Unknown';
    // Shared local parts such as support@ say nothing, so prefer the domain name.
    const domain = email.split('@')[1]?.split('.')[0];
    return (domain || email.split('@')[0])?.substring(0, 12)?.toUpperCase() || 'OTHER';
}

const MAX_ANALYTICS_PERIOD_DAYS = 366;
function buildPeriodContext({ weekStart, weekEnd }) {
    if (weekStart != null) assertCalendarDate(weekStart, 'weekStart');
    if (weekEnd != null) assertCalendarDate(weekEnd, 'weekEnd');
    const currentStartStr = weekStart ?? beijingWeek().start;
    const currentEndStr = weekEnd ?? shiftDateStr(currentStartStr, 6);
    const current = beijingDateRange(currentStartStr, currentEndStr);
    const periodDurationDays = (current.endExclusive - current.start) / 86400000;
    if (!Number.isFinite(periodDurationDays) || periodDurationDays <= 0) {
        const err = new Error('结束日期不能早于开始日期');
        err.statusCode = 400;
        throw err;
    }
    if (periodDurationDays > MAX_ANALYTICS_PERIOD_DAYS) {
        const err = new Error(`统计日期范围不能超过 ${MAX_ANALYTICS_PERIOD_DAYS} 天`);
        err.statusCode = 400;
        throw err;
    }

    const prevEndStr = shiftDateStr(currentStartStr, -1);
    const prevStartStr = shiftDateStr(prevEndStr, -(periodDurationDays - 1));

    function period(startStr, endStr, range) {
        return {
            start: range.start, end: range.endInclusive, endExclusive: range.endExclusive, startStr, endStr,
            label: formatShortDate(range.start) + '-' + formatShortDate(range.endInclusive),
        };
    }
    return {
        current: period(currentStartStr, currentEndStr, current),
        compare: period(prevStartStr, prevEndStr, beijingDateRange(prevStartStr, prevEndStr)),
        periodDurationDays,
    };
}

async function getPeriodAggregate({ accountId, periodStart, periodEndExclusive }) {
    const result = await Email.findOne({
        attributes: [
            [sequelize.fn('COUNT', sequelize.col('id')), 'count'],
            [sequelize.fn('MAX', sequelize.col('updatedAt')), 'maxUpdatedAt'],
        ],
        where: buildIncomingInboxEmailWhere({
            accountId,
            receivedAt: {
                [Op.gte]: periodStart,
                [Op.lt]: periodEndExclusive,
            },
        }),
        raw: true,
    });

    return {
        total: Number(result?.count || 0),
        maxUpdatedAt: result?.maxUpdatedAt ? new Date(result.maxUpdatedAt).toISOString() : null,
    };
}

async function getLiveReportBaseline({ accountId, currentPeriod, comparePeriod }) {
    const [current, previous] = await Promise.all([
        getPeriodAggregate({
            accountId,
            periodStart: currentPeriod.start,
            periodEndExclusive: currentPeriod.endExclusive,
        }),
        getPeriodAggregate({
            accountId,
            periodStart: comparePeriod.start,
            periodEndExclusive: comparePeriod.endExclusive,
        }),
    ]);

    return {
        currentTotal: current.total,
        previousTotal: previous.total,
        currentMaxUpdatedAt: current.maxUpdatedAt,
        previousMaxUpdatedAt: previous.maxUpdatedAt,
    };
}

function getSnapshotMetaForReport(report) {
    if (report?.snapshotMeta) {
        return report.snapshotMeta;
    }

    return buildFallbackSnapshotMeta(report);
}

async function getReportStaleness(report, baselines) {
    if (!report?.accountId || !report?.dateRangeStart || !report?.dateRangeEnd) {
        return null;
    }
    if (report.account?.removedAt) {
        return null;
    }

    const periodContext = buildPeriodContext({
        weekStart: report.dateRangeStart,
        weekEnd: report.dateRangeEnd,
    });
    // Share in-flight queries, but compare each snapshot independently.
    const key = [report.accountId, report.dateRangeStart, report.dateRangeEnd].join(':');
    const pending = baselines?.get(key) ?? getLiveReportBaseline({
        accountId: report.accountId,
        currentPeriod: periodContext.current,
        comparePeriod: periodContext.compare,
    });
    baselines?.set(key, pending);
    const liveBaseline = await pending;

    return buildReportStaleness({
        snapshotMeta: getSnapshotMetaForReport(report),
        liveCurrentTotal: liveBaseline.currentTotal,
        livePreviousTotal: liveBaseline.previousTotal,
        liveCurrentMaxUpdatedAt: liveBaseline.currentMaxUpdatedAt,
        livePreviousMaxUpdatedAt: liveBaseline.previousMaxUpdatedAt,
    });
}

/**
 * 争议关键词 - 全球化
 * 用于检测用户是否表达了发起争议退款的意图
 */
const DISPUTE_KEYWORDS = [
    // 中文
    '联系银行', '银行争议', '发卡行', '信用卡拒付', '争议退款',
    '发起争议', '申请拒付', '拒付', '强制退款',
    // English
    'chargeback', 'dispute', 'contact bank', 'contact my bank',
    'card issuer', 'credit card dispute', 'file a dispute',
    'open a dispute', 'paypal claim', 'paypal dispute', 'bank dispute',
    // 日本語
    'チャージバック', '銀行に連絡', 'カード会社',
    // 한국어
    '분쟁', '차지백', '카드사',
    // Español / Deutsch / Français
    'disputa', 'contracargo', 'rückbuchung', 'litige', 'rétrofacturation',
];

/**
 * Helper: 检查文本是否包含争议关键词
 */
function containsDisputeKeyword(text) {
    if (!text) return false;
    const lowerText = text.toLowerCase();
    return DISPUTE_KEYWORDS.some(kw => lowerText.includes(kw.toLowerCase()));
}

/**
 * Helper: 计算退款挽留率
 * @param {Array} emails - 退款类邮件列表 (已按发件人分组)
 * @returns {Object} retentionStats
 */
function calculateRetentionStats(refundEmails) {
    // 按发件人邮箱分组
    const userEmailsMap = {};
    for (const email of refundEmails) {
        const sender = (email.from || '').toLowerCase().trim();
        if (!sender) continue;
        if (!userEmailsMap[sender]) {
            userEmailsMap[sender] = [];
        }
        userEmailsMap[sender].push(email);
    }

    let totalUsers = 0;
    let directDisputeUsers = 0;
    let retainedUsers = 0;
    let lostUsers = 0;

    for (const sender of Object.keys(userEmailsMap)) {
        totalUsers++;
        // 按时间排序
        const emails = userEmailsMap[sender].sort(
            (a, b) => new Date(a.receivedAt) - new Date(b.receivedAt)
        );

        const firstEmail = emails[0];
        const firstEmailText = (firstEmail.body || '') + ' ' + (firstEmail.subject || '');

        // 首封邮件即含争议关键词 → 直接争议用户，排除
        if (containsDisputeKeyword(firstEmailText)) {
            directDisputeUsers++;
            continue;
        }

        // 检查后续邮件是否出现争议关键词
        const laterEmails = emails.slice(1);
        const hasLaterDispute = laterEmails.some(e => {
            const text = (e.body || '') + ' ' + (e.subject || '');
            return containsDisputeKeyword(text);
        });

        if (hasLaterDispute) {
            lostUsers++;  // 挽留失败
        } else {
            retainedUsers++;  // 挽留成功
        }
    }

    const retainableUsers = retainedUsers + lostUsers;
    const retentionRate = retainableUsers > 0
        ? ((retainedUsers / retainableUsers) * 100).toFixed(1) + '%'
        : 'N/A';

    return {
        totalUsers,
        directDisputeUsers,
        retainableUsers,
        retainedUsers,
        lostUsers,
        retentionRate
    };
}

function normalizeSender(sender) {
    const raw = String(sender || '').trim();
    if (!raw) return '';

    const match = raw.match(/<([^>]+@[^>]+)>/);
    const normalized = (match?.[1] || raw).trim().toLowerCase();
    return normalized;
}

function getEmptyCategoryDedupeStats() {
    return {
        currentUniqueSenders: 0,
        previousUniqueSenders: 0,
        currentRepeatSenderCount: 0,
        previousRepeatSenderCount: 0,
        currentEmailsFromRepeatSenders: 0,
        previousEmailsFromRepeatSenders: 0,
        currentExtraRepeatEmails: 0,
        previousExtraRepeatEmails: 0,
        currentTopRepeatSenders: [],
        previousTopRepeatSenders: [],
    };
}

function buildCategoryDedupeMap(rows = []) {
    const categorySenderCounts = {};

    for (const row of rows) {
        const category = row.category || 'uncategorized';
        const sender = normalizeSender(row.from);
        if (!sender) continue;

        if (!categorySenderCounts[category]) {
            categorySenderCounts[category] = {};
        }

        categorySenderCounts[category][sender] = (categorySenderCounts[category][sender] || 0) + 1;
    }

    const result = {};

    for (const [category, senderCounts] of Object.entries(categorySenderCounts)) {
        const entries = Object.entries(senderCounts)
            .map(([sender, count]) => ({ sender, count }))
            .sort((a, b) => b.count - a.count || a.sender.localeCompare(b.sender));

        const repeatEntries = entries.filter(item => item.count > 1);
        const emailsFromRepeatSenders = repeatEntries.reduce((sum, item) => sum + item.count, 0);
        const extraRepeatEmails = repeatEntries.reduce((sum, item) => sum + (item.count - 1), 0);

        result[category] = {
            uniqueSenders: entries.length,
            repeatSenderCount: repeatEntries.length,
            emailsFromRepeatSenders,
            extraRepeatEmails,
            topRepeatSenders: repeatEntries.slice(0, 5),
        };
    }

    return result;
}

function mergeCategoryDedupeStats(currentStats, previousStats) {
    const current = currentStats || getEmptyCategoryDedupeStats();
    const previous = previousStats || getEmptyCategoryDedupeStats();

    return {
        currentUniqueSenders: current.uniqueSenders || 0,
        previousUniqueSenders: previous.uniqueSenders || 0,
        currentRepeatSenderCount: current.repeatSenderCount || 0,
        previousRepeatSenderCount: previous.repeatSenderCount || 0,
        currentEmailsFromRepeatSenders: current.emailsFromRepeatSenders || 0,
        previousEmailsFromRepeatSenders: previous.emailsFromRepeatSenders || 0,
        currentExtraRepeatEmails: current.extraRepeatEmails || 0,
        previousExtraRepeatEmails: previous.extraRepeatEmails || 0,
        currentTopRepeatSenders: current.topRepeatSenders || [],
        previousTopRepeatSenders: previous.topRepeatSenders || [],
    };
}

module.exports = {
    validAnalysis,
    HIDDEN_SYSTEM_CATEGORIES,
    ANALYSIS_REPORT_SECTION_TITLES,
    buildAnalysisReportTitle,
    sendBusyJson,
    loadOperationalAnalyticsAccount,
    formatDate,
    formatShortDate,
    calcChangeRate,
    buildOverallDedupeStats,
    getAccountLabel,
    buildPeriodContext,
    getLiveReportBaseline,
    getSnapshotMetaForReport,
    getReportStaleness,
    calculateRetentionStats,
    normalizeSender,
    buildCategoryDedupeMap,
    mergeCategoryDedupeStats,
};
