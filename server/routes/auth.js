const express = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const sharp = require('sharp');
const { User } = require('../models');
const { authMiddleware, JWT_SECRET } = require('../middleware/auth');
const { hasPermission, PERMISSIONS, sendPermissionDenied } = require('../middleware/permissions');
const { explainEffectivePermissions } = require('../authorization/authorizationService');
const {
    filterAuthorizationForClient,
    loadResponsePermissionKeySet,
} = require('../authorization/permissionKeysets');
const personnelAuthorizationService = require('../authorization/personnelAuthorizationService');
const { loginLimiter, profileLimiter } = require('../middleware/rateLimit');
const { logAudit, AuditActions } = require('../utils/audit');
const { validateUploadBuffer } = require('../utils/uploadContentValidation');
const { issueScopedAccessToken, SCOPED_ACCESS_PURPOSES } = require('../services/scopedAccessTokens');

const router = express.Router();
const DEFAULT_JWT_EXPIRES_IN = '24h';
const MAX_JWT_EXPIRES_SECONDS = 7 * 24 * 60 * 60;

async function recordLoginAudit(options) {
    await logAudit(options).catch(() => {
        console.error('[Auth] Login audit write failed');
    });
}

function parseDurationSeconds(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    const raw = String(value || '').trim();
    if (!raw) return null;
    if (/^\d+$/.test(raw)) return Number(raw);

    const match = raw.match(/^(\d+)\s*([smhd])$/i);
    if (!match) return null;

    const amount = Number(match[1]);
    const unit = match[2].toLowerCase();
    if (unit === 's') return amount;
    if (unit === 'm') return amount * 60;
    if (unit === 'h') return amount * 60 * 60;
    if (unit === 'd') return amount * 24 * 60 * 60;
    return null;
}

function resolveJwtExpiresIn(envValue = process.env.JWT_EXPIRES_IN) {
    const seconds = parseDurationSeconds(envValue);
    if (!seconds || seconds <= 0 || seconds > MAX_JWT_EXPIRES_SECONDS) {
        return DEFAULT_JWT_EXPIRES_IN;
    }
    const normalized = String(envValue).trim();
    return /^\d+$/.test(normalized) ? seconds : normalized;
}

function getEnabledFeatures(env = process.env) {
    const knowledgeEnabled = env.KNOWLEDGE_ENABLED === 'true';
    const aiReplySuggestionsEnabled = knowledgeEnabled && env.AI_REPLY_SUGGESTIONS_ENABLED === 'true';
    const botNotificationEnabled = env.BOT_NOTIFICATION_ENABLED === 'true';
    return {
        knowledgeEnabled,
        aiReplySuggestionsEnabled,
        botNotificationEnabled,
    };
}

/**
 * POST /api/auth/login
 * Local username + password login with JWT
 */
router.post('/login', loginLimiter, async (req, res) => {
    try {
        const { username, password } = req.body || {};

        if (!username || !password) {
            return res.status(400).json({ error: '请输入用户名和密码' });
        }

        const user = await User.findOne({ where: { username } });
        if (!user) {
            await recordLoginAudit({
                action: AuditActions.LOGIN_FAILURE,
                req,
                username,
                details: { reason: 'user_not_found' },
                success: false,
            });
            return res.status(401).json({ error: '用户名或密码错误' });
        }
        if (user.isActive === false) {
            await recordLoginAudit({
                action: AuditActions.LOGIN_FAILURE,
                req,
                userId: user.id,
                username,
                details: { reason: 'inactive_user' },
                success: false,
            });
            return res.status(401).json({ error: '账号已停用' });
        }

        const validPassword = typeof user.password === 'string' && user.password.startsWith('$2')
            ? await bcrypt.compare(password, user.password)
            : false;
        if (!validPassword) {
            await recordLoginAudit({
                action: AuditActions.LOGIN_FAILURE,
                req,
                userId: user.id,
                username,
                details: { reason: 'invalid_password' },
                success: false,
            });
            return res.status(401).json({ error: '用户名或密码错误' });
        }

        const token = jwt.sign(
            { id: user.id, userId: user.id, username: user.username, displayName: user.displayName, role: user.role, department: user.department },
            JWT_SECRET,
            { algorithm: 'HS256', expiresIn: resolveJwtExpiresIn() }
        );

        await recordLoginAudit({
            action: AuditActions.LOGIN_SUCCESS,
            req,
            userId: user.id,
            username: user.username,
            details: { method: 'password' },
            success: true,
        });

        res.json({
            token,
            user: {
                id: user.id,
                username: user.username,
                displayName: user.displayName,
                role: user.role,
                department: user.department,
            },
        });
    } catch (error) {
        console.error('[Auth] Login error:', error);
        res.status(500).json({ error: '登录失败' });
    }
});

