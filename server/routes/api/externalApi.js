const express = require('express');
const router = express.Router();
const { Op } = require('sequelize');
const { authMiddleware } = require('../../middleware/auth');
const {
    requirePermission,
    requireExternalApiInfoView,
    PERMISSIONS,
} = require('../../middleware/permissions');
const {
    assertMailAccountOperational,
    sendLifecycleError,
} = require('../../services/mailAccountLifecycleService');
const {
    assertAnalyticsAccountAccess,
    getAuthorizedAnalyticsAccountIds,
    isRootUser,
    parsePositiveInt,
    sendAnalyticsScopeError,
} = require('../../services/analyticsScopeService');
const { buildApiKeyPrefix } = require('../../utils/externalAccounts');
// =============================================
// 外部 API Key 管理
// =============================================

const crypto = require('crypto');

/**
 * 生成 API Key
 * 格式：{prefix}-{32字节随机hex}
 */
function generateApiKey(prefix = 'mf') {
    return `${prefix}-` + crypto.randomBytes(16).toString('hex');
}

/**
 * 计算 API Key 的 SHA-256 哈希
 */
function hashApiKey(key) {
    return crypto.createHash('sha256').update(key).digest('hex');
}

/**
 * GET /api/external-api-keys
 * 获取所有 API Key 列表（不包含完整密钥）
 */
router.get('/external-api-keys', authMiddleware, requireExternalApiInfoView, async (req, res) => {
    try {
        const { ExternalApiKey, User, MailAccount } = require('../../models');
        const requestedAccountId = req.query.accountId !== undefined && req.query.accountId !== ''
            ? parsePositiveInt(req.query.accountId)
            : null;
        if (req.query.accountId !== undefined && req.query.accountId !== '' && requestedAccountId === null) {
            return res.status(400).json({ error: 'accountId 无效' });
        }

        let allowedAccountIds;
        if (requestedAccountId !== null) {
            await assertAnalyticsAccountAccess(req.user, requestedAccountId);
            allowedAccountIds = [requestedAccountId];
        } else {
            allowedAccountIds = await getAuthorizedAnalyticsAccountIds(req.user);
            if (allowedAccountIds.length === 0) {
                return res.json({ keys: [] });
            }
        }

        const keys = await ExternalApiKey.findAll({
            where: { accountId: { [Op.in]: allowedAccountIds } },
            order: [['createdAt', 'DESC']],
            include: [{
                model: User,
                as: 'creator',
                attributes: ['id', 'displayName'],
            }, {
                model: MailAccount,
                as: 'account',
                attributes: ['id', 'email', 'externalCode'],
                where: { removedAt: null },
                required: true,
            }],
            attributes: ['id', 'name', 'keyPrefix', 'accountId', 'isActive', 'lastUsedAt', 'usageCount', 'createdAt'],
        });

        res.json({ keys });
    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        if (sendAnalyticsScopeError(res, error)) return;
        console.error('[API] Get external API keys error:', error);
        res.status(500).json({ error: '获取 API Key 列表失败' });
    }
});

/**
 * POST /api/external-api-keys
 * 新增 API Key（返回一次性明文密钥）
 */
router.post('/external-api-keys', authMiddleware, requirePermission(PERMISSIONS.EXTERNAL_API_MANAGE), async (req, res) => {
    try {
        const { ExternalApiKey, MailAccount } = require('../../models');
        const { name, accountId } = req.body;

        if (!name || !name.trim()) {
            return res.status(400).json({ error: '密钥名称不能为空' });
        }
        const accountIdNum = parsePositiveInt(accountId);
        if (accountIdNum === null) {
            return res.status(400).json({ error: '业务线不能为空' });
        }
        const account = await MailAccount.findByPk(accountIdNum);
        assertMailAccountOperational(account);
        await assertAnalyticsAccountAccess(req.user, accountIdNum, { account });

        // 生成新的 API Key（按业务线前缀）
        const rawKey = generateApiKey(buildApiKeyPrefix(accountIdNum, account.externalCode));
        const keyHash = hashApiKey(rawKey);
        // 提取前缀用于展示识别（包含业务线前缀和部分随机字符）
        const keyPrefix = rawKey.substring(0, 12);

        // 保存到数据库
        const apiKey = await ExternalApiKey.create({
            name: name.trim(),
            keyHash,
            keyPrefix,
            accountId: accountIdNum,
            isActive: true,
            createdBy: req.user?.id || null,
        });

        console.log(`[API] Created external API key: ${name} (prefix: ${keyPrefix})`);

        // 返回包含完整密钥的响应（仅此一次）
        res.json({
            success: true,
            apiKey: {
                id: apiKey.id,
                name: apiKey.name,
                keyPrefix: apiKey.keyPrefix,
                accountId: apiKey.accountId,
                isActive: apiKey.isActive,
                createdAt: apiKey.createdAt,
            },
            // ⚠️ 完整密钥仅返回一次，请妥善保存
            rawKey,
        });
    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        if (sendAnalyticsScopeError(res, error)) return;
        console.error('[API] Create external API key error:', error);
        res.status(500).json({ error: '创建 API Key 失败' });
    }
});

