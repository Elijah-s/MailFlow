const express = require('express');
const router = express.Router();
const {
    authMiddleware,
} = require('../../middleware/auth');
const {
    requirePermission,
    PERMISSIONS,
    hasPermission,
    sendPermissionDenied,
} = require('../../middleware/permissions');
const {
    aiLimiter,
} = require('../../middleware/rateLimit');
const {
    SCOPED_ACCESS_PURPOSES,
    authenticateScopedAccessToken,
} = require('../../services/scopedAccessTokens');
const workloadScheduler = require('../../services/workloadScheduler');
const {
    sendLifecycleError,
} = require('../../services/mailAccountLifecycleService');
const {
    sendBusyJson,
} = require('./shared');
// Lazy: spamFilter is loaded by sync services, so a top-level require here would form a load cycle.
const queue=require('../../services/backgroundCommands');
const getSpamFilter = () => require('../../services/spamFilter');

async function authenticateSpamFilterStream(req, res, next) {
    const scopedToken = typeof req.query.access_token === 'string' ? req.query.access_token : null;

    if (!scopedToken) {
        return authMiddleware(req, res, () => requirePermission(PERMISSIONS.AI_CONFIG_MANAGE)(req, res, next));
    }

    try {
        req.user = await authenticateScopedAccessToken(scopedToken, {
            purpose: SCOPED_ACCESS_PURPOSES.SPAM_FILTER_STREAM,
        });
    } catch {
        return res.status(401).json({ error: '短期访问令牌无效或已过期' });
    }

    if (!hasPermission(req.user, PERMISSIONS.AI_CONFIG_MANAGE)) {
        return sendPermissionDenied(res);
    }

    return next();
}

/**
 * GET /api/ai/spam-logs
 * 获取真实的垃圾邮件过滤记录 (超级管理员 + 支持组)
 */
router.get('/ai/spam-logs', authMiddleware, requirePermission(PERMISSIONS.AI_CONFIG_VIEW), async (req, res) => {
    try {
        const { Email } = require('../../models');
        const { Op } = require('sequelize');

        const limit = Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 500);
        const offset = Math.max(parseInt(req.query.offset) || 0, 0);

        // 查询已分析的邮件，按分析时间倒序
        const emails = await Email.findAll({
            where: {
                spamAnalyzed: true,
                spamAnalysisResult: { [Op.ne]: null }
            },
            attributes: ['id', 'from', 'subject', 'folder', 'receivedAt', 'spamAnalysisResult'],
            order: [['receivedAt', 'DESC'], ['id', 'DESC']],
            limit,
            offset
        });

        // 格式化返回数据
        const logs = emails.map(email => {
            const result = email.spamAnalysisResult || {};
            const receivedAt = new Date(email.receivedAt);
            const { legitimate, action } = getSpamFilter().buildRestoreSpamLogEntry(email);

            return {
                id: email.id,
                time: receivedAt.toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' }),
                date: receivedAt.toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai' }),
                sender: email.from,
                subject: email.subject || '(无主题)',
                isSpam: !legitimate,
                confidence: result.confidence || 0,
                reason: result.reason || '',
                action,
                restoreReview: result.restoreReview === true,
                folder: email.folder,
                model: result.model || '',
                analyzedAt: result.analyzedAt || ''
            };
        });

        // 统计 - 查询实际总数
        const totalCount = await Email.count({
            where: {
                spamAnalyzed: true,
                spamAnalysisResult: { [Op.ne]: null }
            }
        });

        // Emails paused after repeated analysis failures, exposed next to the log stats.
        const stuckCount = await getSpamFilter().getStuckSpamCount();

        const stats = {
            total: totalCount,
            displayed: logs.length,
            blocked: logs.filter(l => l.isSpam).length,
            passed: logs.filter(l => !l.isSpam).length,
            stuckCount
        };

        res.json({ logs, stats });

    } catch (error) {
        console.error('[AI] Error fetching spam logs:', error);
        res.status(500).json({ error: 'Failed to fetch spam logs', message: error.message });
    }
});

/**
 * POST /api/ai/run-spam-filter
 * 手动触发 AI 垃圾邮件分析 (超级管理员 + 支持组)
 */
