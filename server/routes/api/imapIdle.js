const express = require('express');
const router = express.Router();
const imapIdleService = require('../../services/imapIdleService');
const { authMiddleware } = require('../../middleware/auth');
const {
    requirePermission,
    PERMISSIONS,
} = require('../../middleware/permissions');
// =============================================
// IMAP IDLE 连接状态查询
// =============================================

/**
 * GET /api/imap-idle/status
 * 获取 IMAP IDLE 服务的连接状态（管理员可见）
 */
router.get('/imap-idle/status', authMiddleware, requirePermission(PERMISSIONS.MAIL_SYNC_MANAGE), async (req, res) => {
    try {
        const queue=require('../../services/backgroundCommands');
        const status = queue.web()?await queue.status('idle'):imapIdleService.getStatus();
        res.json(status);
    } catch (error) {
        console.error('[API] Get IMAP IDLE status error:', error);
        res.status(error.status===503?503:500).json({ error: '获取 IMAP IDLE 状态失败' });
    }
});
module.exports = router;