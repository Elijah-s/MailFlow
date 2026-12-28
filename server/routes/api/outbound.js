const express = require('express');
const router = express.Router();
const { authMiddleware } = require('../../middleware/auth');
const {
    requirePermission,
    PERMISSIONS,
} = require('../../middleware/permissions');
const {
    sendReplyAndPersist,
    sendForwardAndPersist,
    sendComposeAndPersist,
    ComposeValidationError,
} = require('../../services/replyService');
const { composeLimiter } = require('../../middleware/rateLimit');
const { OutboundSendError } = require('../../services/outboundSendService');
const { AttachmentValidationError } = require('../../services/replyAttachmentService');
const {
    MailAccountLifecycleError,
    findOperationalEmailByPk,
} = require('../../services/mailAccountLifecycleService');
const {
    requireMutableOperationalEmail,
} = require('./shared');

// Reply to email
function getReplyErrorResponse(error) {
    const preAcceptanceStatus = Number.isInteger(error?.status)
        ? error.status
        : (Number.isInteger(error?.statusCode) ? error.statusCode : null);
    if ((typeof ComposeValidationError === 'function' && error instanceof ComposeValidationError)
        || error?.name === 'ComposeValidationError'
        || error?.name === 'InlineImageOutboundError'
        || (error?.outboundOutcome === 'rejected_before_acceptance'
            && preAcceptanceStatus !== null
            && preAcceptanceStatus >= 400
            && preAcceptanceStatus < 500)) {
        return {
            status: preAcceptanceStatus || 400,
            message: error.message,
            code: error.code,
            ...(error.details ? { details: error.details } : {}),
        };
    }
    if (error instanceof AttachmentValidationError) {
        return { status: error.status, message: error.message };
    }
    if (error instanceof MailAccountLifecycleError) {
        return { status: error.status, message: error.message, code: error.code };
    }
    if (error instanceof OutboundSendError) {
        return {
            status: error.status,
            message: error.message,
            code: error.code,
            details: error.details || undefined,
        };
    }
    return { status: 500, message: error?.message || 'Failed to send reply' };
}

router.post('/emails/:id/reply', authMiddleware, requirePermission(PERMISSIONS.EMAIL_WRITE), requireMutableOperationalEmail, async (req, res) => {
    try {
        const { content, isHtml = false, attachments = [], bcc = [], subject, replySuggestionId } = req.body;
        const emailId = req.params.id;
        const idempotencyKey = req.headers?.['idempotency-key'] || null;

        // Get original email
        const originalEmail = await findOperationalEmailByPk(emailId);

        if (!originalEmail) {
            return res.status(404).json({ error: 'Original email not found' });
        }

        // Get mail account
        const account = originalEmail.MailAccount;
        if (!account) {
            return res.status(404).json({ error: 'Mail account not found' });
        }

        const outcomes = process.env.KNOWLEDGE_ENABLED === 'true' || replySuggestionId != null
            ? require('../../services/replySuggestions/outcome').createOutcomeService() : null;
        let suggestion;
        if (outcomes) {
            try { suggestion = await outcomes.validateForReply({ email: originalEmail, id: replySuggestionId, userId: req.user?.id }); }
            catch (error) { return res.status(error.statusCode || error.status || 500).json({ error: error.message }); }
        }

        const { sendResult, sentEmail } = await sendReplyAndPersist({
            account,
            originalEmail,
            content,
            isHtml,
            attachments,
            bcc,
            subject,
            actorUserId: req.user?.id || null,
            source: 'reply_api',
            idempotencyKey,
        });

        console.log('[API] Reply sent successfully');
        if (outcomes) {
            try { await outcomes.recordReply({ email: originalEmail, suggestion, content, userId: req.user?.id }); }
            catch (error) { console.error('[Reply suggestions] Reply outcome failed after successful send:', error.message); }
        }

        res.json({
            success: true,
            messageId: sendResult.messageId,
            sentEmail: sentEmail,
        });
    } catch (error) {
        console.error('[API] Reply failed', {
            code: error?.code || 'UNCLASSIFIED',
            status: Number(error?.status) || 500,
        });
        const response = getReplyErrorResponse(error);
        res.status(response.status).json({
            error: response.message,
            ...(response.code ? { code: response.code } : {}),
            ...(response.details ? { details: response.details } : {}),
        });
    }
});