/**
 * DELETE /api/external-api-keys/:id
 * 删除 API Key
 */
router.delete('/external-api-keys/:id', authMiddleware, requirePermission(PERMISSIONS.EXTERNAL_API_MANAGE), async (req, res) => {
    try {
        const { ExternalApiKey } = require('../../models');
        const keyId = parseInt(req.params.id);

        if (!Number.isFinite(keyId)) {
            return res.status(400).json({ error: '无效的 Key ID' });
        }

        const apiKey = await ExternalApiKey.findByPk(keyId);
        if (!apiKey) {
            return res.status(404).json({ error: 'API Key 不存在' });
        }

        if (apiKey.accountId != null) {
            await assertAnalyticsAccountAccess(req.user, apiKey.accountId);
        } else if (!isRootUser(req.user)) {
            return res.status(403).json({
                code: 'ANALYTICS_ACCOUNT_SCOPE_DENIED',
                error: '您没有该业务线邮箱的数据分析权限，请联系管理员授权',
            });
        }

        await apiKey.destroy();

        console.log(`[API] Deleted external API key: ${apiKey.name} (id: ${keyId})`);

        res.json({ success: true });
    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        if (sendAnalyticsScopeError(res, error)) return;
        console.error('[API] Delete external API key error:', error);
        res.status(500).json({ error: '删除 API Key 失败' });
    }
});

/**
 * GET /api/external-api-logs
 * 获取外部 API 调用日志
 */
router.get('/external-api-logs', authMiddleware, requireExternalApiInfoView, async (req, res) => {
    try {
        const { ExternalApiLog, ExternalApiKey, MailAccount } = require('../../models');

        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
        const offset = (page - 1) * limit;

        const requestedAccountId = req.query.accountId !== undefined && req.query.accountId !== ''
            ? parsePositiveInt(req.query.accountId)
            : null;
        if (req.query.accountId !== undefined && req.query.accountId !== '' && requestedAccountId === null) {
            return res.status(400).json({ error: 'accountId 无效' });
        }

        let allowedAccountIds;
        if (requestedAccountId !== null) {
            await assertAnalyticsAccountAccess(req.user, requestedAccountId);
            allowedAccountIds = [requestedAccountId];
        } else {
            allowedAccountIds = await getAuthorizedAnalyticsAccountIds(req.user);
            if (allowedAccountIds.length === 0) {
                return res.json({
                    logs: [],
                    pagination: { page, limit, total: 0, totalPages: 0 },
                });
            }
        }

        const where = { accountId: { [Op.in]: allowedAccountIds } };
        if (req.query.queryEmail) {
            where.queryEmail = { [Op.iLike]: `%${req.query.queryEmail}%` };
        }

        const { count, rows } = await ExternalApiLog.findAndCountAll({
            order: [['createdAt', 'DESC']],
            limit,
            offset,
            where,
            include: [{
                model: ExternalApiKey,
                as: 'apiKey',
                attributes: ['id', 'name', 'keyPrefix'],
            }, {
                model: MailAccount,
                as: 'account',
                attributes: ['id', 'email', 'externalCode'],
            }],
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
        console.error('[API] Get external API logs error:', error);
        res.status(500).json({ error: '获取调用日志失败' });
    }
});

/**
 * DELETE /api/external-api-logs
 * 清空外部 API 调用日志（非 root 或指定业务线严禁使用 truncate）
 */
router.delete('/external-api-logs', authMiddleware, requirePermission(PERMISSIONS.EXTERNAL_API_MANAGE), async (req, res) => {
    try {
        const { ExternalApiLog } = require('../../models');
        const rawAccountId = req.query.accountId ?? req.body?.accountId;
        const requestedAccountId = rawAccountId !== undefined && rawAccountId !== null && rawAccountId !== ''
            ? parsePositiveInt(rawAccountId)
            : null;
        if (rawAccountId !== undefined && rawAccountId !== null && rawAccountId !== '' && requestedAccountId === null) {
            return res.status(400).json({ error: 'accountId 无效' });
        }

        let deletedCount = 0;
        if (requestedAccountId !== null) {
            await assertAnalyticsAccountAccess(req.user, requestedAccountId);
            deletedCount = await ExternalApiLog.destroy({
                where: { accountId: requestedAccountId },
            });
        } else if (isRootUser(req.user)) {
            deletedCount = await ExternalApiLog.destroy({
                where: {},
                truncate: true,
            });
        } else {
            const authorizedAccountIds = await getAuthorizedAnalyticsAccountIds(req.user);
            if (authorizedAccountIds.length === 0) {
                return res.json({ success: true, deletedCount: 0, message: '已清除 0 条日志' });
            }
            deletedCount = await ExternalApiLog.destroy({
                where: { accountId: { [Op.in]: authorizedAccountIds } },
            });
        }

        console.log(`[API] Cleared external API logs (deletedCount=${deletedCount})`);

        res.json({ success: true, deletedCount });
    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        if (sendAnalyticsScopeError(res, error)) return;
        console.error('[API] Clear external API logs error:', error);
        res.status(500).json({ error: '清空调用日志失败' });
    }
});
module.exports = router;