/**
 * POST /api/auth/logout
 * Record logout audit for current authenticated user
 */
router.post('/logout', authMiddleware, async (req, res) => {
    await logAudit({
        action: AuditActions.LOGOUT,
        req,
        userId: req.user.id,
        username: req.user.username,
        success: true,
    }).catch(() => {});
    return res.status(204).end();
});

/**
 * GET /api/auth/me
 * Get current authenticated user info, effective authorization, and enabled optional features
 */
router.get('/me', authMiddleware, async (req, res) => {
    try {
        const user = await User.findByPk(req.user.id);
        if (!user) {
            return res.status(404).json({ error: '用户不存在' });
        }
        const permissionKeySet = await loadResponsePermissionKeySet(req);
        res.json({
            id: user.id,
            username: user.username,
            displayName: user.displayName,
            role: user.role,
            department: user.department,
            avatar: user.avatar || null,
            canManageAdminRole: personnelAuthorizationService.canChangeAdminRole(user.id),
            authorization: filterAuthorizationForClient(explainEffectivePermissions(req.user), permissionKeySet),
            features: getEnabledFeatures(),
        });
    } catch (error) {
        console.error('[Auth] Get user error:', error);
        res.status(500).json({ error: '获取用户信息失败' });
    }
});

/**
 * POST /api/auth/scoped-token
 * Issue short-lived URL tokens for browser APIs that cannot send Authorization headers.
 */
router.post('/scoped-token', authMiddleware, async (req, res) => {
    try {
        const { purpose, resource } = req.body || {};

        if (purpose === SCOPED_ACCESS_PURPOSES.UPLOAD_WS || purpose === SCOPED_ACCESS_PURPOSES.UPLOAD_FILE) {
            if (!hasPermission(req.user, PERMISSIONS.EMAIL_WRITE)) {
                return sendPermissionDenied(res);
            }
        } else if (purpose === SCOPED_ACCESS_PURPOSES.SPAM_FILTER_STREAM) {
            if (!hasPermission(req.user, PERMISSIONS.AI_CONFIG_MANAGE)) {
                return sendPermissionDenied(res);
            }
        } else {
            return res.status(400).json({ error: '无效的 token 用途' });
        }

        const token = issueScopedAccessToken(req.user, { purpose, resource });
        res.json({
            token,
            expiresInSeconds: 5 * 60,
            purpose,
            resource: resource || null,
        });
    } catch (error) {
        console.error('[Auth] scoped token error:', error);
        res.status(500).json({ error: '短期访问令牌生成失败' });
    }
});

/**
 * PUT /api/auth/profile
 * Update user profile (password change / displayName)
 */
router.put('/profile', authMiddleware, profileLimiter, async (req, res) => {
    try {
        const { oldPassword, newPassword, displayName } = req.body;
        const user = await User.findByPk(req.user.id);

        if (!user) {
            return res.status(404).json({ error: '用户不存在' });
        }

        if (newPassword) {
            if (!oldPassword) {
                return res.status(400).json({ error: '请输入当前密码' });
            }

            if (newPassword.length < 6) {
                return res.status(400).json({ error: '新密码长度至少6位' });
            }

            const isValid = typeof user.password === 'string' && user.password.startsWith('$2')
                ? await bcrypt.compare(oldPassword, user.password)
                : false;

            if (!isValid) {
                return res.status(400).json({ error: '当前密码错误' });
            }

            const hashedPassword = await bcrypt.hash(newPassword, 10);
            await user.update({ password: hashedPassword });
            console.log(`[Auth] Password changed for user id=${user.id}`);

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
                avatar: user.avatar,
            },
        });
    } catch (error) {
        console.error('[Auth] Profile update error:', error);
        res.status(500).json({ error: '更新失败，请稍后重试' });
    }
});

