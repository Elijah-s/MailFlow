const jwt = require('jsonwebtoken');
const { JWT_SECRET } = require('../middleware/auth');
const { User } = require('../models');
const authorizationService = require('../authorization/authorizationService');

const TOKEN_TYPE = 'scoped_access';
const DEFAULT_EXPIRES_IN = '5m';

const SCOPED_ACCESS_PURPOSES = Object.freeze({
    UPLOAD_WS: 'upload_ws',
    UPLOAD_FILE: 'upload_file',
    DOWNLOAD_FILE: 'download_file',
    SPAM_FILTER_STREAM: 'spam_filter_stream',
    REMOTE_IMAGE: 'remote_image',
    MAIL_INLINE_IMAGE: 'mail_inline_image',
});

function normalizeResource(value) {
    if (value === undefined || value === null || value === '') return null;
    return String(value);
}

function issueScopedAccessToken(user, { purpose, resource = null, expiresIn = DEFAULT_EXPIRES_IN } = {}) {
    if (!user?.id) throw new Error('user is required');
    if (!Object.values(SCOPED_ACCESS_PURPOSES).includes(purpose)) {
        throw new Error('invalid scoped access purpose');
    }

    return jwt.sign({
        tokenType: TOKEN_TYPE,
        purpose,
        resource: normalizeResource(resource),
        userId: user.id,
        id: user.id,
        username: user.username,
    }, JWT_SECRET, { algorithm: 'HS256', expiresIn });
}

async function authenticateScopedAccessToken(token, { purpose, resource = null } = {}) {
    if (!token) {
        throw Object.assign(new Error('missing scoped access token'), { status: 401 });
    }

    let decoded;
    try {
        decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
    } catch (error) {
        throw Object.assign(new Error(error.name === 'TokenExpiredError' ? 'scoped access token expired' : 'invalid scoped access token'), { status: 401 });
    }

    if (decoded.tokenType !== TOKEN_TYPE || decoded.purpose !== purpose) {
        throw Object.assign(new Error('scoped access token purpose mismatch'), { status: 403 });
    }

    const expectedResource = normalizeResource(resource);
    if (expectedResource && decoded.resource !== expectedResource) {
        throw Object.assign(new Error('scoped access token resource mismatch'), { status: 403 });
    }

    const userId = decoded.userId || decoded.id;
    const freshUser = await User.findByPk(userId, {
        attributes: ['id', 'username', 'displayName', 'role', 'department', 'employeeId', 'isActive'],
    });

    if (!freshUser) {
        throw Object.assign(new Error('scoped access token user no longer exists'), { status: 401 });
    }
    if (freshUser.isActive === false) {
        throw Object.assign(new Error('scoped access token user is inactive'), { status: 401 });
    }

    let authorization;
    try {
        authorization = await authorizationService.getAuthorizationSnapshot(freshUser.id, { user: freshUser });
    } catch (error) {
        const wrapped = new Error(`scoped access authorization unavailable: ${error.message}`);
        wrapped.status = 503;
        wrapped.cause = error;
        throw wrapped;
    }

    if (!authorization || authorization.state !== 'ready') {
        throw Object.assign(new Error('scoped access token user authorization is unavailable'), { status: 403 });
    }

    return {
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
}

module.exports = {
    SCOPED_ACCESS_PURPOSES,
    TOKEN_TYPE,
    DEFAULT_EXPIRES_IN,
    issueScopedAccessToken,
    authenticateScopedAccessToken,
};
