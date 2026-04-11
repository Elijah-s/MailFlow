const express = require('express');
const bcrypt = require('bcrypt');
const { User } = require('../models');
const { authMiddleware } = require('../middleware/auth');
const { requireSuperAdmin, PERMISSIONS, hasPermission } = require('../middleware/permissions');

const router = express.Router();

// 所有路由需要认证
router.use(authMiddleware);

/**
 * GET /api/users
 * Get all users (excluding passwords)
 */
router.get('/', async (req, res) => {
    try {
        const users = await User.findAll({
            attributes: ['id', 'username', 'displayName', 'role', 'department', 'createdAt', 'updatedAt'],
            order: [['createdAt', 'DESC']]
        });

        // 返回当前用户的权限信息，用于前端判断
        res.json({
            users,
            permissions: {
                canManage: hasPermission(req.user, PERMISSIONS.USER_MANAGE),
                canViewAIConfig: hasPermission(req.user, PERMISSIONS.AI_CONFIG_VIEW),
                canManageAIConfig: hasPermission(req.user, PERMISSIONS.AI_CONFIG_MANAGE),
            }
        });
    } catch (error) {
        console.error('[Users API] Get all error:', error);
        res.status(500).json({ error: '获取用户列表失败' });
    }
});

/**
 * GET /api/users/:id
 * Get single user by ID
 */
router.get('/:id', async (req, res) => {
    try {
        const user = await User.findByPk(req.params.id, {
            attributes: ['id', 'username', 'displayName', 'role', 'department', 'createdAt', 'updatedAt']
        });

        if (!user) {
            return res.status(404).json({ error: '用户不存在' });
        }

        res.json(user);
    } catch (error) {
        console.error('[Users API] Get one error:', error);
        res.status(500).json({ error: '获取用户信息失败' });
    }
});

/**
 * POST /api/users
 * Create new user (仅超级管理员)
 */
router.post('/', requireSuperAdmin, async (req, res) => {
    try {
        const { username, password, displayName, role, department } = req.body;

        // Validation
        if (!username || !password || !displayName) {
            return res.status(400).json({ error: '用户名、密码和显示名称为必填项' });
        }

        if (password.length < 6) {
            return res.status(400).json({ error: '密码长度至少6位' });
        }

        // Check if username already exists
        const existing = await User.findOne({ where: { username } });
        if (existing) {
            return res.status(400).json({ error: '用户名已存在' });
        }

        // Hash password
        const hashedPassword = await bcrypt.hash(password, 10);

        const user = await User.create({
            username,
            password: hashedPassword,
            displayName,
            role: role || 'agent',
            department: department === 'superadmin' ? null : (department || 'agent')
        });

        console.log(`[Users API] Created user: ${username} (${role || 'agent'})`);

        res.status(201).json({
            id: user.id,
            username: user.username,
            displayName: user.displayName,
            role: user.role,
            createdAt: user.createdAt
        });
    } catch (error) {
        console.error('[Users API] Create error:', error);
        res.status(500).json({ error: '创建用户失败' });
    }
});

/**
 * PUT /api/users/:id
 * Update user (仅超级管理员)
 */
router.put('/:id', requireSuperAdmin, async (req, res) => {
    try {
        const { displayName, role, department } = req.body;
        const userId = parseInt(req.params.id);

        const user = await User.findByPk(userId);
        if (!user) {
            return res.status(404).json({ error: '用户不存在' });
        }

        // 防止超级管理员降级自己
        if (userId === req.user.id && role && role !== 'superadmin') {
            return res.status(400).json({ error: '不能更改自己的超级管理员角色' });
        }

        const updates = {};
        if (displayName) updates.displayName = displayName;
        if (role) updates.role = role;
        if (department !== undefined) {
            // 'superadmin' 不是有效的 department enum 值，置为 null
            updates.department = department === 'superadmin' ? null : department;
        }

        await user.update(updates);

        console.log(`[Users API] Updated user ${userId}: ${JSON.stringify(updates)}`);

        res.json({
            id: user.id,
            username: user.username,
            displayName: user.displayName,
            role: user.role,
            department: user.department,
            updatedAt: user.updatedAt
        });
    } catch (error) {
        console.error('[Users API] Update error:', error);
        res.status(500).json({ error: '更新用户失败' });
    }
});

/**
 * DELETE /api/users/:id
 * Delete user (仅超级管理员)
 */
router.delete('/:id', requireSuperAdmin, async (req, res) => {
    try {
        const userId = parseInt(req.params.id);

        // Prevent admin from deleting themselves
        if (userId === req.user.id) {
            return res.status(400).json({ error: '不能删除当前登录的账户' });
        }

        const user = await User.findByPk(userId);
        if (!user) {
            return res.status(404).json({ error: '用户不存在' });
        }

        await user.destroy();

        console.log(`[Users API] Deleted user ${userId} (${user.username})`);

        res.json({ success: true, message: '用户已删除' });
    } catch (error) {
        console.error('[Users API] Delete error:', error);
        res.status(500).json({ error: '删除用户失败' });
    }
});

/**
 * POST /api/users/:id/reset-password
 * Reset user password
 */
router.post('/:id/reset-password', requireSuperAdmin, async (req, res) => {
    try {
        const { newPassword } = req.body;
        const userId = parseInt(req.params.id);

        if (!newPassword || newPassword.length < 6) {
            return res.status(400).json({ error: '新密码长度至少6位' });
        }

        const user = await User.findByPk(userId);
        if (!user) {
            return res.status(404).json({ error: '用户不存在' });
        }

        const hashedPassword = await bcrypt.hash(newPassword, 10);
        await user.update({ password: hashedPassword });

        console.log(`[Users API] Reset password for user ${userId} (${user.username})`);

        res.json({ success: true, message: '密码已重置' });
    } catch (error) {
        console.error('[Users API] Reset password error:', error);
        res.status(500).json({ error: '重置密码失败' });
    }
});

module.exports = router;