// 搜索预设收件人地址（用于转发自动完成）
router.get('/addresses/search', authMiddleware, requirePermission(PERMISSIONS.EMAIL_WRITE), async (req, res) => {
    try {
        const { q } = req.query;
        const query = (q || '').toLowerCase().trim();

        // 预设的转发地址列表（从环境变量读取）
        const PRESET_ADDRESSES = (process.env.PRESET_FORWARD_ADDRESSES || '').split(',').filter(Boolean);

        if (!query) {
            // 没有查询时返回所有预设地址
            return res.json({ addresses: PRESET_ADDRESSES });
        }

        // 过滤匹配的地址
        const addresses = PRESET_ADDRESSES.filter(addr =>
            addr.toLowerCase().includes(query)
        );

        res.json({ addresses });
    } catch (error) {
        console.error('[API] Address search error:', error);
        res.status(500).json({ error: '搜索收件人地址失败' });
    }
});

// Forward email
router.post('/emails/:id/forward', authMiddleware, requirePermission(PERMISSIONS.EMAIL_WRITE), requireMutableOperationalEmail, async (req, res) => {
    try {
        const { to, message = '', forwardVersion } = req.body;
        const emailId = req.params.id;
        const idempotencyKey = req.headers?.['idempotency-key'] || null;

        let normalizedForwardVersion = 1;
        if (forwardVersion !== undefined && forwardVersion !== null) {
            const parsedVersion = Number(forwardVersion);
            if (parsedVersion !== 1 && parsedVersion !== 2) {
                return res.status(400).json({ error: '无效的转发版本参数' });
            }
            normalizedForwardVersion = parsedVersion;
        }

        // Validate recipient email
        if (!to || (typeof to === 'string' && !to.trim())) {
            return res.status(400).json({ error: '缺少收件人邮箱地址' });
        }
        if (typeof to !== 'string') {
            return res.status(400).json({ error: '收件人邮箱地址格式无效' });
        }

        // Get original email
        const originalEmail = await findOperationalEmailByPk(emailId);

        if (!originalEmail) {
            return res.status(404).json({ error: 'Original email not found' });
        }

        // Get mail account
        const account = originalEmail.MailAccount;
        if (!account) {
            return res.status(404).json({ error: 'Mail account not found' });
        }

        const { sendResult, sentEmail: forwardedEmail } = await sendForwardAndPersist({
            account,
            originalEmail,
            to: to.trim(),
            message,
            forwardVersion: normalizedForwardVersion,
            actorUserId: req.user?.id || null,
            source: 'forward_api',
            idempotencyKey,
        });

        console.log('[API] Email forwarded successfully');

        res.json({
            success: true,
            messageId: sendResult.messageId,
            forwardedEmail: forwardedEmail,
        });
    } catch (error) {
        console.error('[API] Forward failed', {
            code: error?.code || 'UNCLASSIFIED',
            status: Number(error?.status) || 500,
        });
        const response = getReplyErrorResponse(error);
        res.status(response.status).json({
            error: response.message,
            ...(response.code ? { code: response.code } : {}),
            ...(response.details ? { details: response.details } : {}),
        });
    }
});
// Proactively compose and send a new outbound email (Support group & root only)
router.post('/emails/compose', authMiddleware, requirePermission(PERMISSIONS.EMAIL_COMPOSE), composeLimiter, async (req, res) => {
    try {
        const {
            accountId,
            to,
            cc = [],
            bcc = [],
            subject,
            content,
            isHtml = true,
            attachments = [],
        } = req.body || {};
        const parsedAccountId = Number(accountId);
        if (!Number.isInteger(parsedAccountId) || parsedAccountId <= 0) {
            return res.status(400).json({ error: '请选择有效的发件邮箱' });
        }
        const idempotencyKey = req.headers?.['idempotency-key'] || null;

        const { sendResult, sentEmail } = await sendComposeAndPersist({
            accountId: parsedAccountId,
            to,
            cc,
            bcc,
            subject,
            content,
            isHtml,
            attachments,
            actorUserId: req.user?.id || null,
            source: 'compose_api',
            idempotencyKey,
        });

        console.log('[API] Composed email sent successfully');
        res.json({
            success: true,
            messageId: sendResult.messageId,
            sentEmail,
        });
    } catch (error) {
        console.error('[API] Compose failed', {
            code: error?.code || 'UNCLASSIFIED',
            status: Number(error?.status) || 500,
        });
        const response = getReplyErrorResponse(error);
        res.status(response.status).json({
            error: response.message,
            ...(response.code ? { code: response.code } : {}),
            ...(response.details ? { details: response.details } : {}),
        });
    }
});

module.exports = router;
module.exports.getReplyErrorResponse = getReplyErrorResponse;