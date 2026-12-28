const authorizationService = require('../authorization/authorizationService');

const AUTH_PERMISSION_DENIED = 'AUTH_PERMISSION_DENIED';
const PERMISSION_GUARD_META = Symbol.for('mailflow.permission.guard');

function tagPermissionGuard(fn, meta) {
    Object.defineProperty(fn, PERMISSION_GUARD_META, {
        configurable: false,
        enumerable: false,
        value: Object.freeze(meta),
    });
    return fn;
}

function sendPermissionDenied(res, error = '权限不足') {
    return res.status(403).json({
        error,
        code: AUTH_PERMISSION_DENIED,
    });
}

// 权限常量
const PERMISSIONS = {
    USER_MANAGE: 'user:manage',       // 用户增删改
    USER_VIEW: 'user:view',           // 用户列表查看
    AI_CONFIG_VIEW: 'ai:config:view',     // AI 配置查看（列表）
    AI_CONFIG_MANAGE: 'ai:config:manage', // AI 配置管理（编辑/详情/保存）
    AI_ASSIST_USE: 'ai:assist:use', // 翻译、润色、摘要等 AI 辅助
    // AI_CONFIG: 'ai:config',        //Deprecated: old constant, keeping for reference but not used in new logic
    SYSTEM_CONFIG: 'system:config',   // 系统设置
    EMAIL_VIEW: 'email:view',         // 邮件读取
    EMAIL_ASSIGN: 'email:assign',     // 邮件指派
    EMAIL_WRITE: 'email:write',       // 邮件处理、回复、状态更新
    EMAIL_COMPOSE: 'email:compose',   // 主动新建并发送外部邮件
    EMAIL_DELETE: 'email:delete',     // 删除/移出邮件
    ANNOUNCEMENT_MANAGE: 'announcement:manage', // 公告管理
    ANALYTICS_MANAGE: 'analytics:manage', // 数据分析报告生成/保存/编辑
    RUNTIME_CONFIG_MANAGE: 'runtime-config:manage', // 运行时配置文件更新
    MAIL_ACCOUNT_MANAGE: 'mail-account:manage', // 邮箱账号管理
    MAIL_SYNC_MANAGE: 'mail-sync:manage', // 邮件同步/IMAP 状态管理
    TICKET_CATEGORY_MANAGE: 'ticket-category:manage', // 工单分类管理
    EXTERNAL_API_MANAGE: 'external-api:manage', // 外部 API Key/日志管理
    NOTIFICATION_MANAGE: 'notification:manage', // 机器人通知配置和测试
};

/**
 * 检查用户是否具有指定权限
 * @param {Object} user - 用户对象 { role, department }
 * @param {string} permission - 权限常量
 * @returns {boolean}
 */
function hasPermission(user, permission) {
    return authorizationService.hasPermission(user, permission);
}

/**
 * 检查用户是否为超级管理员
 * @param {Object} user
 * @returns {boolean}
 */
function isSuperAdmin(user) {
    if (!user) return false;
    if (user.authorization) return user.authorization.state === 'ready' && user.authorization.isRoot === true;
    return false;
}

/**
 * 权限检查中间件工厂
 * @param {string} permission - 需要的权限
 * @returns {Function} Express 中间件
 */
function requirePermission(permission) {
    return tagPermissionGuard((req, res, next) => {
        if (!req.user) {
            return res.status(401).json({ error: '未授权' });
        }

        if (!hasPermission(req.user, permission)) {
            return sendPermissionDenied(res);
        }

        next();
    }, { kind: 'permission', permission });
}

/**
 * Require a permission only when the request body carries a specific field.
 */
function requireBodyFieldPermission(field, permission) {
    const checkPermission = requirePermission(permission);
    return (req, res, next) => {
        if (req.body?.[field] === undefined) return next();
        return checkPermission(req, res, next);
    };
}

/**
 * 超级管理员权限中间件
 */
const requireSuperAdmin = tagPermissionGuard(function requireSuperAdmin(req, res, next) {
    if (!req.user) {
        return res.status(401).json({ error: '未授权' });
    }

    if (!isSuperAdmin(req.user)) {
        return sendPermissionDenied(res, '需要超级管理员权限');
    }

    next();
}, { kind: 'root' });

function canAccessReplyAudit(user) {
    return hasPermission(user, 'reply-audit:view');
}

