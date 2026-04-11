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
function authMiddleware(req, res, next) {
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

    try {
        const decoded = jwt.verify(token, JWT_SECRET);
        const userId = decoded.userId || decoded.id;

        // 从数据库读取最新的 role 和 department，确保权限变更即时生效
        User.findByPk(userId, {
            attributes: ['id', 'username', 'displayName', 'role', 'department'],
        }).then(freshUser => {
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
            };
            next();
        }).catch(dbErr => {
            console.error('[Auth] 数据库查询用户失败，回退到 Token 数据:', dbErr.message);
            // 数据库异常时回退到 Token 数据，不阻断请求
            req.user = { ...decoded, id: decoded.userId || decoded.id };
            next();
        });
    } catch (err) {
        if (err.name === 'TokenExpiredError') {
            return res.status(401).json({ error: '登录已过期，请重新登录' });
        }
        return res.status(401).json({ error: 'Token 无效' });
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
