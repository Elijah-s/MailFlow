/**
 * 外部 API 路由
 * 为合作方提供邮件查询接口
 */

const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const { Email, ExternalApiKey, ExternalApiLog, MailAccount } = require('../models');
const { apiLimiter } = require('../middleware/rateLimit');
const { Op, fn, col, where } = require('sequelize');
const qualityReviewService = require('../services/qualityReviewService');
const { getClientIp } = require('../utils/requestIp');
const {
    assertMailAccountOperational,
    sendLifecycleError,
} = require('../services/mailAccountLifecycleService');
const {
    LEGACY_CODE_ACCOUNT_MAP,
    getLegacyAccountIdByExternalCode,
    resolveBusinessLine,
} = require('../utils/externalAccounts');

async function resolveAccountForBusinessLine(businessLine, accountModel = MailAccount) {
    const normalizedBusinessLine = resolveBusinessLine(businessLine);
    if (!normalizedBusinessLine) return null;

    const legacyAccountId = getLegacyAccountIdByExternalCode(normalizedBusinessLine);
    if (legacyAccountId) {
        return accountModel.findByPk(legacyAccountId);
    }

    return accountModel.findOne({ where: { externalCode: normalizedBusinessLine } });
}

/**
 * 计算 API Key 的 SHA-256 哈希
 */
function hashApiKey(key) {
    return crypto.createHash('sha256').update(key).digest('hex');
}

/**
 * 数据库验证 API Key 中间件
 * 仅启用的数据库 Key 可以通过认证
 */
async function verifyApiKey(req, res, next) {
    const apiKey = req.headers['x-api-key'];
    const clientIp = getClientIp(req);

    if (!apiKey) {
        // 记录失败日志
        await ExternalApiLog.create({
            apiKeyId: null,
            endpoint: req.path,
            queryEmail: req.query.email || null,
            ipAddress: clientIp,
            success: false,
            errorMessage: 'API Key is required',
        }).catch(() => console.error('[External API] Audit log write failed'));

        return res.status(401).json({ error: 'API Key is required' });
    }

    const keyHash = hashApiKey(apiKey);

    // 从数据库查找 API Key
    const apiKeyRecord = await ExternalApiKey.findOne({
        where: { keyHash, isActive: true },
    });

    if (apiKeyRecord) {
        // 数据库验证成功，附加到请求对象
        req.apiKeyRecord = apiKeyRecord;
        return next();
    }

    // 验证失败
    await ExternalApiLog.create({
        apiKeyId: null,
        endpoint: req.path,
        queryEmail: req.query.email || null,
        ipAddress: clientIp,
        success: false,
        errorMessage: 'Invalid API Key',
    }).catch(() => console.error('[External API] Audit log write failed'));

    console.warn('[External API] Invalid API key attempt');
    return res.status(401).json({ error: 'Invalid API Key' });
}

/**
 * GET /api/external/email-check
 * 查询某邮箱是否向指定业务线发送过邮件
 *
 * Query Parameters:
 *   - email: 要查询的邮箱地址（必填）
 *
 * Headers:
 *   - X-API-Key: API 密钥（必填）
 *
 * Response:
 *   - found: boolean - 是否有邮件记录
 *   - count: number - 邮件数量
 *   - receivedDates: string[] - 各邮件的接收时间（ISO 格式，倒序）
 */
