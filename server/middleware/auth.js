const jwt = require('jsonwebtoken');
const { User } = require('../models');
const authorizationService = require('../authorization/authorizationService');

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
 * Supports Authorization headers and a temporary legacy query parameter path.
 *
 * 重要：JWT 中的 role/department 可能过时（管理员修改用户角色后不会立即更新 Token），
 * 因此每次请求都从数据库读取最新值，确保权限变更即时生效。
 */
function extractPrimaryToken(req) {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
        return { token: authHeader.substring(7), source: 'authorization' };
    }

    if (typeof req.query?.token === 'string' && req.query.token) {
        return { token: req.query.token, source: 'query' };
    }

    return { token: null, source: null };
}

function resolvePrimaryJwtQueryCutoffAt(value = process.env.PRIMARY_JWT_QUERY_CUTOFF_AT) {
    if (typeof value !== 'string') return null;
    const normalized = value.trim();
    const match = normalized.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/);
    if (!match) {
        return null;
    }
    const [, year, month, day, hour, minute, second] = match.map(Number);
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    if (month < 1 || month > 12 || day < 1 || day > daysInMonth
        || hour > 23 || minute > 59 || second > 59) return null;
    const timestamp = Date.parse(normalized);
    return Number.isFinite(timestamp) ? timestamp : null;
}

function isPrimaryJwtQueryAllowed(now = Date.now(), env = process.env) {
    const cutoffAt = resolvePrimaryJwtQueryCutoffAt(env.PRIMARY_JWT_QUERY_CUTOFF_AT);
    if (env.NODE_ENV === 'production' && !cutoffAt) return false;
    return !cutoffAt || now < cutoffAt;
}

if (isProduction && process.env.PRIMARY_JWT_QUERY_CUTOFF_AT && !resolvePrimaryJwtQueryCutoffAt()) {
    throw new Error('PRIMARY_JWT_QUERY_CUTOFF_AT must be a valid ISO timestamp in production');
}

async function authenticatePrimaryRequest(req, res, next, { transaction } = {}) {
    const { token, source } = extractPrimaryToken(req);

    if (!token) {
        return res.status(401).json({ error: '未授权，请先登录' });
    }

    if (source === 'query' && !isPrimaryJwtQueryAllowed()) {
        return res.status(401).json({ error: 'URL 登录令牌已停止支持' });
    }

    let decoded;
    try {
        decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
    } catch (err) {
        if (err.name === 'TokenExpiredError') {
            return res.status(401).json({ error: '登录已过期，请重新登录' });
        }
        return res.status(401).json({ error: 'Token 无效' });
    }

    if (decoded.tokenType === 'scoped_access' || decoded.tokenType === 'gateway_session') {
        return res.status(401).json({ error: 'Token 无效' });
    }

    // 兼容两种 JWT 字段：userId 或 id
    const userId = decoded.userId || decoded.id;

    try {
        const freshUser = await User.findByPk(userId, {
            transaction,
            attributes: ['id', 'username', 'displayName', 'role', 'department', 'employeeId', 'isActive'],
        });

        if (!freshUser) {
            return res.status(401).json({ error: '用户不存在或已被删除' });
        }
        if (freshUser.isActive === false) {
            return res.status(401).json({ error: '用户已被停用' });
        }

        let authorization;
        try {
            authorization = await authorizationService.getAuthorizationSnapshot(freshUser.id, { transaction, user: freshUser });
        } catch (authzErr) {
            console.error('[Auth] 授权快照加载失败，拒绝继续使用旧权限:', authzErr.message);
            return res.status(503).json({ error: '授权服务暂时不可用，请稍后重试' });
        }

        if (!authorization || authorization.state !== 'ready') {
            return res.status(403).json({ error: '权限状态不可用' });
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
            isActive: freshUser.isActive,
            authorization,
        };
        return next();
    } catch (dbErr) {
        console.error('[Auth] 数据库查询用户失败，拒绝继续使用过期 Token 权限:', dbErr.message);
        return res.status(503).json({ error: '认证服务暂时不可用，请稍后重试' });
    }
}

function createAuthMiddleware(options = {}) {
    const bypassSessionCache = Boolean(options?.bypassSessionCache);
    function configuredAuthMiddleware(req, res, next) {
        return authenticatePrimaryRequest(req, res, next, { bypassSessionCache });
    }
    configuredAuthMiddleware.bypassSessionCache = bypassSessionCache;
    return configuredAuthMiddleware;
}

function authMiddleware(req, res, next) {
    return authenticatePrimaryRequest(req, res, next);
}

const strictAuthMiddleware = createAuthMiddleware({ bypassSessionCache: true });

module.exports = {
    authMiddleware,
    strictAuthMiddleware,
    createAuthMiddleware,
    authenticatePrimaryRequest,
    JWT_SECRET,
    resolvePrimaryJwtQueryCutoffAt,
    isPrimaryJwtQueryAllowed,
};
