const express = require('express');
const { authMiddleware } = require('../middleware/auth');
const { requirePermission, PERMISSIONS } = require('../middleware/permissions');

const router = express.Router();
const reviewPermission = requirePermission(PERMISSIONS.DRAFT_REPLY_REVIEW);

const LEGACY_DRAFT_REPLY_DISABLED = Object.freeze({
    error: '旧 AI 草稿回复入口已停用，请使用 AutoReply v3 审批队列。',
    code: 'LEGACY_DRAFT_REPLY_DISABLED',
    migration: 'Use /api/auto-reply/v3/trigger and /api/auto-reply/v3/approval-tasks/* instead.',
});

function legacyDisabled(_req, res) {
    res.status(410).json(LEGACY_DRAFT_REPLY_DISABLED);
}

router.post('/draft-replies/generate', authMiddleware, reviewPermission, legacyDisabled);
router.get('/draft-replies/pending', authMiddleware, reviewPermission, legacyDisabled);
router.get('/draft-replies/count', authMiddleware, reviewPermission, legacyDisabled);
router.get('/draft-replies/:id', authMiddleware, reviewPermission, legacyDisabled);
router.post('/draft-replies/:id/approve', authMiddleware, reviewPermission, legacyDisabled);
router.post('/draft-replies/:id/edit-approve', authMiddleware, reviewPermission, legacyDisabled);
router.post('/draft-replies/:id/reject', authMiddleware, reviewPermission, legacyDisabled);
router.post('/draft-replies/:id/regenerate', authMiddleware, reviewPermission, legacyDisabled);

module.exports = router;
module.exports.LEGACY_DRAFT_REPLY_DISABLED = LEGACY_DRAFT_REPLY_DISABLED;
