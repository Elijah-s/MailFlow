const jwt = require('jsonwebtoken');
const { User } = require('../models');

const isProduction = process.env.NODE_ENV === 'production';
const JWT_SECRET = process.env.JWT_SECRET || (isProduction ? null : 'mailflow-secret-key-change-in-production');

if (!JWT_SECRET) {
    throw new Error('JWT_SECRET environment variable is required in production');
}

// Warn if using fallback secret in development
if (!process.env.JWT_SECRET && !isProduction) {
    console.warn('[Auth] ⚠️ JWT_SECRET not set, using insecure fallback secret (dev only)');
}

/**
 * Authentication middleware - verifies JWT token
 * Supports both Authorization header and query parameter (for SSE/EventSource)
 *
 * 重要：JWT 中的 role/department 可能过时（管理员修改用户角色后不会立即更新 Token），
 * 因此每次请求都从数据库读取最新值，确保权限变更即时生效。
 */
async function authMiddleware(req, res, next) {
    let token = null;

    // 1. Try Authorization header first
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
        token = authHeader.substring(7); // Remove 'Bearer ' prefix
    }

    // 2. Fallback to query parameter (for EventSource/SSE which can't set headers)
    if (!token && req.query.token) {
        token = req.query.token;
    }

    if (!token) {
        return res.status(401).json({ error: '未授权，请先登录' });
    }

    let decoded;
    try {
        decoded = jwt.verify(token, JWT_SECRET);
    } catch (err) {
        if (err.name === 'TokenExpiredError') {
            return res.status(401).json({ error: '登录已过期，请重新登录' });
        }
        return res.status(401).json({ error: 'Token 无效' });
    }

    // 兼容历史 JWT 格式：旧版本使用 userId，新版本部分调用方使用 id
    const userId = decoded.userId || decoded.id;

    try {
        const freshUser = await User.findByPk(userId, {
            attributes: ['id', 'username', 'displayName', 'role', 'department', 'employeeId'],
        });

        if (!freshUser) {
            return res.status(401).json({ error: '用户不存在或已被删除' });
        }

        // 合并：保留 Token 中的基本字段，用数据库最新值覆盖权限相关字段
        req.user = {
            ...decoded,
            id: freshUser.id,
            userId: freshUser.id,
            role: freshUser.role,
            department: freshUser.department,
            displayName: freshUser.displayName,
            employeeId: freshUser.employeeId,
        };
        return next();
    } catch (dbErr) {
        console.error('[Auth] 数据库查询用户失败，拒绝继续使用过期 Token 权限:', dbErr.message);
        return res.status(503).json({ error: '认证服务暂时不可用，请稍后重试' });
    }
}

/**
 * Role-based authorization middleware
 * @param {string[]} allowedRoles - Array of roles that can access the route
 * Note: superadmin 永远被允许访问所有路由
 */
function roleMiddleware(allowedRoles) {
    return (req, res, next) => {
        if (!req.user) {
            return res.status(401).json({ error: '未授权' });
        }

        // superadmin 拥有所有权限，始终允许访问
        if (req.user.role === 'superadmin') {
            return next();
        }

        if (!allowedRoles.includes(req.user.role)) {
            return res.status(403).json({ error: '权限不足' });
        }

        next();
    };
}

module.exports = { authMiddleware, roleMiddleware, JWT_SECRET };
