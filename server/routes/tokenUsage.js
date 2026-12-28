/**
 * Token 消耗统计 API
 * 
 * 提供 AI 模型 Token 使用量的查询和统计接口。
 * 业务逻辑（logTokenUsage / estimateTokens）位于 services/tokenUsageService.js，
 * 本文件仅负责 API 路由定义。
 */

const express = require('express');
const { Op, fn, col } = require('sequelize');
const { TokenUsageLog, sequelize } = require('../models');
const { authMiddleware } = require('../middleware/auth');
const { requireTokenUsageView } = require('../middleware/permissions');
const { logTokenUsage, estimateTokens } = require('../services/tokenUsageService');

const router = express.Router();

// ============================================
// API 路由（需要统计查看权限）
// ============================================

/**
 * GET /api/token-usage/summary
 * 汇总统计
 * 
 * Query params:
 *   startDate - 开始日期 (YYYY-MM-DD)
 *   endDate   - 结束日期 (YYYY-MM-DD)
 *   days      - 近 N 天（默认 30，优先级低于 startDate/endDate）
 */
router.get('/summary', authMiddleware, requireTokenUsageView, async (req, res) => {
    try {
        const { startDate, endDate, days = 30 } = req.query;

        // 构建日期范围
        let dateFilter;
        if (startDate && endDate) {
            dateFilter = {
                createdAt: {
                    [Op.gte]: new Date(startDate + 'T00:00:00+08:00'),
                    [Op.lte]: new Date(endDate + 'T23:59:59+08:00'),
                },
            };
        } else {
            const d = Math.min(Math.max(1, Number(days)), 365);
            dateFilter = {
                createdAt: {
                    [Op.gte]: new Date(Date.now() - d * 24 * 60 * 60 * 1000),
                },
            };
        }

        const filter = req.query.providerId;
        if (filter !== undefined && (typeof filter !== 'string' || !filter.trim() || filter.length > 100)) {
            return res.status(400).json({ error: '服务商参数无效' });
        }
        if (filter) dateFilter.providerId = filter;
        const numDays = startDate && endDate
            ? Math.ceil((new Date(endDate) - new Date(startDate)) / 86400000) + 1
            : Math.min(Math.max(1, Number(days)), 365);
        const isHourly = numDays <= 1;
        const dateFormat = isHourly ? 'YYYY-MM-DD HH24:00' : 'YYYY-MM-DD';

        const [totals, byFeature, byModel, dailyTrend, stages, providers] = await Promise.all([
            TokenUsageLog.findOne({
                where: dateFilter,
                attributes: [
                    [fn('COALESCE', fn('SUM', col('totalTokens')), 0), 'totalTokens'],
                    [fn('COALESCE', fn('SUM', col('promptTokens')), 0), 'promptTokens'],
                    [fn('COALESCE', fn('SUM', col('completionTokens')), 0), 'completionTokens'],
                    [fn('COUNT', col('id')), 'callCount'],
                ],
                raw: true,
            }),
            TokenUsageLog.findAll({
                where: dateFilter,
                attributes: [
                    'feature',
                    [fn('SUM', col('totalTokens')), 'totalTokens'],
                    [fn('COUNT', col('id')), 'callCount'],
                ],
                group: ['feature'],
                order: [[fn('SUM', col('totalTokens')), 'DESC']],
                raw: true,
            }),
            TokenUsageLog.findAll({
                where: dateFilter,
                attributes: [
                    'model',
                    'providerId',
                    'feature',
                    [fn('SUM', col('totalTokens')), 'totalTokens'],
                    [fn('SUM', col('promptTokens')), 'promptTokens'],
                    [fn('SUM', col('completionTokens')), 'completionTokens'],
                    [fn('COUNT', col('id')), 'callCount'],
                ],
                group: ['model', 'providerId', 'feature'],
                order: [[fn('SUM', col('totalTokens')), 'DESC']],
                raw: true,
            }),
            sequelize.query(`
                SELECT
                    TO_CHAR("createdAt" AT TIME ZONE 'Asia/Shanghai', :dateFormat) AS date,
                    feature,
                    SUM("totalTokens") AS "totalTokens",
                    COUNT(id) AS "callCount"
                FROM "TokenUsageLogs"
                WHERE "createdAt" >= :startDate
                ${filter ? 'AND "providerId" = :provider' : ''}
                ${startDate && endDate ? 'AND "createdAt" <= :endDate' : ''}
                GROUP BY date, feature
                ORDER BY date ASC
            `, {
                replacements: {
                    dateFormat, provider: filter || null,
                    startDate: dateFilter.createdAt[Op.gte],
                    ...(startDate && endDate ? { endDate: dateFilter.createdAt[Op.lte] } : {}),
                },
                type: sequelize.QueryTypes.SELECT,
            }),
            TokenUsageLog.findAll({ where: dateFilter, attributes: ['providerId','feature','stage','usageSource',
                [fn('SUM',col('totalTokens')), 'totalTokens'], [fn('COUNT',col('id')),'callCount'],
                [fn('AVG',col('durationMs')),'durationMs'], [fn('AVG',col('queueWaitMs')),'queueWaitMs'],
                [fn('SUM',sequelize.literal('CASE WHEN "usedFallback" THEN 1 ELSE 0 END')), 'fallbackCount']],
                group:['providerId','feature','stage','usageSource'], order:[[fn('SUM',col('totalTokens')),'DESC']], raw:true }),
            TokenUsageLog.findAll({ where: {createdAt:dateFilter.createdAt}, attributes:['providerId'],
                group:['providerId'], order:[['providerId','ASC']], raw:true }),
        ]);

        res.json({
            providers: providers.map(row => row.providerId).filter(Boolean),
            byStage: stages.map(row => ({ ...row, totalTokens:Number(row.totalTokens), callCount:Number(row.callCount),
                fallbackCount:Number(row.fallbackCount), durationMs:row.durationMs == null ? null : Math.round(row.durationMs),
                queueWaitMs:row.queueWaitMs == null ? null : Math.round(row.queueWaitMs) })),
            totals: {
                totalTokens: Number(totals.totalTokens) || 0,
                promptTokens: Number(totals.promptTokens) || 0,
                completionTokens: Number(totals.completionTokens) || 0,
                callCount: Number(totals.callCount) || 0,
            },
            byFeature: byFeature.map(r => ({
                feature: r.feature,
                totalTokens: Number(r.totalTokens) || 0,
                callCount: Number(r.callCount) || 0,
            })),
            byModel: byModel.map(r => ({
                model: r.model,
                providerId: r.providerId,
                feature: r.feature,
                totalTokens: Number(r.totalTokens) || 0,
                promptTokens: Number(r.promptTokens) || 0,
                completionTokens: Number(r.completionTokens) || 0,
                callCount: Number(r.callCount) || 0,
            })),
            dailyTrend,
        });
    } catch (error) {
        console.error('[TokenUsage] Summary error:', error);
        res.status(500).json({ error: '获取 Token 统计失败' });
    }
});

module.exports = router;
// 向后兼容导出（供可能的外部调用者使用）
module.exports.logTokenUsage = logTokenUsage;
module.exports.estimateTokens = estimateTokens;
