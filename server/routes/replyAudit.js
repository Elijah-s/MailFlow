const express = require('express');
const { authMiddleware } = require('../middleware/auth');
const { requireReplyAuditAccess } = require('../middleware/permissions');
const {
    getReplyAuditMessages,
    getReplyAuditSummary,
} = require('../services/replyAuditService');
const {
    getAuthorizedAnalyticsAccountIds,
    sendAnalyticsScopeError,
} = require('../services/analyticsScopeService');

const router = express.Router();

function sendError(res, error) {
    if (sendAnalyticsScopeError(res, error)) return;
    const status = error.status || 500;
    if (status >= 500) {
        console.error('[ReplyAudit] API error:', error);
    }
    return res.status(status).json({ error: error.message || 'Failed to load reply audit data' });
}

router.get('/summary', authMiddleware, requireReplyAuditAccess, async (req, res) => {
    try {
        const authorizedAccountIds = await getAuthorizedAnalyticsAccountIds(req.user);
        const summary = await getReplyAuditSummary(req.query, { authorizedAccountIds });
        res.json(summary);
    } catch (error) {
        sendError(res, error);
    }
});

router.get('/messages', authMiddleware, requireReplyAuditAccess, async (req, res) => {
    try {
        const authorizedAccountIds = await getAuthorizedAnalyticsAccountIds(req.user);
        const messages = await getReplyAuditMessages(req.query, { authorizedAccountIds });
        res.json(messages);
    } catch (error) {
        sendError(res, error);
    }
});

module.exports = router;
