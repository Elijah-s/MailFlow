const express = require('express');
const router = express.Router();
const { Email, EmailCategory, sequelize } = require('../../models');
const { Op } = require('sequelize');
const { authMiddleware } = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/permissions');
const {
    sendLifecycleError,
} = require('../../services/mailAccountLifecycleService');
const {
    assertAnalyticsAccountAccess,
    sendAnalyticsScopeError,
} = require('../../services/analyticsScopeService');
const { buildIncomingInboxEmailWhere } = require('../../utils/inScope');
const {
    HIDDEN_SYSTEM_CATEGORIES,
    buildCategoryDedupeMap,
    buildOverallDedupeStats,
    buildPeriodContext,
    calcChangeRate,
    calculateRetentionStats,
    formatDate,
    formatShortDate,
    getAccountLabel,
    loadOperationalAnalyticsAccount,
    mergeCategoryDedupeStats,
    normalizeSender,
} = require('./shared');

/**
 * GET /api/analytics/weekly-report
 * Get weekly report data for the specified date range and account
 */
router.get('/weekly-report', authMiddleware, requirePermission('analytics:view'), async (req, res) => {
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

        const account = await loadOperationalAnalyticsAccount(accountId);
        await assertAnalyticsAccountAccess(req.user, account.id, { account });
        const accountIdNum = Number(account.id);
        const accountLabel = account ? getAccountLabel(account.email) : 'Unknown';

        // ========================================
        // Module 1: Weekly Summary Statistics
        // ========================================

        // Current period total (all incoming INBOX emails, unified with 数据总览)
        const currentTotal = await Email.count({
            where: buildIncomingInboxEmailWhere({
                accountId: accountIdNum,
                receivedAt: {
                    [Op.gte]: currentWeekStart,
                    [Op.lt]: periodContext.current.endExclusive
                }
            })
        });

        // Previous period total (all incoming INBOX emails, unified with 数据总览)
        const previousTotal = await Email.count({
            where: buildIncomingInboxEmailWhere({
                accountId: accountIdNum,
                receivedAt: {
                    [Op.gte]: previousWeekStart,
                    [Op.lt]: periodContext.compare.endExclusive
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
                    [Op.lt]: periodContext.current.endExclusive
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
            if (s.handlingStatus && Object.prototype.hasOwnProperty.call(handlingStatusMap, s.handlingStatus)) {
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
                    [Op.lt]: periodContext.current.endExclusive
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
                    [Op.lt]: periodContext.compare.endExclusive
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
                        [Op.lt]: periodContext.current.endExclusive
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
                        [Op.lt]: periodContext.compare.endExclusive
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
                        [Op.lt]: periodContext.current.endExclusive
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

        // 使用北京时间（Asia/Shanghai）进行日期分组（receivedAt 为 timestamptz，单次 AT TIME ZONE 即可）
        const dailyTrendStats = await Email.findAll({
            attributes: [
                [sequelize.literal(`DATE("receivedAt" AT TIME ZONE 'Asia/Shanghai')`), 'date'],
                [sequelize.fn('COUNT', sequelize.col('id')), 'count']
            ],
            where: buildIncomingInboxEmailWhere({
                accountId: accountIdNum,
                receivedAt: {
                    [Op.gte]: currentWeekStart,
                    [Op.lt]: periodContext.current.endExclusive
                }
            }),
            group: [sequelize.literal(`DATE("receivedAt" AT TIME ZONE 'Asia/Shanghai')`)],
            order: [[sequelize.literal(`DATE("receivedAt" AT TIME ZONE 'Asia/Shanghai')`), 'ASC']],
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
            currentDate.setUTCDate(currentDate.getUTCDate() + 1);
        }

        // ========================================
        // Module 4: 独立发件人统计（与收件箱全量总数口径一致）
        // ========================================

        const [currentSenderRows, previousSenderRows] = await Promise.all([
            Email.findAll({
                attributes: ['from'],
                where: buildIncomingInboxEmailWhere({
                    accountId: accountIdNum,
                    receivedAt: {
                        [Op.gte]: currentWeekStart,
                        [Op.lt]: periodContext.current.endExclusive
                    }
                }),
                raw: true
            }),
            Email.findAll({
                attributes: ['from'],
                where: buildIncomingInboxEmailWhere({
                    accountId: accountIdNum,
                    receivedAt: {
                        [Op.gte]: previousWeekStart,
                        [Op.lt]: periodContext.compare.endExclusive
                    }
                }),
                raw: true
            })
        ]);

        const currentSendersSet = new Set(currentSenderRows.map(row => normalizeSender(row.from)).filter(Boolean));
        const previousSendersSet = new Set(previousSenderRows.map(row => normalizeSender(row.from)).filter(Boolean));
        const currentUniqueSenders = currentSendersSet.size;
        const previousUniqueSenders = previousSendersSet.size;

        const currentDistinctSenders = Array.from(currentSendersSet);
        const newSenders = currentDistinctSenders.filter(sender => !previousSendersSet.has(sender)).length;
        // 复发用户（两周都出现过的发件人）
        const repeatSenders = currentDistinctSenders.filter(sender => previousSendersSet.has(sender)).length;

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
            overallDedupe: {
                current: buildOverallDedupeStats(currentSenderRows),
                previous: buildOverallDedupeStats(previousSenderRows),
            },
            categoryStats: categoryStatsResult,
            dailyTrend,
            generatedAt: new Date().toISOString()
        });

    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        if (sendAnalyticsScopeError(res, error)) return;
        console.error('[Analytics] Weekly report error:', error);
        res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : '获取周报数据失败' });
    }
});

module.exports = router;
