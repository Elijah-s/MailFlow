const express = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { User } = require('../models');
const { authMiddleware, JWT_SECRET } = require('../middleware/auth');
const { loginLimiter } = require('../middleware/rateLimit');
const { logAudit, AuditActions } = require('../utils/audit');

const router = express.Router();

/**
 * POST /api/auth/login
 * User login endpoint
 */
router.post('/login', loginLimiter, async (req, res) => {
    try {
        const { username, password } = req.body;

        if (!username || !password) {
            return res.status(400).json({ error: '请输入用户名和密码' });
        }

        const user = await User.findOne({ where: { username } });
        if (!user) {
            logAudit(AuditActions.LOGIN_FAILED, null, req, { username, reason: 'user_not_found' });
            return res.status(401).json({ error: '用户名或密码错误' });
        }

        const validPassword = await bcrypt.compare(password, user.password);
        if (!validPassword) {
            logAudit(AuditActions.LOGIN_FAILED, user.id, req, { username, reason: 'invalid_password' });
            return res.status(401).json({ error: '用户名或密码错误' });
        }

        const token = jwt.sign(
            { userId: user.id, username: user.username, role: user.role, department: user.department },
            JWT_SECRET,
            { expiresIn: '24h' }
        );

        logAudit(AuditActions.LOGIN, user.id, req, { username, method: 'password' });

        res.json({
            token,
            user: {
                id: user.id,
                username: user.username,
                displayName: user.displayName,
                role: user.role,
                department: user.department
            }
        });
    } catch (error) {
        console.error('[Auth] Login error:', error);
        res.status(500).json({ error: '登录失败' });
    }
});

/**
 * GET /api/auth/me
 * Get current authenticated user info
 */
router.get('/me', authMiddleware, async (req, res) => {
    try {
        const user = await User.findByPk(req.user.id);
        if (!user) {
            return res.status(404).json({ error: '用户不存在' });
        }
        res.json({
            id: user.id,
            username: user.username,
            displayName: user.displayName,
            role: user.role,
            department: user.department,
            avatar: user.avatar || null
        });
    } catch (error) {
        console.error('[Auth] Get user error:', error);
        res.status(500).json({ error: '获取用户信息失败' });
    }
});

/**
 * PUT /api/auth/profile
 * Update user profile (password change)
 */
router.put('/profile', authMiddleware, async (req, res) => {
    try {
        const { oldPassword, newPassword, displayName } = req.body;
        const user = await User.findByPk(req.user.id);

        if (!user) {
            return res.status(404).json({ error: '用户不存在' });
        }

        // If changing password, verify old password first
        if (newPassword) {
            if (!oldPassword) {
                return res.status(400).json({ error: '请输入当前密码' });
            }

            if (newPassword.length < 6) {
                return res.status(400).json({ error: '新密码长度至少6位' });
            }

            // Verify old password
            let isValid = false;
            if (user.password.startsWith('$2')) {
                isValid = await bcrypt.compare(oldPassword, user.password);
            } else {
                isValid = (oldPassword === user.password);
            }

            if (!isValid) {
                return res.status(400).json({ error: '当前密码错误' });
            }

            // Hash and update new password
            const hashedPassword = await bcrypt.hash(newPassword, 10);
            await user.update({ password: hashedPassword });
            console.log(`[Auth] Password changed for user: ${user.username}`);

            // Log password change
            await logAudit({
                action: AuditActions.PASSWORD_CHANGE,
                req,
                userId: user.id,
                username: user.username,
                success: true,
                resource: 'user',
                resourceId: user.id,
            });
        }

        // Update displayName if provided
        if (displayName && displayName.trim()) {
            await user.update({ displayName: displayName.trim() });
        }

        res.json({
            success: true,
            message: '个人信息已更新',
            user: {
                id: user.id,
                username: user.username,
                displayName: user.displayName,
                role: user.role,
                avatar: user.avatar
            }
        });
    } catch (error) {
        console.error('[Auth] Profile update error:', error);
        res.status(500).json({ error: '更新失败，请稍后重试' });
    }
});

/**
 * POST /api/auth/avatar
 * Upload user avatar
 */
const multer = require('multer');
const path = require('path');
const fs = require('fs');

// Ensure avatars directory exists
const avatarsDir = path.join(__dirname, '../uploads/avatars');
if (!fs.existsSync(avatarsDir)) {
    fs.mkdirSync(avatarsDir, { recursive: true });
}

const avatarStorage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, avatarsDir);
    },
    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname);
        cb(null, `avatar_${req.user.id}_${Date.now()}${ext}`);
    }
});

const avatarUpload = multer({
    storage: avatarStorage,
    limits: { fileSize: 2 * 1024 * 1024 }, // 2MB limit
    fileFilter: (req, file, cb) => {
        const allowedMimes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
        if (allowedMimes.includes(file.mimetype)) {
            cb(null, true);
        } else {
            cb(new Error('仅支持 JPG、PNG、GIF、WebP 格式'));
        }
    }
});

router.post('/avatar', authMiddleware, avatarUpload.single('avatar'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ error: '请选择头像文件' });
        }

        const user = await User.findByPk(req.user.id);
        if (!user) {
            return res.status(404).json({ error: '用户不存在' });
        }

        // Delete old avatar file if exists
        if (user.avatar) {
            const oldPath = path.join(__dirname, '..', user.avatar.replace('/api/', ''));
            if (fs.existsSync(oldPath)) {
                fs.unlinkSync(oldPath);
            }
        }

        const avatarUrl = `/api/uploads/avatars/${req.file.filename}`;
        await user.update({ avatar: avatarUrl });

        console.log(`[Auth] Avatar updated for user: ${user.username}`);

        res.json({
            success: true,
            avatar: avatarUrl,
            message: '头像已更新'
        });
    } catch (error) {
        console.error('[Auth] Avatar upload error:', error);
        res.status(500).json({ error: error.message || '上传失败' });
    }
});

/**
 * POST /api/auth/logout
 * Logout endpoint (client-side token removal, server just acknowledges)
 */
router.post('/logout', authMiddleware, async (req, res) => {
    // Log logout
    await logAudit({
        action: AuditActions.LOGOUT,
        req,
        userId: req.user?.id,
        username: req.user?.username,
        success: true,
    });
    res.json({ success: true, message: '已退出登录' });
});

module.exports = router;