router.get('/email-check', apiLimiter, verifyApiKey, async (req, res) => {
    const clientIp = getClientIp(req);
    const apiKeyRecord = req.apiKeyRecord;
    let requestedBusinessLine = null;
    let targetAccount = null;
    let targetAccountId = null;

    try {
        const { email } = req.query;
        requestedBusinessLine = resolveBusinessLine(req.query.businessLine);

        // 参数验证
        if (!email || typeof email !== 'string') {
            return res.status(400).json({ error: 'Email parameter is required' });
        }

        // 清理邮箱格式
        const cleanEmail = email.trim().toLowerCase();

        // 简单的邮箱格式验证
        if (!cleanEmail.includes('@')) {
            return res.status(400).json({ error: 'Invalid email format' });
        }

        if (!requestedBusinessLine) {
            return res.status(400).json({ error: 'Invalid businessLine. Provide a valid mailbox externalCode.' });
        }

        targetAccount = await resolveAccountForBusinessLine(requestedBusinessLine);

        if (!targetAccount) {
            return res.status(400).json({ error: 'Invalid businessLine. Mailbox externalCode not found.' });
        }

        targetAccountId = targetAccount.id;

        if (apiKeyRecord?.accountId && apiKeyRecord.accountId !== targetAccountId) {
            await ExternalApiLog.create({
                apiKeyId: apiKeyRecord.id,
                endpoint: '/email-check',
                queryEmail: cleanEmail,
                accountId: targetAccountId,
                ipAddress: clientIp,
                success: false,
                errorMessage: `API Key is not allowed for businessLine ${requestedBusinessLine}`,
            }).catch(() => console.error('[External API] Audit log write failed'));

            return res.status(403).json({ error: 'API Key has no access to this businessLine' });
        }

        try {
            assertMailAccountOperational(targetAccount);
        } catch (error) {
            await ExternalApiLog.create({
                apiKeyId: apiKeyRecord?.id || null,
                endpoint: '/email-check',
                queryEmail: cleanEmail,
                accountId: targetAccountId,
                ipAddress: clientIp,
                success: false,
                errorMessage: error.code || 'ACCOUNT_REMOVED',
            }).catch(() => console.error('[External API] Audit log write failed'));

            if (sendLifecycleError(res, error)) return;
            throw error;
        }

        // 查询指定业务线的来信
        const emails = await Email.findAll({
            where: {
                accountId: targetAccountId,
                direction: 'incoming',
                [Op.and]: [
                    where(fn('LOWER', col('from')), cleanEmail)
                ]
            },
            attributes: [
                'id', 'accountId', 'from', 'fromName', 'subject', 'preview', 'receivedAt',
                'category', 'handlingStatus', 'status', 'isReplied', 'isForwarded', 'assignedTo',
                'direction',
            ],
            order: [['receivedAt', 'DESC']]
        });

        const count = emails.length;
        // 转换为北京时间（UTC+8）ISO 格式
        const receivedDates = emails.map(e => {
            const date = new Date(e.receivedAt);
            // 北京时间 = UTC + 8 小时
            const beijingOffset = 8 * 60; // 分钟
            const localDate = new Date(date.getTime() + beijingOffset * 60 * 1000);
            // 格式化为 ISO 8601 带时区偏移
            const year = localDate.getUTCFullYear();
            const month = String(localDate.getUTCMonth() + 1).padStart(2, '0');
            const day = String(localDate.getUTCDate()).padStart(2, '0');
            const hours = String(localDate.getUTCHours()).padStart(2, '0');
            const minutes = String(localDate.getUTCMinutes()).padStart(2, '0');
            const seconds = String(localDate.getUTCSeconds()).padStart(2, '0');
            return `${year}-${month}-${day}T${hours}:${minutes}:${seconds}`;
        });

        // 记录查询日志
        const externalApiLog = await ExternalApiLog.create({
            apiKeyId: apiKeyRecord?.id || null,
            endpoint: '/email-check',
            queryEmail: cleanEmail,
            accountId: targetAccountId,
            resultFound: count > 0,
            resultCount: count,
            ipAddress: clientIp,
            success: true,
        });

        if (count > 0) {
            await qualityReviewService.createFromExternalEmailCheck({
                externalApiLog,
                accountId: targetAccountId,
                queryEmail: cleanEmail,
                matchedEmails: emails,
            });
        }

        // 更新 API Key 使用统计
        if (apiKeyRecord) {
            await apiKeyRecord.update({
                lastUsedAt: new Date(),
                usageCount: apiKeyRecord.usageCount + 1,
            }).catch(() => console.error('[External API] API key usage update failed'));
        }

        console.log(`[External API] email-check completed: found=${count > 0}, count=${count}`);

        res.json({
            businessLine: targetAccount.externalCode,
            found: count > 0,
            count,
            receivedDates
        });

    } catch (error) {
        console.error('[External API] email-check failed');

        // 记录错误日志
        await ExternalApiLog.create({
            apiKeyId: apiKeyRecord?.id || null,
            endpoint: '/email-check',
            queryEmail: req.query.email || null,
            accountId: targetAccountId || null,
            ipAddress: clientIp,
            success: false,
            errorMessage: error.message || 'Internal server error',
        }).catch(() => console.error('[External API] Audit log write failed'));

        res.status(500).json({ error: 'Internal server error' });
    }
});

module.exports = router;
module.exports._internal = {
    resolveBusinessLine,
    LEGACY_CODE_ACCOUNT_MAP,
    resolveAccountForBusinessLine,
    verifyApiKey,
};
