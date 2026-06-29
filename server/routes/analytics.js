/**
 * Analytics Routes - 数据分析模块
 * 
 * API Endpoints:
 * - GET /api/analytics/weekly-report - 获取周报数据
 * - POST /api/analytics/generate-analysis - AI 生成分析报告
 * - GET /api/analytics/export - 导出报表 (Excel/PDF)
 */

const express = require('express');
const { Email, EmailCategory, MailAccount, AnalyticsReport, sequelize } = require('../models');
const { Op } = require('sequelize');
const { authMiddleware } = require('../middleware/auth');
const { requirePermission, PERMISSIONS } = require('../middleware/permissions');
const {
    loadAiConfigForAnalytics,
    getCustomPrompt,
    updateCustomPrompt,
} = require('../services/analyticsPromptConfig');
const workloadScheduler = require('../services/workloadScheduler');
const { buildIncomingInboxEmailWhere } = require('../utils/inScope');
const { assertSafeHttpUrl, getSafeAllowLoopback } = require('../utils/ssrfGuard');
const {
    buildFallbackSnapshotMeta,
    buildReportSnapshot,
    buildReportStaleness,
    buildSnapshotMeta,
} = require('../utils/analyticsSnapshot');
const crypto = require('crypto');

const router = express.Router();
const HIDDEN_SYSTEM_CATEGORIES = ['duplicate', 'uncategorized', 'spam'];
const ANALYSIS_REPORT_SECTION_TITLES = Object.freeze([
    '1. 数据总览',
    '2. 重点变化',
    '3. 问题类型拆解',
    '4. 产品/运营风险',
    '5. 建议动作',
]);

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

async function generateAnalysisAiResponse({
    candidates,
    aiPrompt,
    accountLabel,
    periodLabel,
    currentTotal,
    previousTotal,
    changeRateStr,
    categoryList,
    reportSnapshot,
    snapshotMeta,
    runFeature = workloadScheduler.runFeature,
    fetchImpl = fetch,
    assertSafeHttpUrlImpl = assertSafeHttpUrl,
    allowLoopback = getSafeAllowLoopback(),
    resolveBaseUrlImpl = baseUrl => {
        if (!baseUrl) return baseUrl;
        if (process.env.NODE_ENV !== 'production') {
            return baseUrl.replace(/host\.docker\.internal/g, 'localhost');
        }
        return baseUrl;
    },
}) {
    const AI_TIMEOUT_MS = 300000;
    const MAX_RETRIES = 2;

    try {
        const generated = await runFeature('analytics_report', {
            candidates,
            run: async ({ provider, model }) => {
                const baseUrl = resolveBaseUrlImpl(provider.baseUrl);
                const endpoint = baseUrl.includes('/chat/completions') ? baseUrl :
                    (baseUrl.includes('/v1') ? `${baseUrl.replace(/\/$/, '')}/chat/completions` : `${baseUrl.replace(/\/$/, '')}/v1/chat/completions`);
                await assertSafeHttpUrlImpl(endpoint, { allowLoopback });

                let lastError = null;
                let analysisText = '';

                for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
                    try {
                        if (attempt > 0) {
                            console.log(`[Analytics] Retrying AI request (attempt ${attempt + 1}/${MAX_RETRIES + 1})...`);
                        }

                        const controller = new AbortController();
                        const timeoutId = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);
                        let response;
                        try {
                            response = await fetchImpl(endpoint, {
                                method: 'POST',
                                headers: {
                                    'Content-Type': 'application/json',
                                    'Authorization': `Bearer ${provider.apiKey}`
                                },
                                body: JSON.stringify({
                                    model: model || provider.models?.[0] || 'gpt-3.5-turbo',
                                    messages: [
                                    { role: 'system', content: '你是一个专业的产品问题分析师，擅长从用户反馈数据中提取洞察。你正在分析一款面向全球用户的产品或服务的用户反馈数据。' },
                                        { role: 'user', content: aiPrompt }
                                    ],
                                    max_tokens: 2000,
                                    temperature: 0.7,
                                    stream: true
                                }),
                                signal: controller.signal
                            });
                        } finally {
                            clearTimeout(timeoutId);
                        }

                        if (!response.ok) {
                            const errorText = await response.text();
                            console.error('[Analytics] AI API error:', response.status, errorText);
                            lastError = new Error(`AI API error: ${response.status}`);
                            continue;
                        }

                        analysisText = '';
                        let responseModel = model;
                        const reader = response.body;
                        const decoder = new TextDecoder();
                        let buffer = '';

                        for await (const chunk of reader) {
                            buffer += decoder.decode(chunk, { stream: true });
                            const lines = buffer.split('\n');
                            buffer = lines.pop() || '';

                            for (const line of lines) {
                                const trimmed = line.trim();
                                if (!trimmed || !trimmed.startsWith('data: ')) continue;
                                const data = trimmed.slice(6);
                                if (data === '[DONE]') break;

                                try {
                                    const parsed = JSON.parse(data);
                                    const content = parsed.choices?.[0]?.delta?.content || '';
                                    if (content) analysisText += content;
                                    if (parsed.model && !responseModel) responseModel = parsed.model;
                                } catch (_parseErr) {
                                    // Skip malformed SSE payloads
                                }
                            }
                        }

                        if (analysisText) {
                            console.log(`[Analytics] ✅ 流式生成报告成功，模型: ${responseModel}，长度: ${analysisText.length} 字符`);
                            return {
                                analysis: analysisText,
                                model: responseModel || model,
                            };
                        }

                        lastError = new Error('AI 返回内容为空');
                    } catch (err) {
                        lastError = err;
                        console.error(`[Analytics] AI request error (attempt ${attempt + 1}):`, err.message);
                        if (attempt < MAX_RETRIES) {
                            await new Promise(resolve => setTimeout(resolve, 1000));
                        }
                    }
                }

                throw lastError || new Error('AI 服务暂时不可用');
            },
        });

        return {
            analysis: generated.analysis,
            aiGenerated: true,
            model: generated.model,
            generatedAt: new Date().toISOString(),
            reportSnapshot,
            snapshotMeta,
        };
    } catch (err) {
        if (workloadScheduler.isBusyError(err)) {
            throw err;
        }

        console.error('[Analytics] All AI retries failed:', err?.message);
        return {
            analysis: generatePlaceholderAnalysis(accountLabel, periodLabel, currentTotal, previousTotal, changeRateStr, categoryList),
            aiGenerated: false,
            reportSnapshot,
            snapshotMeta,
            error: `AI 服务暂时不可用：${err?.message || '请稍后重试'}`,
        };
    }
}

function buildAnalysisReportStructureGuide() {
    return [
        `${buildAnalysisReportTitle('${accountLabel}')}`,
        ...ANALYSIS_REPORT_SECTION_TITLES.map(title => `## ${title}`),
    ].join('\n');
}

function selectAnalysisPromptTemplate(aiConfig, accountId, account) {
    return aiConfig?.customPrompts?.[accountId] || getDefaultAnalysisPrompt(account);
}

/**
 * Helper: Get Monday of the week containing the given date
 */
function getWeekStart(date = new Date()) {
    const d = new Date(date);
    const day = d.getDay();
    const diff = d.getDate() - day + (day === 0 ? -6 : 1); // Adjust for Sunday
    d.setDate(diff);
    d.setHours(0, 0, 0, 0);
    return d;
}

/**
 * Helper: Get Sunday (end of week) from week start
 */
function getWeekEnd(weekStart) {
    const d = new Date(weekStart);
    d.setDate(d.getDate() + 6);
    d.setHours(23, 59, 59, 999);
    return d;
}

/**
 * Helper: 日期字符串偏移（纯字符串运算，无时区陷阱）
 * @param {string} dateStr - YYYY-MM-DD 格式
 * @param {number} days - 偏移天数（正数向后，负数向前）
 * @returns {string} YYYY-MM-DD
 */
function shiftDateStr(dateStr, days) {
    const d = new Date(dateStr + 'T12:00:00Z'); // 用 UTC 正午，避免日期边界偏移
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
}

/**
 * Helper: Format date as YYYY-MM-DD (UTC+8)
 */
function formatDate(date) {
    const utc8 = new Date(date.getTime() + 8 * 60 * 60 * 1000);
    return utc8.toISOString().slice(0, 10);
}

/**
 * Helper: Format date as MM.DD (UTC+8)
 */
