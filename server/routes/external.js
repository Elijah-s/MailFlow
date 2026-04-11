/**
 * 外部 API 路由
 * 为外部集成方提供邮件查询接口
 */

const express = require('express');
const crypto = require('crypto');
const { Op, fn, col, where } = require('sequelize');
const { Email, ExternalApiKey, ExternalApiLog, MailAccount } = require('../models');
const { apiLimiter } = require('../middleware/rateLimit');

const router = express.Router();

function parseAccountId(value) {
    const accountId = Number.parseInt(String(value || ''), 10);
    return Number.isFinite(accountId) && accountId > 0 ? accountId : null;
}

function hashApiKey(key) {
    return crypto.createHash('sha256').update(key).digest('hex');
}

async function verifyApiKey(req, res, next) {
    const apiKey = req.headers['x-api-key'];
    const clientIp = req.ip || req.connection?.remoteAddress || 'unknown';

    if (!apiKey) {
        await ExternalApiLog.create({
            apiKeyId: null,
            endpoint: req.path,
            queryEmail: req.query.email || null,
            ipAddress: clientIp,
            success: false,
            errorMessage: 'API Key is required',
        }).catch(err => console.error('[External API] Log error:', err));

        return res.status(401).json({ error: 'API Key is required' });
    }

    const keyHash = hashApiKey(apiKey);
    const apiKeyRecord = await ExternalApiKey.findOne({
        where: { keyHash, isActive: true },
    });

    if (apiKeyRecord) {
        req.apiKeyRecord = apiKeyRecord;
        return next();
    }

    const envApiKey = process.env.EXTERNAL_API_KEY;
    if (envApiKey && apiKey === envApiKey) {
        req.apiKeyRecord = null;
        console.warn('[External API] Using legacy env EXTERNAL_API_KEY fallback');
        return next();
    }

    await ExternalApiLog.create({
        apiKeyId: null,
        endpoint: req.path,
        queryEmail: req.query.email || null,
        ipAddress: clientIp,
        success: false,
        errorMessage: 'Invalid API Key',
    }).catch(err => console.error('[External API] Log error:', err));

    console.warn(`[External API] Invalid API Key attempt, IP: ${clientIp}`);
    return res.status(401).json({ error: 'Invalid API Key' });
}

/**
 * GET /api/external/email-check
 * 查询某邮箱是否向指定邮箱账户发送过邮件
 *
 * Query Parameters:
 *   - email: 要查询的邮箱地址（必填）
 *   - accountId: 目标邮箱账户 ID（当 API Key 未绑定账户时必填）
 */
router.get('/email-check', apiLimiter, verifyApiKey, async (req, res) => {
    const clientIp = req.ip || req.connection?.remoteAddress || 'unknown';
    const apiKeyRecord = req.apiKeyRecord;
    const requestedAccountId = parseAccountId(req.query.accountId);
    const targetAccountId = apiKeyRecord?.accountId || requestedAccountId;

    try {
        const { email } = req.query;

        if (!email || typeof email !== 'string') {
            return res.status(400).json({ error: 'Email parameter is required' });
        }
        if (!targetAccountId) {
            return res.status(400).json({ error: 'accountId parameter is required when the API key is not bound to a mail account' });
        }

        const account = await MailAccount.findByPk(targetAccountId, {
            attributes: ['id', 'email'],
        });
        if (!account) {
            return res.status(400).json({ error: 'Mail account not found' });
        }

        const cleanEmail = email.trim().toLowerCase();
        if (!cleanEmail.includes('@')) {
            return res.status(400).json({ error: 'Invalid email format' });
        }

        if (apiKeyRecord?.accountId && apiKeyRecord.accountId !== targetAccountId) {
            await ExternalApiLog.create({
                apiKeyId: apiKeyRecord.id,
                endpoint: '/email-check',
                queryEmail: cleanEmail,
                accountId: targetAccountId,
                ipAddress: clientIp,
                success: false,
                errorMessage: `API Key is not allowed for accountId ${targetAccountId}`,
            }).catch(err => console.error('[External API] Log error:', err));

            return res.status(403).json({ error: 'API Key has no access to this mail account' });
        }

        const emails = await Email.findAll({
            where: {
                accountId: targetAccountId,
                direction: 'incoming',
                [Op.and]: [
                    where(fn('LOWER', col('from')), cleanEmail),
                ],
            },
            attributes: ['receivedAt'],
            order: [['receivedAt', 'DESC']],
        });

        const count = emails.length;
        const receivedDates = emails.map(e => {
            const date = new Date(e.receivedAt);
            const utc8Date = new Date(date.getTime() + 8 * 60 * 60 * 1000);
            return utc8Date.toISOString().slice(0, 19);
        });

        await ExternalApiLog.create({
            apiKeyId: apiKeyRecord?.id || null,
            endpoint: '/email-check',
            queryEmail: cleanEmail,
            accountId: targetAccountId,
            resultFound: count > 0,
            resultCount: count,
            ipAddress: clientIp,
            success: true,
        }).catch(err => console.error('[External API] Log error:', err));

        if (apiKeyRecord) {
            await apiKeyRecord.update({
                lastUsedAt: new Date(),
                usageCount: apiKeyRecord.usageCount + 1,
            }).catch(err => console.error('[External API] Update usage error:', err));
        }

        console.log(`[External API] email-check: ${cleanEmail}, accountId=${targetAccountId}, found=${count > 0}, count=${count}`);

        res.json({
            accountId: targetAccountId,
            accountEmail: account.email,
            found: count > 0,
            count,
            receivedDates,
        });
    } catch (error) {
        console.error('[External API] email-check error:', error);

        await ExternalApiLog.create({
            apiKeyId: apiKeyRecord?.id || null,
            endpoint: '/email-check',
            queryEmail: req.query.email || null,
            accountId: targetAccountId || null,
            ipAddress: clientIp,
            success: false,
            errorMessage: error.message || 'Internal server error',
        }).catch(err => console.error('[External API] Log error:', err));

        res.status(500).json({ error: 'Internal server error' });
    }
});

module.exports = router;
module.exports._internal = {
    parseAccountId,
};
