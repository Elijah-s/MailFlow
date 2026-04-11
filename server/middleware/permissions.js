/**
 * 权限控制模块
 * 定义权限常量和检查函数
 */

// 权限常量
const PERMISSIONS = {
    USER_MANAGE: 'user:manage',       // 用户增删改
    USER_VIEW: 'user:view',           // 用户列表查看
    AI_CONFIG_VIEW: 'ai:config:view',     // AI 配置查看（列表）
    AI_CONFIG_MANAGE: 'ai:config:manage', // AI 配置管理（编辑/详情/保存）
    // AI_CONFIG: 'ai:config',        //Deprecated: old constant, keeping for reference but not used in new logic
    SYSTEM_CONFIG: 'system:config',   // 系统设置
    EMAIL_ASSIGN: 'email:assign',     // 邮件指派
};

// 分组权限映射
const DEPARTMENT_PERMISSIONS = {
    operations: [
        PERMISSIONS.USER_VIEW,
        PERMISSIONS.SYSTEM_CONFIG,
        PERMISSIONS.AI_CONFIG_VIEW,  // 仅查看 AI 配置列表
    ],
    support: [
        PERMISSIONS.USER_VIEW,
        PERMISSIONS.AI_CONFIG_VIEW,    // 查看列表
        PERMISSIONS.AI_CONFIG_MANAGE,  // 管理详情
        PERMISSIONS.SYSTEM_CONFIG,
        PERMISSIONS.EMAIL_ASSIGN,
    ],
    agent: [
        PERMISSIONS.USER_VIEW,
    ],
};

/**
 * 检查用户是否具有指定权限
 * @param {Object} user - 用户对象 { role, department }
 * @param {string} permission - 权限常量
 * @returns {boolean}
 */
function hasPermission(user, permission) {
    if (!user) return false;

    // 超级管理员拥有所有权限
    if (user.role === 'superadmin') return true;

    // 兼容旧数据：admin 角色映射到 support 分组权限
    if (user.role === 'admin' && !user.department) {
        return DEPARTMENT_PERMISSIONS.support.includes(permission);
    }

    // 兼容旧数据：agent 角色映射到 agent 分组权限
    if (user.role === 'agent' && !user.department) {
        return DEPARTMENT_PERMISSIONS.agent.includes(permission);
    }

    // 根据分组检查权限
    const deptPermissions = DEPARTMENT_PERMISSIONS[user.department] || [];
    return deptPermissions.includes(permission);
}

/**
 * 检查用户是否为超级管理员
 * @param {Object} user
 * @returns {boolean}
 */
function isSuperAdmin(user) {
    return user?.role === 'superadmin';
}

/**
 * 检查用户是否可以配置 AI (Legacy helper, maps to MANAGE)
 * @param {Object} user
 * @returns {boolean}
 */
function canConfigureAI(user) {
    return hasPermission(user, PERMISSIONS.AI_CONFIG_MANAGE);
}

/**
 * 检查用户是否可以查看 AI 配置
 * @param {Object} user
 * @returns {boolean}
 */
function canViewAIConfig(user) {
    return hasPermission(user, PERMISSIONS.AI_CONFIG_VIEW);
}


/**
 * 检查用户是否可以指派邮件
 * @param {Object} user
 * @returns {boolean}
 */
function canAssignEmail(user) {
    return hasPermission(user, PERMISSIONS.EMAIL_ASSIGN);
}

/**
 * 检查用户是否可以管理用户
 * @param {Object} user
 * @returns {boolean}
 */
function canManageUsers(user) {
    return hasPermission(user, PERMISSIONS.USER_MANAGE);
}

/**
 * 检查用户是否可以配置系统设置
 * @param {Object} user
 * @returns {boolean}
 */
function canConfigureSystem(user) {
    return hasPermission(user, PERMISSIONS.SYSTEM_CONFIG);
}

/**
 * 权限检查中间件工厂
 * @param {string} permission - 需要的权限
 * @returns {Function} Express 中间件
 */
function requirePermission(permission) {
    return (req, res, next) => {
        if (!req.user) {
            return res.status(401).json({ error: '未授权' });
        }

        if (!hasPermission(req.user, permission)) {
            return res.status(403).json({ error: '权限不足' });
        }

        next();
    };
}

/**
 * 超级管理员权限中间件
 */
function requireSuperAdmin(req, res, next) {
    if (!req.user) {
        return res.status(401).json({ error: '未授权' });
    }

    if (!isSuperAdmin(req.user)) {
        return res.status(403).json({ error: '需要超级管理员权限' });
    }

    next();
}

module.exports = {
    PERMISSIONS,
    DEPARTMENT_PERMISSIONS,
    hasPermission,
    isSuperAdmin,
    canConfigureAI,
    canAssignEmail,
    canManageUsers,
    canConfigureSystem,
    requirePermission,
    requireSuperAdmin,
};
