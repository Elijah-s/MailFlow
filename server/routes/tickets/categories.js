const express = require('express');
const router = express.Router();
const { EmailCategory } = require('../../models');
const { authMiddleware } = require('../../middleware/auth');
const { requirePermission, PERMISSIONS } = require('../../middleware/permissions');

/**
 * GET /api/categories
 * Get all active email categories
 */
router.get('/categories', authMiddleware, requirePermission(PERMISSIONS.EMAIL_VIEW), async (req, res) => {
    try {
        const categories = await EmailCategory.findAll({
            where: { isActive: true },
            order: [['sortOrder', 'ASC']]
        });
        res.json(categories);
    } catch (error) {
        console.error('[Categories API] Get all error:', error);
        res.status(500).json({ error: '获取问题类型失败' });
    }
});

/**
 * POST /api/categories
 * Create new category (ticket-category:manage only)
 */
router.post('/categories', authMiddleware, requirePermission(PERMISSIONS.TICKET_CATEGORY_MANAGE), async (req, res) => {
    try {
        const { name, displayName, color, icon, sortOrder } = req.body;

        const category = await EmailCategory.create({
            name,
            displayName,
            color,
            icon,
            sortOrder: sortOrder || 0
        });

        res.status(201).json(category);
    } catch (error) {
        console.error('[Categories API] Create error:', error);
        res.status(500).json({ error: '创建问题类型失败' });
    }
});

module.exports = router;
