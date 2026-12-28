const express = require('express');
const router = express.Router();
const { authMiddleware } = require('../../middleware/auth');
const {
    requirePermission,
    PERMISSIONS,
} = require('../../middleware/permissions');
const {
    loadAnnouncement,
    saveAnnouncement,
} = require('../../services/announcementConfig');
// ===== Announcement API =====
// GET /api/announcement - Read announcement (authenticated active user)
router.get('/announcement', authMiddleware, (req, res) => {
    res.json(loadAnnouncement());
});

// PUT /api/announcement - Update announcement (announcement:manage only)
router.put('/announcement', authMiddleware, requirePermission(PERMISSIONS.ANNOUNCEMENT_MANAGE), async (req, res) => {
    try {
        const { enabled, title, popupRule, startDate, endDate, sections } = req.body;
        const data = { enabled, title, popupRule, startDate, endDate, sections };
        res.json({ success: true, data: await require('../../services/sharedState').locked('announcement',()=>saveAnnouncement(data)) });
    } catch (error) {
        console.error('[API] Update announcement error:', error);
        res.status(500).json({ error: 'Failed to update announcement' });
    }
});
module.exports = router;