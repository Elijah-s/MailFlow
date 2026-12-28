const express = require('express');
const router = express.Router();
const {
    Email,
    MailAccount,
} = require('../../models');
const { Op } = require('sequelize');
const { authMiddleware } = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/permissions');
const {
    assertMailAccountOperational,
    sendLifecycleError,
} = require('../../services/mailAccountLifecycleService');
const {
    ACCOUNT_ID_REQUIRED,
    assertAnalyticsAccountAccess,
    getAuthorizedAnalyticsAccountIds,
    isRootUser,
    sendAnalyticsScopeError,
} = require('../../services/analyticsScopeService');
// =============================================
// 争议查询日志 API
// =============================================

function parseOptionalPositiveInteger(value, fieldName) {
    if (value === undefined || value === null || value === '') return null;
    const normalized = String(value).trim();
    if (!/^\d+$/.test(normalized)) {
        const error = new Error(`${fieldName} 必须是正整数`);
        error.statusCode = 400;
        throw error;
    }
    const parsed = Number(normalized);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        const error = new Error(`${fieldName} 必须是正整数`);
        error.statusCode = 400;
        throw error;
    }
    return parsed;
}

async function resolveDisputeAccount(accountId, accountModel = MailAccount) {
    if (!accountId) return null;
    const account = await accountModel.findByPk(accountId, {
        attributes: ['id', 'email', 'externalCode', 'removedAt'],
    });
    return assertMailAccountOperational(account);
}

function buildDisputeEmailInclude(accountScope, attributes = ['id', 'subject', 'from', 'receivedAt', 'accountId']) {
    let emailWhere = {};
    if (Array.isArray(accountScope)) {
        emailWhere = { accountId: { [Op.in]: accountScope } };
    } else if (accountScope) {
        emailWhere = { accountId: accountScope };
    }
    return [{
        model: Email,
        as: 'email',
        attributes,
        where: emailWhere,
        required: true,
        include: [{
            model: MailAccount,
            attributes: [],
            where: { removedAt: null },
            required: true,
        }],
    }];
}

function buildDisputeStatsCountOptions(where, accountScope) {
    return {
        where,
        include: buildDisputeEmailInclude(accountScope, []),
    };
}

function buildEmptyDisputeStats(disputeConfig) {
    return {
        totalQueries: 0,
        disputeQueries: 0,
        noDisputeQueries: 0,
        errorQueries: 0,
        last24hQueries: 0,
        disputeConfig,
    };
}

function shouldHideDisputeLogsForAccount(accountId, disputeConfig) {
    return Boolean(accountId && disputeConfig && disputeConfig.configured === false);
}

/**
 * GET /api/dispute-logs
 * 获取争议查询日志列表
 * Query params: page, limit, hasDispute, senderEmail, accountId
 */
router.get('/dispute-logs', authMiddleware, requirePermission('dispute:view'), async (req, res) => {
    try {
        const { DisputeQueryLog } = require('../../models');
        const disputeService = require('../../services/disputeService');

        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
        const offset = (page - 1) * limit;
        const accountId = parseOptionalPositiveInteger(req.query.accountId, 'accountId');
        const account = await resolveDisputeAccount(accountId);
        let accountScope = accountId;
        if (accountId) {
            await assertAnalyticsAccountAccess(req.user, accountId, { account });
        } else {
            accountScope = await getAuthorizedAnalyticsAccountIds(req.user);
            if (accountScope.length === 0) {
                return res.json({
                    logs: [],
                    pagination: { page, limit, total: 0, totalPages: 0 },
                });
            }
        }
        const disputeConfig = disputeService.getDisputeConfigStatus(account);

        if (shouldHideDisputeLogsForAccount(accountId, disputeConfig)) {
            return res.json({
                logs: [],
                pagination: {
                    page,
                    limit,
                    total: 0,
                    totalPages: 0,
                },
            });
        }

        const where = {};

        // 按是否有争议筛选
        if (req.query.hasDispute !== undefined && req.query.hasDispute !== '') {
            where.hasDispute = req.query.hasDispute === 'true';
        }

        // 按发件人邮箱搜索
        if (req.query.senderEmail) {
            where.senderEmail = { [Op.iLike]: `%${req.query.senderEmail}%` };
        }

        const { count, rows } = await DisputeQueryLog.findAndCountAll({
            where,
            order: [['queriedAt', 'DESC']],
            limit,
            offset,
            include: buildDisputeEmailInclude(accountScope),
        });

        res.json({
            logs: rows,
            pagination: {
                page,
                limit,
                total: count,
                totalPages: Math.ceil(count / limit),
            },
        });
    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        if (sendAnalyticsScopeError(res, error)) return;
        console.error('[API] Get dispute logs error:', error);
        res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : '获取争议查询日志失败' });
    }
});

