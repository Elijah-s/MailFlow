/**
 * Audit logging utility for tracking security-relevant events
 */

const { AuditLog } = require('../models');

/**
 * Log an audit event
 * @param {Object} options - Audit log options
 * @param {string} options.action - Action type (login_success, login_failure, password_change, etc.)
 * @param {Object} options.req - Express request object (for IP, user agent)
 * @param {number} options.userId - User ID who performed the action (optional)
 * @param {string} options.username - Username (for anonymous actions like login attempts)
 * @param {Object} options.details - Additional details
 * @param {boolean} options.success - Whether action was successful (default: true)
 * @param {string} options.resource - Resource type affected (user, account, email, config)
 * @param {number} options.resourceId - ID of affected resource
 * @returns {Promise<AuditLog>}
 */
async function logAudit({
    action,
    req,
    userId = null,
    username = null,
    details = null,
    success = true,
    resource = null,
    resourceId = null,
}) {
    try {
        // Extract IP address (handle proxied requests)
        let ipAddress = null;
        if (req) {
            ipAddress = req.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
                req.headers['x-real-ip'] ||
                req.connection?.remoteAddress ||
                req.socket?.remoteAddress ||
                req.ip;
        }

        // Extract user agent
        const userAgent = req?.headers?.['user-agent']?.substring(0, 255) || null;

        // Get user ID from request if not provided
        if (userId === null && req?.user?.id) {
            userId = req.user.id;
        }

        const log = await AuditLog.create({
            action,
            userId,
            username,
            ipAddress,
            userAgent,
            details,
            success,
            resource,
            resourceId,
        });

        // Log to console for monitoring
        const status = success ? '✔' : '✖';
        const userInfo = username || (userId ? `user:${userId}` : 'anonymous');
        console.log(`[Audit] ${status} ${action} by ${userInfo} from ${ipAddress || 'unknown'}`);

        return log;
    } catch (error) {
        // Don't let audit logging failures break the main flow
        console.error('[Audit] Failed to log event:', error.message);
        return null;
    }
}

/**
 * Common audit action types
 */
const AuditActions = {
    // Authentication
    LOGIN_SUCCESS: 'login_success',
    LOGIN_FAILURE: 'login_failure',
    LOGOUT: 'logout',
    PASSWORD_CHANGE: 'password_change',
    PASSWORD_RESET: 'password_reset',

    // User management
    USER_CREATED: 'user_created',
    USER_UPDATED: 'user_updated',
    USER_DELETED: 'user_deleted',

    // Account management
    ACCOUNT_CREATED: 'account_created',
    ACCOUNT_UPDATED: 'account_updated',
    ACCOUNT_DELETED: 'account_deleted',
    ACCOUNT_TESTED: 'account_tested',

    // Configuration
    CONFIG_CHANGED: 'config_changed',
    AI_CONFIG_CHANGED: 'ai_config_changed',

    // Sync operations
    SYNC_TRIGGERED: 'sync_triggered',

    // Email operations
    EMAIL_REPLIED: 'email_replied',
    EMAIL_FORWARDED: 'email_forwarded',
    EMAIL_ASSIGNED: 'email_assigned',
    EMAIL_CLOSED: 'email_closed',
};

module.exports = {
    logAudit,
    AuditActions,
};
