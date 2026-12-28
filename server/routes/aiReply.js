'use strict';

const express = require('express');
const { authMiddleware } = require('../middleware/auth');
const { requirePermission, requireSuperAdmin } = require('../middleware/permissions');
const { aiLimiter } = require('../middleware/rateLimit');
const { sendLifecycleError } = require('../services/mailAccountLifecycleService');

function createAiReplyRouter({ service = require('../services/replySuggestions/service').createSuggestionService() } = {}) {
    const router = express.Router();
    const rootCard = [authMiddleware, requireSuperAdmin, requirePermission('knowledge:chat:use'), requirePermission('email:view')];
    const root = [authMiddleware, requireSuperAdmin, requirePermission('knowledge:config:manage')];
    const handler = fn => async (req, res) => {
        try { res.json(await fn(req)); }
        catch (error) {
            if (sendLifecycleError(res, error)) return;
            if (!error.statusCode && !error.status) console.error('[Reply suggestions] API failed:', error);
            res.status(error.statusCode || error.status || 500).json({ error: error.statusCode || error.status ? error.message : '建议回复服务暂时不可用' });
        }
    };
    router.get('/emails/:id/reply-suggestion', ...rootCard, handler(req => service.latest({ emailId: req.params.id, user: req.user })));
    router.post('/emails/:id/reply-suggestion/generate', ...rootCard, aiLimiter,
        handler(req => service.generate({ emailId: req.params.id, user: req.user })));
    for (const action of ['insert', 'reject', 'regenerate']) {
        router.post(`/reply-suggestions/:id/${action}`, ...rootCard, ...(action === 'regenerate' ? [aiLimiter] : []),
            handler(req => service.action({ id: req.params.id, user: req.user, action, reason: req.body?.reason, branchIndex: req.body?.branchIndex })));
    }
    router.get('/ai-reply/overview', ...root, handler(req => service.overview(req.query.days === undefined ? 7 : Number(req.query.days))));
    router.get('/ai-reply/settings', ...root, handler(() => service.settings()));
    router.put('/ai-reply/settings', ...root, handler(req => service.updateSettings({ ...req.body, user: req.user })));
    return router;
}

module.exports = { createAiReplyRouter };