function formatShortDate(date) {
    const utc8 = new Date(date.getTime() + 8 * 60 * 60 * 1000);
    const m = (utc8.getUTCMonth() + 1).toString().padStart(2, '0');
    const d = utc8.getUTCDate().toString().padStart(2, '0');
    return `${m}.${d}`;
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

/**
 * Helper: Get account label from the public account code, falling back to email.
 */
function getAccountLabel(account) {
    const externalCode = String(account?.externalCode || '').trim();
    if (externalCode) return externalCode.substring(0, 12).toUpperCase();

    const email = String(account?.email || '').trim();
    if (!email) return 'Unknown';
    const domainPart = email.split('@')[1]?.split('.')[0] || '';
    return domainPart.substring(0, 12).toUpperCase() || email.split('@')[0]?.substring(0, 12)?.toUpperCase() || 'OTHER';
}

function getAnalysisPromptContext(account) {
    const accountLabel = getAccountLabel(account);

    return {
        accountLabel,
        productName: accountLabel,
        productAlias: accountLabel,
        description: `${accountLabel} 项目的用户反馈分析。`,
        features: [
            '核心产品功能与使用体验',
            '账号、登录、订阅或付费相关流程',
            '服务稳定性与交付质量',
            '客服响应与问题处理体验'
        ]
    };
}

function buildPeriodContext({ weekStart: weekStartParam, weekEnd: weekEndParam }) {
    const currentPeriodStart = weekStartParam ? new Date(weekStartParam + 'T00:00:00+08:00') : getWeekStart();
    const currentPeriodEnd = weekEndParam
        ? (() => { const d = new Date(weekEndParam + 'T23:59:59+08:00'); return d; })()
        : getWeekEnd(currentPeriodStart);

    const currentStartStr = weekStartParam || formatDate(currentPeriodStart);
    const currentEndStr = weekEndParam || formatDate(currentPeriodEnd);

    const periodDurationDays = Math.round(
        (new Date(currentEndStr + 'T12:00:00Z') - new Date(currentStartStr + 'T12:00:00Z')) / (1000 * 60 * 60 * 24)
    ) + 1;

    const prevEndStr = shiftDateStr(currentStartStr, -1);
    const prevStartStr = shiftDateStr(prevEndStr, -(periodDurationDays - 1));

    const previousPeriodStart = new Date(prevStartStr + 'T00:00:00+08:00');
    const previousPeriodEnd = new Date(prevEndStr + 'T23:59:59+08:00');

    return {
        current: {
            start: currentPeriodStart,
            end: currentPeriodEnd,
            startStr: currentStartStr,
            endStr: currentEndStr,
            label: `${formatShortDate(currentPeriodStart)}-${formatShortDate(currentPeriodEnd)}`,
        },
        compare: {
            start: previousPeriodStart,
            end: previousPeriodEnd,
            startStr: prevStartStr,
            endStr: prevEndStr,
            label: `${formatShortDate(previousPeriodStart)}-${formatShortDate(previousPeriodEnd)}`,
        },
        periodDurationDays,
    };
}

async function getPeriodAggregate({ accountId, periodStart, periodEnd, hiddenCategories = HIDDEN_SYSTEM_CATEGORIES }) {
    const result = await Email.findOne({
        attributes: [
            [sequelize.fn('COUNT', sequelize.col('id')), 'count'],
            [sequelize.fn('MAX', sequelize.col('updatedAt')), 'maxUpdatedAt'],
        ],
        where: buildIncomingInboxEmailWhere({
            accountId,
            category: { [Op.notIn]: hiddenCategories },
            receivedAt: {
                [Op.gte]: periodStart,
                [Op.lt]: new Date(periodEnd.getTime() + 1),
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
            periodEnd: currentPeriod.end,
        }),
        getPeriodAggregate({
            accountId,
            periodStart: comparePeriod.start,
            periodEnd: comparePeriod.end,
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

async function getReportStaleness(report) {
    if (!report?.accountId || !report?.dateRangeStart || !report?.dateRangeEnd) {
        return null;
    }

    const periodContext = buildPeriodContext({
        weekStart: report.dateRangeStart,
        weekEnd: report.dateRangeEnd,
    });
    const liveBaseline = await getLiveReportBaseline({
        accountId: report.accountId,
        currentPeriod: periodContext.current,
        comparePeriod: periodContext.compare,
    });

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

/**
 * GET /api/analytics/weekly-report
 * Get weekly report data for the specified date range and account
 */
router.get('/weekly-report', authMiddleware, async (req, res) => {
    try {
        const { weekStart: weekStartParam, weekEnd: weekEndParam, accountId } = req.query;

        if (!accountId) {
            return res.status(400).json({ error: 'accountId is required' });
        }

        const periodContext = buildPeriodContext({
            weekStart: weekStartParam,
            weekEnd: weekEndParam,
        });
        const currentWeekStart = periodContext.current.start;
        const currentWeekEnd = periodContext.current.end;
        const previousWeekStart = periodContext.compare.start;
        const previousWeekEnd = periodContext.compare.end;

        const accountIdNum = Number(accountId);

        // Get account info
        const account = await MailAccount.findByPk(accountIdNum);
        const accountLabel = account ? getAccountLabel(account) : 'Unknown';

        // ========================================
        // Module 1: Weekly Summary Statistics
        // ========================================

        // Hidden system categories (same as category display filter)
        // Current week total (excluding hidden categories)
        const currentTotal = await Email.count({
            where: buildIncomingInboxEmailWhere({
                accountId: accountIdNum,
                category: { [Op.notIn]: HIDDEN_SYSTEM_CATEGORIES },
                receivedAt: {
                    [Op.gte]: currentWeekStart,
                    [Op.lt]: new Date(currentWeekEnd.getTime() + 1)
                }
            })
        });

        // Previous week total (excluding hidden categories)
        const previousTotal = await Email.count({
            where: buildIncomingInboxEmailWhere({
                accountId: accountIdNum,
                category: { [Op.notIn]: HIDDEN_SYSTEM_CATEGORIES },
                receivedAt: {
                    [Op.gte]: previousWeekStart,
                    [Op.lt]: new Date(previousWeekEnd.getTime() + 1)
                }
            })
        });

        // Current week handling status distribution
        const currentStatusStats = await Email.findAll({
            attributes: [
                'handlingStatus',
                [sequelize.fn('COUNT', sequelize.col('id')), 'count']
            ],
            where: buildIncomingInboxEmailWhere({
                accountId: accountIdNum,
                receivedAt: {
                    [Op.gte]: currentWeekStart,
                    [Op.lt]: new Date(currentWeekEnd.getTime() + 1)
                }
            }),
            group: ['handlingStatus'],
            raw: true
        });

        const handlingStatusMap = {
            replied_closed: 0,
            replied_followup: 0,
            pending_verification: 0,
            on_hold: 0,
            unset: 0
        };
        currentStatusStats.forEach(s => {
            if (s.handlingStatus && handlingStatusMap.hasOwnProperty(s.handlingStatus)) {
                handlingStatusMap[s.handlingStatus] = parseInt(s.count) || 0;
            } else {
                handlingStatusMap.unset += parseInt(s.count) || 0;
            }
        });

        // ========================================
        // Module 2: Category Statistics
        // ========================================

        // Get all categories for display names
        const categories = await EmailCategory.findAll({ raw: true });
        const categoryMap = {};
        categories.forEach(c => { categoryMap[c.name] = c; });

        // Current week category stats
        const currentCategoryStats = await Email.findAll({
            attributes: [
                'category',
                [sequelize.fn('COUNT', sequelize.col('id')), 'count']
            ],
            where: buildIncomingInboxEmailWhere({
                accountId: accountIdNum,
                receivedAt: {
                    [Op.gte]: currentWeekStart,
                    [Op.lt]: new Date(currentWeekEnd.getTime() + 1)
                }
            }),
            group: ['category'],
            raw: true
        });

        // Previous week category stats
        const previousCategoryStats = await Email.findAll({
            attributes: [
                'category',
                [sequelize.fn('COUNT', sequelize.col('id')), 'count']
            ],
            where: buildIncomingInboxEmailWhere({
                accountId: accountIdNum,
                receivedAt: {
                    [Op.gte]: previousWeekStart,
                    [Op.lt]: new Date(previousWeekEnd.getTime() + 1)
                }
            }),
            group: ['category'],
            raw: true
        });

        const [currentCategorySenderRows, previousCategorySenderRows] = await Promise.all([
            Email.findAll({
                attributes: ['category', 'from'],
                where: buildIncomingInboxEmailWhere({
                    accountId: accountIdNum,
                    category: { [Op.notIn]: HIDDEN_SYSTEM_CATEGORIES },
                    receivedAt: {
                        [Op.gte]: currentWeekStart,
                        [Op.lt]: new Date(currentWeekEnd.getTime() + 1)
                    }
                }),
                raw: true
            }),
            Email.findAll({
                attributes: ['category', 'from'],
                where: buildIncomingInboxEmailWhere({
                    accountId: accountIdNum,
                    category: { [Op.notIn]: HIDDEN_SYSTEM_CATEGORIES },
                    receivedAt: {
                        [Op.gte]: previousWeekStart,
                        [Op.lt]: new Date(previousWeekEnd.getTime() + 1)
                    }
                }),
                raw: true
            })
        ]);

        const currentCategoryDedupeMap = buildCategoryDedupeMap(currentCategorySenderRows);
        const previousCategoryDedupeMap = buildCategoryDedupeMap(previousCategorySenderRows);

        // Merge current and previous stats
        const currentCategoryMap = {};
        currentCategoryStats.forEach(s => {
            const key = s.category || 'uncategorized';
            currentCategoryMap[key] = parseInt(s.count) || 0;
        });

        const previousCategoryMap = {};
        previousCategoryStats.forEach(s => {
            const key = s.category || 'uncategorized';
            previousCategoryMap[key] = parseInt(s.count) || 0;
        });

        // Combine all categories
        const allCategories = new Set([
            ...Object.keys(currentCategoryMap),
            ...Object.keys(previousCategoryMap)
        ]);

        // System categories to hide
        const hiddenCategories = ['duplicate', 'uncategorized', 'spam'];

        const categoryStatsResult = Array.from(allCategories)
            .filter(cat => !hiddenCategories.includes(cat))
            .map(cat => {
                const current = currentCategoryMap[cat] || 0;
                const previous = previousCategoryMap[cat] || 0;
                const meta = categoryMap[cat];
                return {
                    accountLabel,
                    category: cat,
                    displayName: meta?.displayName || cat,
                    current,
                    previous,
                    changeRate: calcChangeRate(current, previous),
                    changeValue: current - previous,
                    dedupeStats: mergeCategoryDedupeStats(
                        currentCategoryDedupeMap[cat],
                        previousCategoryDedupeMap[cat],
                    ),
                };
            })
            .sort((a, b) => b.current - a.current);

        // ========================================
        // 退款挽留率统计 (仅针对 account_refund)
        // ========================================
        const refundCategoryItem = categoryStatsResult.find(c => c.category === 'account_refund');
        if (refundCategoryItem) {
            // 查询周期内所有退款类来信邮件
            const refundEmails = await Email.findAll({
                attributes: ['id', 'from', 'subject', 'body', 'receivedAt'],
                where: buildIncomingInboxEmailWhere({
                    accountId: accountIdNum,
                    category: 'account_refund',
                    receivedAt: {
                        [Op.gte]: currentWeekStart,
                        [Op.lt]: new Date(currentWeekEnd.getTime() + 1)
                    }
                }),
                order: [['receivedAt', 'ASC']],
                raw: true
            });

            // 计算挽留率
            refundCategoryItem.retentionStats = calculateRetentionStats(refundEmails);
        }

        // ========================================
        // Module 3: Daily Trend
        // ========================================

        // 使用本地时区（东八区）进行日期分组，避免UTC时差导致日期偏移
        const dailyTrendStats = await Email.findAll({
            attributes: [
                [sequelize.literal(`DATE("receivedAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Shanghai')`), 'date'],
                [sequelize.fn('COUNT', sequelize.col('id')), 'count']
            ],
            where: buildIncomingInboxEmailWhere({
                accountId: accountIdNum,
                receivedAt: {
                    [Op.gte]: currentWeekStart,
                    [Op.lt]: new Date(currentWeekEnd.getTime() + 1)
                }
            }),
            group: [sequelize.literal(`DATE("receivedAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Shanghai')`)],
            order: [[sequelize.literal(`DATE("receivedAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Shanghai')`), 'ASC']],
            raw: true
        });

        // 构建查询结果的日期->数量映射
        const trendDataMap = {};
        dailyTrendStats.forEach(d => {
            trendDataMap[d.date] = parseInt(d.count) || 0;
        });

        // 生成用户选择范围内的完整日期列表，填充没有数据的日期为0
        const dailyTrend = [];
        const currentDate = new Date(currentWeekStart);
        const endDate = new Date(currentWeekEnd);
        while (currentDate <= endDate) {
            const dateStr = formatDate(currentDate);
            dailyTrend.push({
                date: dateStr,
                dateShort: formatShortDate(currentDate),
                count: trendDataMap[dateStr] || 0
            });
            currentDate.setDate(currentDate.getDate() + 1);
        }

        // ========================================
        // Module 4: 独立发件人统计（邮件可直接统计的数据）
        // ========================================

        // 本周独立发件人数
        const [currentSenderRows, previousSenderRows] = await Promise.all([
            Email.findAll({
                attributes: ['from'],
                where: buildIncomingInboxEmailWhere({
                    accountId: accountIdNum,
                    category: { [Op.notIn]: HIDDEN_SYSTEM_CATEGORIES },
                    receivedAt: {
                        [Op.gte]: currentWeekStart,
                        [Op.lt]: new Date(currentWeekEnd.getTime() + 1)
                    }
                }),
                raw: true
            }),
            Email.findAll({
                attributes: ['from'],
                where: buildIncomingInboxEmailWhere({
                    accountId: accountIdNum,
                    category: { [Op.notIn]: HIDDEN_SYSTEM_CATEGORIES },
                    receivedAt: {
                        [Op.gte]: previousWeekStart,
                        [Op.lt]: new Date(previousWeekEnd.getTime() + 1)
                    }
                }),
                raw: true
            })
        ]);

        const currentSendersSet = new Set(currentSenderRows.map(row => normalizeSender(row.from)).filter(Boolean));
        const previousSendersSet = new Set(previousSenderRows.map(row => normalizeSender(row.from)).filter(Boolean));
        const currentUniqueSenders = currentSendersSet.size;
        const previousUniqueSenders = previousSendersSet.size;

        // 本周新发件人（本周有但上周没有出现过的发件人）
        const currentSendersList = await Email.findAll({
            attributes: ['from'],
            where: buildIncomingInboxEmailWhere({
                accountId: accountIdNum,
                category: { [Op.notIn]: HIDDEN_SYSTEM_CATEGORIES },
                receivedAt: {
                    [Op.gte]: currentWeekStart,
                    [Op.lt]: new Date(currentWeekEnd.getTime() + 1)
                }
            }),
            raw: true
        });

        const previousSendersList = await Email.findAll({
            attributes: ['from'],
            where: buildIncomingInboxEmailWhere({
                accountId: accountIdNum,
                category: { [Op.notIn]: HIDDEN_SYSTEM_CATEGORIES },
                receivedAt: {
                    [Op.gte]: previousWeekStart,
                    [Op.lt]: new Date(previousWeekEnd.getTime() + 1)
                }
            }),
            raw: true
        });

        const currentDistinctSenders = Array.from(new Set(currentSendersList.map(s => normalizeSender(s.from)).filter(Boolean)));
        const previousDistinctSenders = new Set(previousSendersList.map(s => normalizeSender(s.from)).filter(Boolean));
        const newSenders = currentDistinctSenders.filter(sender => !previousDistinctSenders.has(sender)).length;
        // 复发用户（两周都出现过的发件人）
        const repeatSenders = currentDistinctSenders.filter(sender => previousDistinctSenders.has(sender)).length;

        // ========================================
        // Response
        // ========================================

        res.json({
            period: {
                start: formatDate(currentWeekStart),
                end: formatDate(currentWeekEnd),
                label: periodContext.current.label
            },
            comparePeriod: {
                start: formatDate(previousWeekStart),
                end: formatDate(previousWeekEnd),
                label: periodContext.compare.label
            },
            accountLabel,
            summary: {
                current: {
                    total: currentTotal,
                    handlingStatus: handlingStatusMap
                },
                previous: {
                    total: previousTotal
                },
                changeRate: calcChangeRate(currentTotal, previousTotal),
                changeValue: currentTotal - previousTotal
            },
            // 独立发件人统计
            senderStats: {
                currentUnique: currentUniqueSenders,
                previousUnique: previousUniqueSenders,
                newSenders,
                repeatSenders,
                changeRate: calcChangeRate(currentUniqueSenders, previousUniqueSenders)
            },
            categoryStats: categoryStatsResult,
            dailyTrend,
            generatedAt: new Date().toISOString()
        });

    } catch (error) {
        console.error('[Analytics] Weekly report error:', error);
        res.status(500).json({ error: '获取周报数据失败' });
    }
});

// ========================================
// Custom Prompt Management
// ========================================

/**
 * GET /api/analytics/custom-prompt
 * 获取账户的自定义提示词
 */
router.get('/custom-prompt', authMiddleware, async (req, res) => {
    try {
        const { accountId } = req.query;
        if (!accountId) {
            return res.status(400).json({ error: 'accountId is required' });
        }

        const customPrompt = getCustomPrompt(accountId);

        res.json({
            prompt: customPrompt,
            isDefault: !customPrompt
        });
    } catch (error) {
        console.error('[Analytics] Get custom prompt error:', error);
        res.status(500).json({ error: '获取自定义提示词失败' });
    }
});

/**
 * POST /api/analytics/custom-prompt
 * 保存账户的自定义提示词
 */
router.post('/custom-prompt', authMiddleware, requirePermission(PERMISSIONS.RUNTIME_CONFIG_MANAGE), async (req, res) => {
    try {
        const { accountId, prompt } = req.body;
        if (!accountId) {
            return res.status(400).json({ error: 'accountId is required' });
        }

        updateCustomPrompt(accountId, prompt);

        res.json({
            success: true,
            isDefault: !prompt || !prompt.trim()
        });
    } catch (error) {
        console.error('[Analytics] Save custom prompt error:', error);
        res.status(500).json({ error: '保存自定义提示词失败' });
    }
});

/**
 * GET /api/analytics/default-prompt
 * 获取系统默认提示词模板
 */
router.get('/default-prompt', authMiddleware, async (req, res) => {
    try {
        const accountIdNum = Number(req.query.accountId);
        const account = Number.isFinite(accountIdNum) && accountIdNum > 0
            ? await MailAccount.findByPk(accountIdNum)
            : null;
        const defaultPrompt = getDefaultAnalysisPrompt(account);
        res.json({ prompt: defaultPrompt });
    } catch (error) {
        console.error('[Analytics] Get default prompt error:', error);
        res.status(500).json({ error: '获取默认提示词失败' });
    }
});

/**
 * Helper: 获取默认分析提示词模板
 */
function getDefaultAnalysisPrompt(account = null) {
    const context = getAnalysisPromptContext(account);
    const featuresText = context.features.map(feature => `- ${feature}`).join('\n');
    const reportStructure = buildAnalysisReportStructureGuide();

    return `你是一个专业的产品问题分析师。请根据以下用户反馈邮件数据，生成详细的周度问题分析报告。

【重要说明】
这是 **${context.productAlias}** 的用户反馈分析。${context.description}
请确保分析内容严格针对当前业务线，不要混淆为其他项目。
同一统计周期内，如果同一个发件人在同一个问题类型下多次来信，必须识别为“同一用户对同一问题的重复跟进”，不要误判为多个独立用户。

【产品背景】
${context.productName} 主要功能：
${featuresText}

【周度数据概览】
- 业务: \${accountLabel}
- 统计周期: \${periodLabel}
- 本周邮件总量: \${currentTotal}封
- 上周邮件总量: \${previousTotal}封
- 环比变化: \${changeRateStr}

【问题类型统计】
\${categoryStatsSummary}

【用户邮件详细内容】
以下是各类型问题的邮件样本，包括主题和内容摘要：
\${emailContentText}

---

请严格使用以下 Markdown 顶级结构输出，不要新增、删除或重命名顶级章节：

${reportStructure}

各章节要求：

1. **数据总览**
   - 写清统计周期、本期总量、对比期总量、环比变化
   - 明确邮件量和按发件人去重后的用户量差异

2. **重点变化**
   - 提炼本期最值得关注的上升/下降问题
   - 当重复来信占比较高时，说明增长中有多少来自同一用户重复跟进

3. **问题类型拆解**（重点）
   - 对每个主要问题类型进行细分（根据邮件内容归纳子类型）
   - 统计每个子类型的大概数量，并同时区分“邮件量”和“去重用户量”
   - 识别具体的用户痛点、诉求和可能根因

4. **产品/运营风险**
   - 基于邮件内容，识别当前业务线产品或运营流程的风险
   - 说明哪些功能、支付、订阅、生成效果或客服流程需要关注

5. **建议动作**
   - 给出本周需要重点关注的问题
   - 给出产品改进建议、运营处理建议和客服话术建议

注意：地区分析仅在发现某地区问题量异常集中时才需提及，否则不必分析地区分布。
注意：当重复来信占比较高时，必须明确指出“总量增长中有多少来自同一用户重复跟进”，避免把重复跟进误写成新问题暴增。

输出格式为 Markdown，风格简洁专业，使用数字序号和要点符号。

【排版要求】
适当使用以下 HTML 标签突出重点（请勿过度使用）：
- 严重问题/负面趋势：<span class="highlight-critical">内容</span>
- 显著改善/正面趋势：<span class="highlight-positive">内容</span>
- 关键数字/核心结论：<span class="highlight-key">内容</span>`;
}

/**
 * POST /api/analytics/generate-analysis
 * Generate AI analysis report for the specified date range
 */
router.post('/generate-analysis', authMiddleware, requirePermission(PERMISSIONS.ANALYTICS_MANAGE), async (req, res) => {
    try {
        const { weekStart: weekStartParam, weekEnd: weekEndParam, accountId, threshold = 10, model: requestedModel, providerId: requestedProviderId } = req.body;

        if (!accountId) {
            return res.status(400).json({ error: 'accountId is required' });
        }

        const periodContext = buildPeriodContext({
            weekStart: weekStartParam,
            weekEnd: weekEndParam,
        });
        const currentWeekStart = periodContext.current.start;
        const currentWeekEnd = periodContext.current.end;
        const previousWeekStart = periodContext.compare.start;
        const previousWeekEnd = periodContext.compare.end;

        const accountIdNum = Number(accountId);

        // Get account info
        const account = await MailAccount.findByPk(accountIdNum);
        const accountLabel = account ? getAccountLabel(account) : 'Unknown';

        // Get totals (excluding hidden categories)
        const currentTotal = await Email.count({
            where: buildIncomingInboxEmailWhere({
                accountId: accountIdNum,
                category: { [Op.notIn]: HIDDEN_SYSTEM_CATEGORIES },
                receivedAt: { [Op.gte]: currentWeekStart, [Op.lt]: new Date(currentWeekEnd.getTime() + 1) }
            })
        });

        const previousTotal = await Email.count({
            where: buildIncomingInboxEmailWhere({
                accountId: accountIdNum,
                category: { [Op.notIn]: HIDDEN_SYSTEM_CATEGORIES },
                receivedAt: { [Op.gte]: previousWeekStart, [Op.lt]: new Date(previousWeekEnd.getTime() + 1) }
            })
        });

        const liveBaseline = await getLiveReportBaseline({
            accountId: accountIdNum,
            currentPeriod: periodContext.current,
            comparePeriod: periodContext.compare,
        });

        // Get category stats
        const categories = await EmailCategory.findAll({ raw: true });
        const categoryMap = {};
        categories.forEach(c => { categoryMap[c.name] = c; });

        const currentCategoryStats = await Email.findAll({
            attributes: ['category', [sequelize.fn('COUNT', sequelize.col('id')), 'count']],
            where: buildIncomingInboxEmailWhere({
                accountId: accountIdNum,
                receivedAt: { [Op.gte]: currentWeekStart, [Op.lt]: new Date(currentWeekEnd.getTime() + 1) }
            }),
            group: ['category'],
            raw: true
        });

        const previousCategoryStats = await Email.findAll({
            attributes: ['category', [sequelize.fn('COUNT', sequelize.col('id')), 'count']],
            where: buildIncomingInboxEmailWhere({
                accountId: accountIdNum,
                receivedAt: { [Op.gte]: previousWeekStart, [Op.lt]: new Date(previousWeekEnd.getTime() + 1) }
            }),
            group: ['category'],
            raw: true
        });

        const [currentCategorySenderRows, previousCategorySenderRows] = await Promise.all([
            Email.findAll({
                attributes: ['category', 'from'],
                where: buildIncomingInboxEmailWhere({
                    accountId: accountIdNum,
                    category: { [Op.notIn]: HIDDEN_SYSTEM_CATEGORIES },
                    receivedAt: { [Op.gte]: currentWeekStart, [Op.lt]: new Date(currentWeekEnd.getTime() + 1) }
                }),
                raw: true
            }),
            Email.findAll({
                attributes: ['category', 'from'],
                where: buildIncomingInboxEmailWhere({
                    accountId: accountIdNum,
                    category: { [Op.notIn]: HIDDEN_SYSTEM_CATEGORIES },
                    receivedAt: { [Op.gte]: previousWeekStart, [Op.lt]: new Date(previousWeekEnd.getTime() + 1) }
                }),
                raw: true
            })
        ]);

        const currentCategoryMap = {};
        currentCategoryStats.forEach(s => { currentCategoryMap[s.category || 'uncategorized'] = parseInt(s.count) || 0; });
        const previousCategoryMap = {};
        previousCategoryStats.forEach(s => { previousCategoryMap[s.category || 'uncategorized'] = parseInt(s.count) || 0; });
        const currentCategoryDedupeMap = buildCategoryDedupeMap(currentCategorySenderRows);
        const previousCategoryDedupeMap = buildCategoryDedupeMap(previousCategorySenderRows);

        // Build category summary for AI prompt
        const categoryList = Object.keys({ ...currentCategoryMap, ...previousCategoryMap })
            .filter(cat => !HIDDEN_SYSTEM_CATEGORIES.includes(cat))
            .map(cat => {
                const curr = currentCategoryMap[cat] || 0;
                const prev = previousCategoryMap[cat] || 0;
                const meta = categoryMap[cat];
                const displayName = meta?.displayName || cat;
                const change = prev > 0 ? ((curr - prev) / prev * 100).toFixed(1) : (curr > 0 ? '+100' : '0');
                const arrow = curr > prev ? '↑' : (curr < prev ? '↓' : '→');
                return {
                    category: cat,
                    displayName,
                    current: curr,
                    previous: prev,
                    change,
                    arrow,
                    dedupeStats: mergeCategoryDedupeStats(
                        currentCategoryDedupeMap[cat],
                        previousCategoryDedupeMap[cat],
                    ),
                };
            })
            .sort((a, b) => b.current - a.current);

        // Helper: Extract region from email domain
        function extractRegionFromEmail(email) {
            const domain = (email || '').split('@')[1]?.toLowerCase() || '';
            if (domain.endsWith('.jp')) return '日本';
            if (domain.endsWith('.kr')) return '韩国';
            if (domain.endsWith('.de')) return '德国';
            if (domain.endsWith('.fr')) return '法国';
            if (domain.endsWith('.es')) return '西班牙';
            if (domain.endsWith('.it')) return '意大利';
            if (domain.endsWith('.br')) return '巴西';
            if (domain.endsWith('.ru')) return '俄罗斯';
            if (domain.endsWith('.cn') || domain.endsWith('.com.cn')) return '中国';
            if (domain.endsWith('.tw')) return '台湾';
            if (domain.endsWith('.hk')) return '香港';
            if (domain.endsWith('.sg')) return '新加坡';
            if (domain.endsWith('.in')) return '印度';
            if (domain.endsWith('.au')) return '澳大利亚';
            if (domain.endsWith('.uk') || domain.endsWith('.co.uk')) return '英国';
            if (domain.endsWith('.ca')) return '加拿大';
            if (domain.endsWith('.mx')) return '墨西哥';
            if (domain.endsWith('.nl')) return '荷兰';
            if (domain.endsWith('.se')) return '瑞典';
            if (domain.endsWith('.pl')) return '波兰';
            if (domain.endsWith('.th')) return '泰国';
            if (domain.endsWith('.vn')) return '越南';
            if (domain.endsWith('.id')) return '印尼';
            if (domain.endsWith('.ph')) return '菲律宾';
            if (domain.endsWith('.my')) return '马来西亚';
            return null; // 通用域名不计入地区统计
        }

        // Helper: Clean HTML from body text
        function cleanBodyText(body) {
            if (!body) return '';
            return body
                .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
                .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
                .replace(/<[^>]+>/g, ' ')
                .replace(/&nbsp;/g, ' ')
                .replace(/&amp;/g, '&')
                .replace(/&lt;/g, '<')
                .replace(/&gt;/g, '>')
                .replace(/\s+/g, ' ')
                .trim();
        }

        // Get email samples for ALL categories with content (lowered threshold to 3)
        const ANALYSIS_THRESHOLD = 3;
        const categoriesNeedingAnalysis = categoryList.filter(c => c.current >= ANALYSIS_THRESHOLD);
        const emailSamplesMap = {};
        const regionStats = {};

        for (const cat of categoriesNeedingAnalysis) {
            // Get all emails for this category (up to 100) with body content
            const samples = await Email.findAll({
                where: buildIncomingInboxEmailWhere({
                    accountId: accountIdNum,
                    category: cat.category,
                    receivedAt: { [Op.gte]: currentWeekStart, [Op.lt]: new Date(currentWeekEnd.getTime() + 1) }
                }),
                attributes: ['id', 'subject', 'from', 'body', 'htmlBody'],
                limit: 100,
                order: [['receivedAt', 'DESC']],
                raw: true
            });

            emailSamplesMap[cat.category] = samples.map(e => {
                // Track region statistics
                const region = extractRegionFromEmail(e.from);
                if (region) {
                    regionStats[region] = (regionStats[region] || 0) + 1;
                }

                return {
                    subject: e.subject?.substring(0, 150) || '(无主题)',
                    from: normalizeSender(e.from),
                    region: region,
                    // Include body excerpt for first 20 emails per category
                    bodyExcerpt: cleanBodyText(e.body || e.htmlBody).substring(0, 400)
                };
            });
        }

        // Build region summary
        const regionSummary = Object.entries(regionStats)
            .sort((a, b) => b[1] - a[1])
            .map(([region, count]) => `${region}: ${count}封`)
            .join('、') || '无明显地区集中';

        // Build AI prompt with comprehensive data
        const changeRateStr = calcChangeRate(currentTotal, previousTotal);
        const periodLabel = periodContext.current.label;
        const reportSnapshot = buildReportSnapshot({
            currentTotal,
            previousTotal,
            changeRate: changeRateStr,
            periodLabel,
            accountLabel,
            categoryStats: categoryList.map(c => ({
                category: c.category,
                displayName: c.displayName,
                current: c.current,
                previous: c.previous,
                changeRate: `${c.arrow}${c.change}%`,
                dedupeStats: c.dedupeStats,
            })),
        });
        const snapshotMeta = buildSnapshotMeta({
            generatedAt: new Date(),
            currentPeriod: {
                start: formatDate(currentWeekStart),
                end: formatDate(currentWeekEnd),
            },
            comparePeriod: {
                start: formatDate(previousWeekStart),
                end: formatDate(previousWeekEnd),
            },
            filters: {
                direction: 'incoming',
                folders: ['INBOX', '收件箱'],
                excludedCategories: HIDDEN_SYSTEM_CATEGORIES,
            },
            currentTotal,
            previousTotal,
            currentMaxUpdatedAt: liveBaseline.currentMaxUpdatedAt,
            previousMaxUpdatedAt: liveBaseline.previousMaxUpdatedAt,
            changeRate: changeRateStr,
        });

        let categoryStatsSummary = categoryList.map(c =>
            `- ${c.displayName}: ${c.current}封 (${c.arrow}${c.change}%)；按发件人去重 ${c.dedupeStats.currentUniqueSenders} 人（上周 ${c.dedupeStats.previousUniqueSenders} 人）；重复来信 ${c.dedupeStats.currentRepeatSenderCount} 人，额外重复邮件 ${c.dedupeStats.currentExtraRepeatEmails} 封`
        ).join('\n');

        // Build detailed email content samples
        let emailContentText = '';
        for (const cat of categoriesNeedingAnalysis) {
            const samples = emailSamplesMap[cat.category] || [];
            emailContentText += `\n\n【${cat.displayName}】(${cat.current}封)\n`;
            emailContentText += `去重统计：${cat.dedupeStats.currentUniqueSenders} 个用户，重复来信 ${cat.dedupeStats.currentRepeatSenderCount} 人，额外重复邮件 ${cat.dedupeStats.currentExtraRepeatEmails} 封。\n`;
            if (cat.dedupeStats.currentTopRepeatSenders.length > 0) {
                emailContentText += `重复来信用户样例：${cat.dedupeStats.currentTopRepeatSenders.map(item => `${item.sender}(${item.count}封)`).join('、')}\n`;
            }

            // For each sample, include subject and body excerpt
            samples.slice(0, 30).forEach((e, i) => {
                const regionTag = e.region ? `[${e.region}]` : '';
                emailContentText += `\n${i + 1}. ${regionTag} ${e.subject}`;
                if (e.bodyExcerpt && e.bodyExcerpt.length > 20) {
                    emailContentText += `\n   内容摘要: ${e.bodyExcerpt.substring(0, 300)}${e.bodyExcerpt.length > 300 ? '...' : ''}`;
                }
            });
        }

        // Load custom prompt if exists, otherwise use default
        const aiConfig = loadAiConfigForAnalytics();

        // 获取自定义或默认提示词模板
        let promptTemplate = selectAnalysisPromptTemplate(aiConfig, accountId, account);

        // 替换模板变量
        const aiPrompt = promptTemplate
            .replace(/\$\{accountLabel\}/g, accountLabel)
            .replace(/\$\{periodLabel\}/g, periodLabel)
            .replace(/\$\{currentTotal\}/g, String(currentTotal))
            .replace(/\$\{previousTotal\}/g, String(previousTotal))
            .replace(/\$\{changeRateStr\}/g, changeRateStr)
            .replace(/\$\{categoryStatsSummary\}/g, categoryStatsSummary)
            .replace(/\$\{emailContentText\}/g, emailContentText || '(无邮件样本)');


        let candidates;
        try {
            candidates = workloadScheduler.resolveAnalyticsCandidates(aiConfig, {
                requestedProviderId,
                requestedModel,
            });
        } catch (selectionError) {
            const statusCode = Number(selectionError.statusCode) || 400;
            return res.status(statusCode).json({
                error: selectionError.message || '分析模型选择无效',
                code: selectionError.code || 'AI_PROVIDER_NOT_ALLOWED',
            });
        }

        if (!candidates.length) {
            // Return a placeholder analysis if no AI is configured
            return res.json({
                analysis: generatePlaceholderAnalysis(accountLabel, periodLabel, currentTotal, previousTotal, changeRateStr, categoryList),
                aiGenerated: false,
                reportSnapshot,
                snapshotMeta,
            });
        }

        // Helper: Resolve Base URL (handling Docker environments)
        // Matches logic in ai.js
        function resolveBaseUrl(baseUrl) {
            if (!baseUrl) return baseUrl;
            // In development, host.docker.internal is not resolvable from the host machine
            // Convert it to localhost so the AI proxy works in both environments
            if (process.env.NODE_ENV !== 'production') {
                return baseUrl.replace(/host\.docker\.internal/g, 'localhost');
            }
            return baseUrl;
        }

        // 使用流式（streaming）调用 AI API，避免代理层 Nginx 网关超时（504）
        // 流式请求下有持续数据流回，不会触发 proxy_read_timeout
        try {
            const payload = await generateAnalysisAiResponse({
                candidates,
                aiPrompt,
                accountLabel,
                periodLabel,
                currentTotal,
                previousTotal,
                changeRateStr,
                categoryList,
                reportSnapshot,
                snapshotMeta,
            });
            return res.json(payload);
        } catch (err) {
            if (workloadScheduler.isBusyError(err)) {
                return sendBusyJson(res, err);
            }
            throw err;
        }

    } catch (error) {
        if (workloadScheduler.isBusyError(error)) {
            return sendBusyJson(res, error);
        }
        console.error('[Analytics] Generate analysis error:', error);
        res.status(500).json({ error: '生成分析报告失败' });
    }
});

/**
 * Generate placeholder analysis when AI is not available
 */
function generatePlaceholderAnalysis(accountLabel, periodLabel, currentTotal, previousTotal, changeRateStr, categoryList) {
    const trend = currentTotal > previousTotal ? '上升' : (currentTotal < previousTotal ? '下降' : '持平');
    const increased = categoryList.filter(c => c.current > c.previous).slice(0, 5);
    const decreased = categoryList.filter(c => c.current < c.previous).slice(0, 5);

    let report = `${buildAnalysisReportTitle(accountLabel)}\n\n`;
    report += `## ${ANALYSIS_REPORT_SECTION_TITLES[0]}\n\n`;
    report += `- 统计周期：${periodLabel}\n`;
    report += `- 本期邮件总量：${currentTotal} 封\n`;
    report += `- 对比期邮件总量：${previousTotal} 封\n`;
    report += `- 环比变化：${changeRateStr}，整体${trend}\n\n`;

    report += `## ${ANALYSIS_REPORT_SECTION_TITLES[1]}\n\n`;
    if (increased.length === 0 && decreased.length === 0) {
        report += `- 暂无明显上升或下降的问题类型。\n\n`;
    }

    if (increased.length > 0) {
        report += `**上升的问题类型:**\n`;
        increased.forEach(c => {
            report += `- ${c.displayName}: ${c.current}封 (${c.arrow}${c.change}%)\n`;
        });
        report += `\n`;
    }

    if (decreased.length > 0) {
        report += `**下降的问题类型:**\n`;
        decreased.forEach(c => {
            report += `- ${c.displayName}: ${c.current}封 (${c.arrow}${c.change}%)\n`;
        });
        report += `\n`;
    }

    report += `## ${ANALYSIS_REPORT_SECTION_TITLES[2]}\n\n`;
    if (categoryList.length > 0) {
        categoryList.slice(0, 8).forEach(c => {
            report += `- ${c.displayName}: ${c.current} 封（${c.arrow}${c.change}%）\n`;
        });
    } else {
        report += `- 暂无可分析的问题类型数据。\n`;
    }
    report += `\n`;

    report += `## ${ANALYSIS_REPORT_SECTION_TITLES[3]}\n\n`;
    report += `- 当前为基础统计版本，未调用 AI 深度分析，暂不输出产品/运营风险判断。\n\n`;

    report += `## ${ANALYSIS_REPORT_SECTION_TITLES[4]}\n\n`;
    report += `- 建议配置可用 AI 分析服务后重新生成，以获得问题根因、风险判断和客服话术建议。\n`;

    return report;
}

/**
 * GET /api/analytics/export
 * Export report as Excel or PDF
 */
router.get('/export', authMiddleware, async (req, res) => {
    try {
        const { weekStart: weekStartParam, weekEnd: weekEndParam, accountId, format = 'excel' } = req.query;

        if (!accountId) {
            return res.status(400).json({ error: 'accountId is required' });
        }

        // Calculate date ranges - 强制使用 UTC+8（北京时间）
        const currentPeriodStart = weekStartParam ? new Date(weekStartParam + 'T00:00:00+08:00') : getWeekStart();
        const currentPeriodEnd = weekEndParam
            ? (() => { const d = new Date(weekEndParam + 'T23:59:59+08:00'); return d; })()
            : getWeekEnd(currentPeriodStart);

        // 用字符串级别运算计算比较期间
        const currentStartStr3 = weekStartParam || formatDate(getWeekStart());
        const currentEndStr3 = weekEndParam || formatDate(getWeekEnd(getWeekStart()));

        const periodDurationDays3 = Math.round(
            (new Date(currentEndStr3 + 'T12:00:00Z') - new Date(currentStartStr3 + 'T12:00:00Z')) / (1000 * 60 * 60 * 24)
        ) + 1;

        const prevEndStr3 = shiftDateStr(currentStartStr3, -1);
        const prevStartStr3 = shiftDateStr(prevEndStr3, -(periodDurationDays3 - 1));

        const currentWeekStart = currentPeriodStart;
        const currentWeekEnd = currentPeriodEnd;
        const previousWeekStart = new Date(prevStartStr3 + 'T00:00:00+08:00');
        const previousWeekEnd = new Date(prevEndStr3 + 'T23:59:59+08:00');

        const accountIdNum = Number(accountId);

        // Get account info
        const account = await MailAccount.findByPk(accountIdNum);
        const accountLabel = account ? getAccountLabel(account) : 'Unknown';

        // Hidden system categories
        const hiddenSystemCategories = ['duplicate', 'uncategorized', 'spam'];

        // Fetch all the data (similar to weekly-report endpoint)
        const currentTotal = await Email.count({
            where: buildIncomingInboxEmailWhere({
                accountId: accountIdNum,
                category: { [Op.notIn]: hiddenSystemCategories },
                receivedAt: { [Op.gte]: currentWeekStart, [Op.lt]: new Date(currentWeekEnd.getTime() + 1) }
            })
        });

        const previousTotal = await Email.count({
            where: buildIncomingInboxEmailWhere({
                accountId: accountIdNum,
                category: { [Op.notIn]: hiddenSystemCategories },
                receivedAt: { [Op.gte]: previousWeekStart, [Op.lt]: new Date(previousWeekEnd.getTime() + 1) }
            })
        });

        // Current week handling status
        const currentStatusStats = await Email.findAll({
            attributes: ['handlingStatus', [sequelize.fn('COUNT', sequelize.col('id')), 'count']],
            where: buildIncomingInboxEmailWhere({
                accountId: accountIdNum,
                receivedAt: { [Op.gte]: currentWeekStart, [Op.lt]: new Date(currentWeekEnd.getTime() + 1) }
            }),
            group: ['handlingStatus'],
            raw: true
        });

        const handlingStatusMap = { replied_closed: 0, replied_followup: 0, pending_verification: 0, on_hold: 0, unset: 0 };
        currentStatusStats.forEach(s => {
            if (s.handlingStatus && handlingStatusMap.hasOwnProperty(s.handlingStatus)) {
                handlingStatusMap[s.handlingStatus] = parseInt(s.count) || 0;
            } else {
                handlingStatusMap.unset += parseInt(s.count) || 0;
            }
        });

        // Category stats
        const categories = await EmailCategory.findAll({ raw: true });
        const categoryMap = {};
        categories.forEach(c => { categoryMap[c.name] = c; });

        const currentCategoryStats = await Email.findAll({
            attributes: ['category', [sequelize.fn('COUNT', sequelize.col('id')), 'count']],
            where: buildIncomingInboxEmailWhere({
                accountId: accountIdNum,
                receivedAt: { [Op.gte]: currentWeekStart, [Op.lt]: new Date(currentWeekEnd.getTime() + 1) }
            }),
            group: ['category'],
            raw: true
        });

        const previousCategoryStats = await Email.findAll({
            attributes: ['category', [sequelize.fn('COUNT', sequelize.col('id')), 'count']],
            where: buildIncomingInboxEmailWhere({
                accountId: accountIdNum,
                receivedAt: { [Op.gte]: previousWeekStart, [Op.lt]: new Date(previousWeekEnd.getTime() + 1) }
            }),
            group: ['category'],
            raw: true
        });

        const currentCategoryMap = {};
        currentCategoryStats.forEach(s => { currentCategoryMap[s.category || 'uncategorized'] = parseInt(s.count) || 0; });
        const previousCategoryMap = {};
        previousCategoryStats.forEach(s => { previousCategoryMap[s.category || 'uncategorized'] = parseInt(s.count) || 0; });

        const hiddenCategories = ['duplicate', 'uncategorized', 'spam'];
        const categoryStatsResult = Object.keys({ ...currentCategoryMap, ...previousCategoryMap })
            .filter(cat => !hiddenCategories.includes(cat))
            .map(cat => {
                const current = currentCategoryMap[cat] || 0;
                const previous = previousCategoryMap[cat] || 0;
                const meta = categoryMap[cat];
                return {
                    category: cat,
                    displayName: meta?.displayName || cat,
                    current,
                    previous,
                    changeRate: calcChangeRate(current, previous)
                };
            })
            .sort((a, b) => b.current - a.current);

        // Daily trend
        const dailyTrendStats = await Email.findAll({
            attributes: [
                [sequelize.fn('DATE', sequelize.col('receivedAt')), 'date'],
                [sequelize.fn('COUNT', sequelize.col('id')), 'count']
            ],
            where: buildIncomingInboxEmailWhere({
                accountId: accountIdNum,
                receivedAt: { [Op.gte]: currentWeekStart, [Op.lt]: new Date(currentWeekEnd.getTime() + 1) }
            }),
            group: [sequelize.fn('DATE', sequelize.col('receivedAt'))],
            order: [[sequelize.fn('DATE', sequelize.col('receivedAt')), 'ASC']],
            raw: true
        });

        const periodLabel = `${formatShortDate(currentWeekStart)}-${formatShortDate(currentWeekEnd)}`;

        if (format === 'excel') {
            // Generate Excel
            const ExcelJS = require('exceljs');
            const workbook = new ExcelJS.Workbook();
            workbook.creator = 'MailFlow';
            workbook.created = new Date();

            // Sheet 1: Summary
            const summarySheet = workbook.addWorksheet('周报概览');
            summarySheet.columns = [
                { header: '指标', key: 'metric', width: 20 },
                { header: '数值', key: 'value', width: 15 }
            ];
            summarySheet.addRow({ metric: '业务', value: accountLabel });
            summarySheet.addRow({ metric: '统计周期', value: periodLabel });
            summarySheet.addRow({ metric: '本周邮件总量', value: currentTotal });
            summarySheet.addRow({ metric: '上周邮件总量', value: previousTotal });
            summarySheet.addRow({ metric: '变化率', value: calcChangeRate(currentTotal, previousTotal) });
            summarySheet.addRow({ metric: '' });
            summarySheet.addRow({ metric: '处理状态分布', value: '' });
            summarySheet.addRow({ metric: '回复-完结', value: handlingStatusMap.replied_closed });
            summarySheet.addRow({ metric: '回复-跟进', value: handlingStatusMap.replied_followup });
            summarySheet.addRow({ metric: '等待核实', value: handlingStatusMap.pending_verification });
            summarySheet.addRow({ metric: '挂起', value: handlingStatusMap.on_hold });

            // Style header row
            summarySheet.getRow(1).font = { bold: true };
            summarySheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4472C4' } };
            summarySheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };

            // Sheet 2: Category Stats
            const categorySheet = workbook.addWorksheet('问题类型统计');
            categorySheet.columns = [
                { header: '业务', key: 'account', width: 10 },
                { header: '问题类型', key: 'category', width: 30 },
                { header: '本周数量', key: 'current', width: 12 },
                { header: '上周数量', key: 'previous', width: 12 },
                { header: '变化率', key: 'changeRate', width: 12 }
            ];
            categoryStatsResult.forEach(cat => {
                categorySheet.addRow({
                    account: accountLabel,
                    category: cat.displayName,
                    current: cat.current,
                    previous: cat.previous,
                    changeRate: cat.changeRate
                });
            });
            categorySheet.getRow(1).font = { bold: true };
            categorySheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4472C4' } };
            categorySheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };

            // Sheet 3: Daily Trend
            const trendSheet = workbook.addWorksheet('每日趋势');
            trendSheet.columns = [
                { header: '日期', key: 'date', width: 15 },
                { header: '邮件数量', key: 'count', width: 12 }
            ];
            dailyTrendStats.forEach(d => {
                trendSheet.addRow({ date: d.date, count: parseInt(d.count) || 0 });
            });
            trendSheet.getRow(1).font = { bold: true };
            trendSheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4472C4' } };
            trendSheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };

            // Send file
            res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
            res.setHeader('Content-Disposition', `attachment; filename=weekly_report_${periodLabel}_${accountLabel}.xlsx`);

            await workbook.xlsx.write(res);
            res.end();

        } else {
            // For PDF, return a simple text/HTML that can be printed
            // Full PDF generation would require puppeteer or similar (not implemented)
            res.status(501).json({ error: 'PDF export not yet implemented. Please use Excel export.' });
        }

    } catch (error) {
        console.error('[Analytics] Export error:', error);
        res.status(500).json({ error: '导出报表失败' });
    }
});

/**
 * POST /api/analytics/save-report
 * 保存分析报告并生成分享链接
 */
router.post('/save-report', authMiddleware, requirePermission(PERMISSIONS.ANALYTICS_MANAGE), async (req, res) => {
    try {
        const { accountId, dateRangeStart, dateRangeEnd, reportData, snapshotMeta, analysis, model } = req.body;
        const userId = req.user?.id;

        if (!accountId || !dateRangeStart || !dateRangeEnd) {
            return res.status(400).json({ error: 'accountId, dateRangeStart, dateRangeEnd are required' });
        }

        // 生成短分享token (8字符 Base62编码)
        const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
        let shareToken = '';
        const randomBytes = crypto.randomBytes(8);
        for (let i = 0; i < 8; i++) {
            shareToken += chars[randomBytes[i] % chars.length];
        }

        // 查找是否已存在相同日期范围的报告
        let report = await AnalyticsReport.findOne({
            where: {
                accountId,
                dateRangeStart,
                dateRangeEnd,
            }
        });

        if (report) {
            // 更新现有报告
            await report.update({
                reportData,
                snapshotMeta,
                analysis,
                model,
                shareToken: report.shareToken || shareToken, // 保留原有token或生成新的
            });
        } else {
            // 创建新报告
            report = await AnalyticsReport.create({
                accountId,
                dateRangeStart,
                dateRangeEnd,
                reportData,
                snapshotMeta,
                analysis,
                model,
                shareToken,
                createdBy: userId,
            });
        }

        res.json({
            id: report.id,
            shareToken: report.shareToken,
            shareUrl: `/share/${report.shareToken}`,
        });

    } catch (error) {
        console.error('[Analytics] Save report error:', error);
        res.status(500).json({ error: '保存报告失败' });
    }
});

/**
 * GET /api/analytics/saved-report
 * 获取已保存的分析报告（用于页面加载时自动恢复）
 */
router.get('/saved-report', authMiddleware, async (req, res) => {
    try {
        const { accountId, dateRangeStart, dateRangeEnd } = req.query;

        if (!accountId || !dateRangeStart || !dateRangeEnd) {
            return res.status(400).json({ error: 'accountId, dateRangeStart, dateRangeEnd are required' });
        }

        const report = await AnalyticsReport.findOne({
            where: {
                accountId: Number(accountId),
                dateRangeStart,
                dateRangeEnd,
            },
            include: [{
                model: MailAccount,
                as: 'account',
                attributes: ['email', 'externalCode'],
            }],
        });

        if (!report) {
            return res.json({ found: false });
        }

        // 获取账户标签
        const accountLabel = report.account ? getAccountLabel(report.account) : 'Unknown';
        const staleness = await getReportStaleness(report);

        res.json({
            found: true,
            id: report.id,
            analysis: report.editedAnalysis || report.analysis,
            model: report.model,
            shareToken: report.shareToken,
            accountLabel,
            reportData: report.reportData, // 统计数据快照
            snapshotMeta: getSnapshotMetaForReport(report),
            staleness,
            createdAt: report.createdAt,
            updatedAt: report.updatedAt,
        });

    } catch (error) {
        console.error('[Analytics] Get saved report error:', error);
        res.status(500).json({ error: '获取保存报告失败' });
    }
});

/**
 * GET /api/analytics/share/:token
 * 获取分享的报告数据（需要登录）
 */
router.get('/share/:token', authMiddleware, async (req, res) => {
    try {
        const { token } = req.params;

        if (!token) {
            return res.status(400).json({ error: 'Invalid share token' });
        }

        const report = await AnalyticsReport.findOne({
            where: { shareToken: token },
            include: [{
                model: MailAccount,
                as: 'account',
                attributes: ['id', 'email', 'externalCode']
            }]
        });

        if (!report) {
            return res.status(404).json({ error: '报告不存在或链接已失效' });
        }

        // 处理 reportData，为历史报告补充 retentionStats
        let reportData = report.reportData;
        if (reportData && reportData.categoryStats && report.account) {
            const refundCategory = reportData.categoryStats.find(
                cat => cat.category === 'account_refund'
            );

            // 如果存在退款分类但没有 retentionStats，实时计算
            if (refundCategory && !refundCategory.retentionStats) {
                try {
                    const { Email } = require('../models');
                    const { Op } = require('sequelize');

                    // 查询该时间范围内的退款邮件
                    // 日期边界处理：与 weekly-report 完全一致的解析方式
                    const startDate = new Date(report.dateRangeStart + 'T00:00:00');
                    const endDate = new Date(report.dateRangeEnd + 'T23:59:59.999');

                    // 使用 buildIncomingInboxEmailWhere 保持与主站一致的过滤逻辑
                    const refundEmails = await Email.findAll({
                        where: buildIncomingInboxEmailWhere({
                            accountId: report.account.id,
                            receivedAt: {
                                [Op.gte]: startDate,
                                [Op.lte]: endDate
                            },
                            category: 'account_refund'
                        }),
                        attributes: ['from', 'subject', 'body', 'receivedAt'],
                        order: [['receivedAt', 'ASC']]
                    });

                    if (refundEmails.length > 0) {
                        refundCategory.retentionStats = calculateRetentionStats(refundEmails);
                    }
                } catch (calcError) {
                    console.error('[Analytics] Failed to calculate retentionStats for share:', calcError.message);
                    // 静默失败，不影响报告显示
                }
            }
        }

        const staleness = await getReportStaleness(report);

        // 返回报告数据
        res.json({
            id: report.id,
            accountLabel: report.account ? getAccountLabel(report.account) : 'Unknown',
            dateRangeStart: report.dateRangeStart,
            dateRangeEnd: report.dateRangeEnd,
            reportData: reportData,
            snapshotMeta: getSnapshotMetaForReport(report),
            staleness,
            analysis: report.editedAnalysis || report.analysis, // 优先显示编辑后的内容
            model: report.model,
            createdAt: report.createdAt,
            updatedAt: report.updatedAt,
        });

    } catch (error) {
        console.error('[Analytics] Get shared report error:', error);
        res.status(500).json({ error: '获取报告失败' });
    }
});

/**
 * PUT /api/analytics/report/:id
 * 更新报告内容（手动编辑）
 */
router.put('/report/:id', authMiddleware, requirePermission(PERMISSIONS.ANALYTICS_MANAGE), async (req, res) => {
    try {
        const { id } = req.params;
        const { editedAnalysis } = req.body;

        const report = await AnalyticsReport.findByPk(id);

        if (!report) {
            return res.status(404).json({ error: '报告不存在' });
        }

        await report.update({ editedAnalysis });

        res.json({
            id: report.id,
            editedAnalysis: report.editedAnalysis,
            updatedAt: report.updatedAt,
        });

    } catch (error) {
        console.error('[Analytics] Update report error:', error);
        res.status(500).json({ error: '更新报告失败' });
    }
});

/**
 * GET /api/analytics/reports
 * 获取历史报告列表
 */
router.get('/reports', authMiddleware, async (req, res) => {
    try {
        const { accountId } = req.query;

        if (!accountId) {
            return res.status(400).json({ error: 'accountId is required' });
        }

        const reports = await AnalyticsReport.findAll({
            where: { accountId: Number(accountId) },
            include: [{
                model: MailAccount,
                as: 'account',
                attributes: ['email', 'externalCode']
            }],
            order: [['createdAt', 'DESC']],
            limit: 50
        });

        const result = [];
        for (const report of reports) {
            result.push({
                id: report.id,
                accountLabel: report.account ? getAccountLabel(report.account) : 'Unknown',
                dateRangeStart: report.dateRangeStart,
                dateRangeEnd: report.dateRangeEnd,
                shareToken: report.shareToken,
                model: report.model,
                analysis: report.editedAnalysis || report.analysis,
                snapshotMeta: getSnapshotMetaForReport(report),
                staleness: await getReportStaleness(report),
                createdAt: report.createdAt,
                updatedAt: report.updatedAt,
            });
        }

        res.json(result);

    } catch (error) {
        console.error('[Analytics] Get reports list error:', error);
        res.status(500).json({ error: '获取报告列表失败' });
    }
});

/**
 * DELETE /api/analytics/report/:id
 * 删除报告
 */
router.delete('/report/:id', authMiddleware, requirePermission(PERMISSIONS.ANALYTICS_MANAGE), async (req, res) => {
    try {
        const { id } = req.params;

        const report = await AnalyticsReport.findByPk(id);

        if (!report) {
            return res.status(404).json({ error: '报告不存在' });
        }

        await report.destroy();

        res.json({ success: true, message: '报告已删除' });

    } catch (error) {
        console.error('[Analytics] Delete report error:', error);
        res.status(500).json({ error: '删除报告失败' });
    }
});

module.exports = router;
module.exports._internal = {
    normalizeSender,
    buildCategoryDedupeMap,
    mergeCategoryDedupeStats,
    ANALYSIS_REPORT_SECTION_TITLES,
    buildAnalysisReportTitle,
    getAccountLabel,
    getAnalysisPromptContext,
    getDefaultAnalysisPrompt,
    generateAnalysisAiResponse,
    generatePlaceholderAnalysis,
    selectAnalysisPromptTemplate,
};