function canAccessQualityReview(user) {
    return hasPermission(user, 'quality-review:view');
}

function canManageQualityReview(user) {
    return hasPermission(user, 'quality-review:manage');
}

function canViewExternalApiInfo(user) {
    return hasPermission(user, 'external-api:view');
}

function canViewTokenUsage(user) {
    return hasPermission(user, 'token-usage:view');
}

function canAccessAiChat(user) {
    return hasPermission(user, 'ai:chat:use');
}

function canUseReplyFaq(user) {
    return hasPermission(user, 'reply-faq:use');
}

function canManageReplyFaq(user) {
    return hasPermission(user, 'reply-faq:manage');
}

const requireReplyAuditAccess = tagPermissionGuard(function requireReplyAuditAccess(req, res, next) {
    if (!req.user) {
        return res.status(401).json({ error: '未授权' });
    }

    if (!canAccessReplyAudit(req.user)) {
        return sendPermissionDenied(res);
    }

    next();
}, { kind: 'permission', permission: 'reply-audit:view' });

const requireQualityReviewAccess = tagPermissionGuard(function requireQualityReviewAccess(req, res, next) {
    if (!req.user) {
        return res.status(401).json({ error: '未授权' });
    }

    if (!canAccessQualityReview(req.user)) {
        return sendPermissionDenied(res);
    }

    next();
}, { kind: 'permission', permission: 'quality-review:view' });

const requireQualityReviewManage = tagPermissionGuard(function requireQualityReviewManage(req, res, next) {
    if (!req.user) {
        return res.status(401).json({ error: '未授权' });
    }

    if (!canManageQualityReview(req.user)) {
        return sendPermissionDenied(res);
    }

    next();
}, { kind: 'permission', permission: 'quality-review:manage' });

const requireExternalApiInfoView = tagPermissionGuard(function requireExternalApiInfoView(req, res, next) {
    if (!req.user) {
        return res.status(401).json({ error: '未授权' });
    }

    if (!canViewExternalApiInfo(req.user)) {
        return sendPermissionDenied(res);
    }

    next();
}, { kind: 'permission', permission: 'external-api:view' });

const requireTokenUsageView = tagPermissionGuard(function requireTokenUsageView(req, res, next) {
    if (!req.user) {
        return res.status(401).json({ error: '未授权' });
    }

    if (!canViewTokenUsage(req.user)) {
        return sendPermissionDenied(res);
    }

    next();
}, { kind: 'permission', permission: 'token-usage:view' });

const requireAiChatAccess = tagPermissionGuard(function requireAiChatAccess(req, res, next) {
    if (!req.user) {
        return res.status(401).json({ error: '未授权' });
    }

    if (!canAccessAiChat(req.user)) {
        return sendPermissionDenied(res);
    }

    next();
}, { kind: 'permission', permission: 'ai:chat:use' });

const requireReplyFaqUse = tagPermissionGuard(function requireReplyFaqUse(req, res, next) {
    if (!req.user) {
        return res.status(401).json({ error: '未授权' });
    }

    if (!canUseReplyFaq(req.user)) {
        return sendPermissionDenied(res);
    }

    next();
}, { kind: 'permission', permission: 'reply-faq:use' });

const requireReplyFaqManage = tagPermissionGuard(function requireReplyFaqManage(req, res, next) {
    if (!req.user) {
        return res.status(401).json({ error: '未授权' });
    }

    if (!canManageReplyFaq(req.user)) {
        return sendPermissionDenied(res);
    }

    next();
}, { kind: 'permission', permission: 'reply-faq:manage' });

module.exports = {
    PERMISSIONS,
    hasPermission,
    isSuperAdmin,
    canAccessReplyAudit,
    canAccessQualityReview,
    canManageQualityReview,
    canViewExternalApiInfo,
    canViewTokenUsage,
    canAccessAiChat,
    canUseReplyFaq,
    canManageReplyFaq,
    AUTH_PERMISSION_DENIED,
    sendPermissionDenied,
    requirePermission,
    requireBodyFieldPermission,
    requireSuperAdmin,
    requireReplyAuditAccess,
    requireQualityReviewAccess,
    requireQualityReviewManage,
    requireExternalApiInfoView,
    requireTokenUsageView,
    requireAiChatAccess,
    requireReplyFaqUse,
    requireReplyFaqManage,
};