router.post('/ai/run-spam-filter', authMiddleware, requirePermission(PERMISSIONS.AI_CONFIG_MANAGE), aiLimiter, async (req, res) => {
    try {
        console.log('[AI] Manual spam filter triggered');

        // 动态导入 spamFilter 服务
        const spamFilter = require('../../services/spamFilter');

        if (queue.web()) {
            const jobId=await queue.submit('spam',{},req.user.id,req.get('Idempotency-Key'));
            return res.json({success:true,status:'started',message:'垃圾邮件分析已启动，请稍等...',jobId});
        }
        // 返回响应先，让前端知道任务已开始
        res.json({
            success: true,
            message: '垃圾邮件分析已启动，请稍等...',
            status: 'started'
        });

        // 异步执行分析（不阻塞响应）
        spamFilter.processAllAccounts().then(() => {
            console.log('[AI] Manual spam filter completed');
        }).catch(err => {
            console.error('[AI] Manual spam filter error:', err);
        });

    } catch (error) {
        console.error('[AI] Error starting spam filter:', error);
        res.status(500).json({ error: 'Failed to start spam filter', message: error.message });
    }
});

/**
 * GET /api/ai/run-spam-filter-stream
 * SSE 端点：实时流式推送垃圾邮件分析进度 (超级管理员 + 支持组)
 */
router.get('/ai/run-spam-filter-stream', authenticateSpamFilterStream, aiLimiter, async (req, res) => {
    console.log('[AI] SSE spam filter stream started');

    // 设置 SSE 响应头
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no'); // 禁用 Nginx 缓冲

    // 发送事件的辅助函数
    const sendEvent = (eventType, data) => {
        res.write(`event: ${eventType}\n`);
        res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    try {
        const spamFilter = require('../../services/spamFilter');

        // 先获取待分析总数
        const totalPending = await spamFilter.getPendingSpamCount();

        if (totalPending === 0) {
            sendEvent('complete', {
                analyzed: 0,
                moved: 0,
                total: 0,
                message: '无待分析的垃圾邮件'
            });
            res.end();
            return;
        }

        // 发送开始事件
        sendEvent('start', { total: totalPending });

        // 执行带进度回调的分析
        const result = queue.web() ? await queue.wait(await queue.submit('spam',{},req.user.id,req.get('Idempotency-Key')),
            progress=>sendEvent('progress',progress)) : await spamFilter.processAllAccountsWithProgress((progress) => {
            sendEvent('progress', {
                current: progress.current,
                total: progress.total,
                email: {
                    id: progress.email?.id,
                    subject: progress.email?.subject?.substring(0, 50),
                    sender: progress.email?.sender,
                    isSpam: progress.email?.isSpam,
                    wasMoved: progress.email?.wasMoved
                }
            });
        });

        // 发送完成事件
        sendEvent('complete', {
            analyzed: result.analyzed,
            moved: result.moved,
            total: result.total,
            message: `分析完成：处理了 ${result.analyzed} 封邮件`
        });

    } catch (error) {
        console.error('[AI] SSE spam filter error:', error);
        sendEvent('error', { message: error.message });
    } finally {
        res.end();
    }
});

// Thread conversation Chinese summary — backend-owned, cache-first lazy generation
router.post('/thread-summaries', authMiddleware, requirePermission(PERMISSIONS.AI_ASSIST_USE), aiLimiter, async (req, res) => {
    try {
        const { emailId, force } = req.body || {};
        if (Object.prototype.hasOwnProperty.call(req.body || {}, 'sourceTexts')) {
            return res.status(400).json({ error: 'sourceTexts 已废弃，摘要内容必须由后端从邮件线程读取' });
        }
        if (!Number.isFinite(Number(emailId))) {
            return res.status(400).json({ error: 'emailId 必填' });
        }

        const { getThreadSummary } = require('../../services/threadSummary');
        const result = await getThreadSummary(Number(emailId), { force: force === true });
        if (!result) {
            return res.status(404).json({ error: 'Email not found' });
        }

        res.json(result);
    } catch (error) {
        if (workloadScheduler.isBusyError(error)) {
            return sendBusyJson(res, error);
        }
        if (sendLifecycleError(res, error)) return;
        console.error('[AI] Thread summaries error:', error);
        res.status(500).json({ error: '生成摘要失败' });
    }
});

module.exports = router;