// Ensure avatars directory exists
const avatarsDir = path.join((process.env.MAIL_TEST_ROOT && process.env.MAIL_TEST_UPLOADS) || path.join(__dirname, '../uploads'), 'avatars');
if (!fs.existsSync(avatarsDir)) {
    fs.mkdirSync(avatarsDir, { recursive: true });
}

const avatarUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 2 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const allowedMimes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
        if (allowedMimes.includes(file.mimetype)) {
            cb(null, true);
        } else {
            cb(new Error('仅支持 JPG、PNG、GIF、WebP 格式'));
        }
    },
});

async function reencodeAvatarImage(buffer, detectedMime) {
    const pipeline = sharp(buffer, { limitInputPixels: 25_000_000 })
        .rotate()
        .resize(512, 512, { fit: 'inside', withoutEnlargement: true });

    if (detectedMime === 'image/jpeg') {
        return { buffer: await pipeline.jpeg({ quality: 88 }).toBuffer(), ext: '.jpg' };
    }
    if (detectedMime === 'image/webp') {
        return { buffer: await pipeline.webp({ quality: 88 }).toBuffer(), ext: '.webp' };
    }
    return { buffer: await pipeline.png({ compressionLevel: 9 }).toBuffer(), ext: '.png' };
}

router.post('/avatar', authMiddleware, profileLimiter, (req, res, next) => {
    avatarUpload.single('avatar')(req, res, (err) => {
        if (!err) return next();
        if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
            return res.status(400).json({ error: '头像大小不能超过 2MB' });
        }
        return res.status(400).json({ error: '仅支持 JPG、PNG、GIF、WebP 格式图片' });
    });
}, async (req, res) => {
    try {
        if (!req.file || !Buffer.isBuffer(req.file.buffer) || req.file.buffer.length === 0) {
            return res.status(400).json({ error: '请选择头像文件' });
        }

        const validation = validateUploadBuffer(req.file.buffer, {
            filename: req.file.originalname || 'avatar.png',
            mimetype: req.file.mimetype,
            kind: 'image',
        });
        if (!validation.ok) {
            return res.status(400).json({ error: '仅支持 JPG、PNG、GIF、WebP 格式图片' });
        }

        let canonical;
        try {
            canonical = await reencodeAvatarImage(req.file.buffer, validation.detected.mime);
        } catch {
            return res.status(400).json({ error: '无法解析该图片文件，请更换正常的图片重试' });
        }

        const user = await User.findByPk(req.user.id);
        if (!user) {
            return res.status(404).json({ error: '用户不存在' });
        }

        const storedFilename = `avatar_${req.user.id}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}${canonical.ext}`;
        const targetPath = path.join(avatarsDir, storedFilename);
        await fs.promises.writeFile(targetPath, canonical.buffer);

        if (user.avatar) {
            const oldBasename = path.basename(String(user.avatar));
            const oldPath = path.resolve(avatarsDir, oldBasename);
            const resolvedDir = path.resolve(avatarsDir) + path.sep;
            if (oldPath.startsWith(resolvedDir) && oldPath !== targetPath && fs.existsSync(oldPath)) {
                await fs.promises.unlink(oldPath).catch(() => {});
            }
        }

        const avatarUrl = `/api/uploads/avatars/${storedFilename}`;
        await user.update({ avatar: avatarUrl });

        console.log(`[Auth] Avatar updated for user id=${user.id}`);

        res.json({
            success: true,
            avatar: avatarUrl,
            message: '头像已更新',
        });
    } catch (error) {
        console.error('[Auth] Avatar upload error:', error);
        res.status(500).json({ error: '上传失败，请稍后重试' });
    }
});

router._internal = {
    DEFAULT_JWT_EXPIRES_IN,
    MAX_JWT_EXPIRES_SECONDS,
    parseDurationSeconds,
    resolveJwtExpiresIn,
    getEnabledFeatures,
};

module.exports = router;
