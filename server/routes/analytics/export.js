const express = require('express');
const router = express.Router();
const { Email, EmailCategory, sequelize } = require('../../models');
const { Op } = require('sequelize');
const { authMiddleware } = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/permissions');
const { reportLimiter } = require('../../middleware/rateLimit');
const { sanitizeSpreadsheetCell } = require('../../utils/spreadsheetSafe');
const {
    sendLifecycleError,
} = require('../../services/mailAccountLifecycleService');
const {
    assertAnalyticsAccountAccess,
    sendAnalyticsScopeError,
} = require('../../services/analyticsScopeService');
const { buildIncomingInboxEmailWhere } = require('../../utils/inScope');
const {
    buildPeriodContext,
    calcChangeRate,
    formatShortDate,
    getAccountLabel,
    loadOperationalAnalyticsAccount,
} = require('./shared');

/**
 * GET /api/analytics/export
 * Export report as Excel or PDF
 */
router.get('/export', authMiddleware, requirePermission('analytics:view'), reportLimiter, async (req, res) => {
    try {
        const { weekStart: weekStartParam, weekEnd: weekEndParam, accountId, format = 'excel' } = req.query;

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

        const account = await loadOperationalAnalyticsAccount(accountId);
        await assertAnalyticsAccountAccess(req.user, account.id, { account });
        const accountIdNum = Number(account.id);
        const accountLabel = account ? getAccountLabel(account.email) : 'Unknown';

        // Fetch all the data (similar to weekly-report endpoint; unified with 数据总览)
        const currentTotal = await Email.count({
            where: buildIncomingInboxEmailWhere({
                accountId: accountIdNum,
                receivedAt: { [Op.gte]: currentWeekStart, [Op.lt]: periodContext.current.endExclusive }
            })
        });

        const previousTotal = await Email.count({
            where: buildIncomingInboxEmailWhere({
                accountId: accountIdNum,
                receivedAt: { [Op.gte]: previousWeekStart, [Op.lt]: periodContext.compare.endExclusive }
            })
        });

        // Current week handling status
        const currentStatusStats = await Email.findAll({
            attributes: ['handlingStatus', [sequelize.fn('COUNT', sequelize.col('id')), 'count']],
            where: buildIncomingInboxEmailWhere({
                accountId: accountIdNum,
                receivedAt: { [Op.gte]: currentWeekStart, [Op.lt]: periodContext.current.endExclusive }
            }),
            group: ['handlingStatus'],
            raw: true
        });

        const handlingStatusMap = { replied_closed: 0, replied_followup: 0, pending_verification: 0, on_hold: 0, unset: 0 };
        currentStatusStats.forEach(s => {
            if (s.handlingStatus && Object.prototype.hasOwnProperty.call(handlingStatusMap, s.handlingStatus)) {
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
                receivedAt: { [Op.gte]: currentWeekStart, [Op.lt]: periodContext.current.endExclusive }
            }),
            group: ['category'],
            raw: true
        });

        const previousCategoryStats = await Email.findAll({
            attributes: ['category', [sequelize.fn('COUNT', sequelize.col('id')), 'count']],
            where: buildIncomingInboxEmailWhere({
                accountId: accountIdNum,
                receivedAt: { [Op.gte]: previousWeekStart, [Op.lt]: periodContext.compare.endExclusive }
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

        // Daily trend (Beijing time UTC+8)
        const dailyTrendStats = await Email.findAll({
            attributes: [
                [sequelize.literal(`DATE("receivedAt" AT TIME ZONE 'Asia/Shanghai')`), 'date'],
                [sequelize.fn('COUNT', sequelize.col('id')), 'count']
            ],
            where: buildIncomingInboxEmailWhere({
                accountId: accountIdNum,
                receivedAt: { [Op.gte]: currentWeekStart, [Op.lt]: periodContext.current.endExclusive }
            }),
            group: [sequelize.literal(`DATE("receivedAt" AT TIME ZONE 'Asia/Shanghai')`)],
            order: [[sequelize.literal(`DATE("receivedAt" AT TIME ZONE 'Asia/Shanghai')`), 'ASC']],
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
            summarySheet.addRow({ metric: '业务', value: sanitizeSpreadsheetCell(accountLabel) });
            summarySheet.addRow({ metric: '统计周期', value: sanitizeSpreadsheetCell(periodLabel) });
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
                    account: sanitizeSpreadsheetCell(accountLabel),
                    category: sanitizeSpreadsheetCell(cat.displayName),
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
            const safeFilename = `weekly_report_${String(periodLabel).replace(/[^A-Za-z0-9._-]/g, '_')}_${String(accountLabel).replace(/[^A-Za-z0-9._-]/g, '_')}.xlsx`;
            res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
            res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);

            await workbook.xlsx.write(res);
            res.end();

        } else {
            // For PDF, return a simple text/HTML that can be printed
            // Full PDF generation would require puppeteer or similar (not implemented)
            res.status(501).json({ error: 'PDF export not yet implemented. Please use Excel export.' });
        }

    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        if (sendAnalyticsScopeError(res, error)) return;
        console.error('[Analytics] Export error:', error);
        res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : '导出报表失败' });
    }
});

module.exports = router;