/**
 * GET /api/dispute-logs/stats
 * 获取争议查询统计
 */
router.get('/dispute-logs/stats', authMiddleware, requirePermission('dispute:view'), async (req, res) => {
    try {
        const { DisputeQueryLog } = require('../../models');
        const accountId = parseOptionalPositiveInteger(req.query.accountId, 'accountId');
        const account = await resolveDisputeAccount(accountId);
        const disputeService = require('../../services/disputeService');
        const disputeConfig = disputeService.getDisputeConfigStatus(account);

        let accountScope = accountId;
        if (accountId) {
            await assertAnalyticsAccountAccess(req.user, accountId, { account });
        } else {
            accountScope = await getAuthorizedAnalyticsAccountIds(req.user);
            if (accountScope.length === 0) {
                return res.json(buildEmptyDisputeStats(disputeConfig));
            }
        }

        if (shouldHideDisputeLogsForAccount(accountId, disputeConfig)) {
            return res.json(buildEmptyDisputeStats(disputeConfig));
        }

        const totalQueries = await DisputeQueryLog.count(buildDisputeStatsCountOptions({}, accountScope));
        const disputeQueries = await DisputeQueryLog.count(buildDisputeStatsCountOptions({ hasDispute: true }, accountScope));
        const noDisputeQueries = await DisputeQueryLog.count(buildDisputeStatsCountOptions({ hasDispute: false, error: null }, accountScope));
        const errorQueries = await DisputeQueryLog.count(buildDisputeStatsCountOptions({ error: { [Op.ne]: null } }, accountScope));

        // 最近24小时的查询数
        const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const last24hQueries = await DisputeQueryLog.count(buildDisputeStatsCountOptions({ queriedAt: { [Op.gte]: oneDayAgo } }, accountScope));

        res.json({
            totalQueries,
            disputeQueries,
            noDisputeQueries,
            errorQueries,
            last24hQueries,
            disputeConfig,
        });
    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        if (sendAnalyticsScopeError(res, error)) return;
        console.error('[API] Get dispute stats error:', error);
        res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : '获取争议统计失败' });
    }
});

/**
 * POST /api/dispute-check
 * 手动查询争议状态（不更新数据库，仅查询）
 */
router.post('/dispute-check', authMiddleware, requirePermission('dispute:query'), async (req, res) => {
    try {
        const { email } = req.body;
        if (!email) {
            return res.status(400).json({ error: '邮箱不能为空' });
        }
        const accountId = parseOptionalPositiveInteger(req.body.accountId, 'accountId');
        if (!accountId && !isRootUser(req.user)) {
            return res.status(400).json({
                code: ACCOUNT_ID_REQUIRED,
                error: '请指定要查询的业务线邮箱',
            });
        }
        const account = await resolveDisputeAccount(accountId);
        if (accountId) {
            await assertAnalyticsAccountAccess(req.user, accountId, { account });
        }

        const disputeService = require('../../services/disputeService');
        const result = await disputeService.checkDispute(email, { account });

        res.json(result);
    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        if (sendAnalyticsScopeError(res, error)) return;
        console.error('[API] Manual dispute check error:', error);
        res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : '查询失败' });
    }
});
module.exports = router;
module.exports.parseOptionalPositiveInteger = parseOptionalPositiveInteger;
module.exports.buildDisputeEmailInclude = buildDisputeEmailInclude;
module.exports.buildDisputeStatsCountOptions = buildDisputeStatsCountOptions;
module.exports.buildEmptyDisputeStats = buildEmptyDisputeStats;
module.exports.shouldHideDisputeLogsForAccount = shouldHideDisputeLogsForAccount;