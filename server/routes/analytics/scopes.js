'use strict';

const express = require('express');
const router = express.Router();
const { authMiddleware, strictAuthMiddleware } = require('../../middleware/auth');
const { requirePermission, requireSuperAdmin } = require('../../middleware/permissions');
const {
    getAuthorizedAnalyticsAccounts,
    listAnalyticsScopeOverview,
    replaceGroupAnalyticsScopes,
    replaceUserAnalyticsScopes,
    sendAnalyticsScopeError,
} = require('../../services/analyticsScopeService');
const {
    deriveExternalCodeFromEmail,
    getLegacyExternalCodeByAccountId,
} = require('../../utils/externalAccounts');

function getRequestInfo(req) {
    return {
        ipAddress: req.ip || null,
        userAgent: req.headers?.['user-agent'] || null,
    };
}

/**
 * GET /api/analytics/accounts
 * Returns operational mailboxes authorized for the current user's analytics scope.
 */
router.get('/accounts', authMiddleware, requirePermission('analytics:view'), async (req, res) => {
    try {
        const accounts = await getAuthorizedAnalyticsAccounts(req.user);
        res.json({
            accounts: accounts.map(account => ({
                id: Number(account.id),
                email: account.email,
                externalCode: account.externalCode
                    || getLegacyExternalCodeByAccountId(account.id)
                    || deriveExternalCodeFromEmail(account.email),
                isActive: Boolean(account.isActive),
            })),
        });
    } catch (error) {
        if (sendAnalyticsScopeError(res, error)) return;
        console.error('[Analytics] Get authorized accounts error:', error);
        res.status(500).json({ error: '获取已授权业务线失败' });
    }
});

/**
 * GET /api/analytics/scopes
 * Superadmin overview of per-group and per-user mailbox analytics scopes.
 */
router.get('/scopes', strictAuthMiddleware, requireSuperAdmin, requirePermission('personnel:policy:manage'), async (req, res) => {
    try {
        const overview = await listAnalyticsScopeOverview();
        res.json(overview);
    } catch (error) {
        if (sendAnalyticsScopeError(res, error)) return;
        console.error('[Analytics] Get scopes overview error:', error);
        res.status(500).json({ error: '获取报表业务线权限配置失败' });
    }
});

/**
 * PUT /api/analytics/scopes/group/:groupId
 * Replace mailbox analytics scopes granted to a personnel group.
 */
router.put('/scopes/group/:groupId', strictAuthMiddleware, requireSuperAdmin, requirePermission('personnel:policy:manage'), async (req, res) => {
    try {
        const result = await replaceGroupAnalyticsScopes({
            actorUser: req.user,
            groupId: req.params.groupId,
            accountIds: req.body?.accountIds,
            requestInfo: getRequestInfo(req),
        });
        res.json({ success: true, ...result });
    } catch (error) {
        if (sendAnalyticsScopeError(res, error)) return;
        console.error('[Analytics] Replace group scopes error:', error);
        res.status(500).json({ error: '保存分组业务线权限失败' });
    }
});

/**
 * PUT /api/analytics/scopes/user/:userId
 * Replace direct mailbox analytics scopes granted to an individual non-root user.
 */
router.put('/scopes/user/:userId', strictAuthMiddleware, requireSuperAdmin, requirePermission('personnel:policy:manage'), async (req, res) => {
    try {
        const result = await replaceUserAnalyticsScopes({
            actorUser: req.user,
            userId: req.params.userId,
            accountIds: req.body?.accountIds,
            requestInfo: getRequestInfo(req),
        });
        res.json({ success: true, ...result });
    } catch (error) {
        if (sendAnalyticsScopeError(res, error)) return;
        console.error('[Analytics] Replace user scopes error:', error);
        res.status(500).json({ error: '保存个人业务线权限失败' });
    }
});

module.exports = router;
