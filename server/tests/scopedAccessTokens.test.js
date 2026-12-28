const test = require('node:test');
const assert = require('node:assert/strict');

const {
    SCOPED_ACCESS_PURPOSES,
    issueScopedAccessToken,
    authenticateScopedAccessToken,
} = require('../services/scopedAccessTokens');
const { User } = require('../models');
const authorizationService = require('../authorization/authorizationService');

const originalFindByPk = User.findByPk;
const originalGetAuthorizationSnapshot = authorizationService.getAuthorizationSnapshot;

test.afterEach(() => {
    User.findByPk = originalFindByPk;
    authorizationService.getAuthorizationSnapshot = originalGetAuthorizationSnapshot;
});

function mockUser() {
    User.findByPk = async () => ({
        id: 7,
        username: 'admin@example.com',
        displayName: '管理员',
        role: 'admin',
        department: 'operations',
        employeeId: 'E007',
    });
    authorizationService.getAuthorizationSnapshot = async userId => ({
        state: 'ready',
        userId,
        isRoot: false,
        group: { id: '1', key: 'support', kind: 'support', name: 'Support' },
        position: null,
        effectivePermissionKeys: ['email:view', 'email:write'],
        sources: [{ key: 'email:write', source: 'test' }],
        authorizationVersion: '1',
    });
}

test('scoped access token authenticates with matching purpose and resource', async () => {
    mockUser();
    const token = issueScopedAccessToken(
        { id: 7, username: 'admin@example.com' },
        { purpose: SCOPED_ACCESS_PURPOSES.UPLOAD_FILE, resource: 'image.png' }
    );

    const user = await authenticateScopedAccessToken(token, {
        purpose: SCOPED_ACCESS_PURPOSES.UPLOAD_FILE,
        resource: 'image.png',
    });

    assert.equal(user.id, 7);
    assert.equal(user.role, 'admin');
    assert.equal(user.department, 'operations');
    assert.equal(user.authorization.state, 'ready');
    assert.equal(user.authorization.effectivePermissionKeys.includes('email:write'), true);
});

test('scoped access token rejects purpose mismatch', async () => {
    mockUser();
    const token = issueScopedAccessToken(
        { id: 7, username: 'admin@example.com' },
        { purpose: SCOPED_ACCESS_PURPOSES.UPLOAD_WS }
    );

    await assert.rejects(
        () => authenticateScopedAccessToken(token, { purpose: SCOPED_ACCESS_PURPOSES.SPAM_FILTER_STREAM }),
        (error) => error.status === 403 && /purpose mismatch/.test(error.message)
    );
});

test('scoped access token rejects resource mismatch', async () => {
    mockUser();
    const token = issueScopedAccessToken(
        { id: 7, username: 'admin@example.com' },
        { purpose: SCOPED_ACCESS_PURPOSES.UPLOAD_FILE, resource: 'image.png' }
    );

    await assert.rejects(
        () => authenticateScopedAccessToken(token, {
            purpose: SCOPED_ACCESS_PURPOSES.UPLOAD_FILE,
            resource: 'other.png',
        }),
        (error) => error.status === 403 && /resource mismatch/.test(error.message)
    );
});

test('upload scoped token cannot be reused by the download endpoint', async () => {
    mockUser();
    const token = issueScopedAccessToken(
        { id: 7, username: 'admin@example.com' },
        { purpose: SCOPED_ACCESS_PURPOSES.UPLOAD_FILE, resource: 'image.png' }
    );

    await assert.rejects(
        () => authenticateScopedAccessToken(token, {
            purpose: SCOPED_ACCESS_PURPOSES.DOWNLOAD_FILE,
            resource: 'image.png',
        }),
        error => error.status === 403 && /purpose mismatch/.test(error.message)
    );
});

test('scoped access token fails closed when user no longer exists', async () => {
    User.findByPk = async () => null;
    const token = issueScopedAccessToken(
        { id: 7, username: 'admin@example.com' },
        { purpose: SCOPED_ACCESS_PURPOSES.UPLOAD_WS }
    );

    await assert.rejects(
        () => authenticateScopedAccessToken(token, { purpose: SCOPED_ACCESS_PURPOSES.UPLOAD_WS }),
        (error) => error.status === 401 && /user no longer exists/.test(error.message)
    );
});

test('scoped access token rejects an inactive user', async () => {
    User.findByPk = async () => ({
        id: 7,
        username: 'admin@example.com',
        displayName: '管理员',
        role: 'admin',
        department: 'operations',
        employeeId: 'E007',
        isActive: false,
    });
    const token = issueScopedAccessToken(
        { id: 7, username: 'admin@example.com' },
        { purpose: SCOPED_ACCESS_PURPOSES.UPLOAD_WS }
    );

    await assert.rejects(
        () => authenticateScopedAccessToken(token, { purpose: SCOPED_ACCESS_PURPOSES.UPLOAD_WS }),
        (error) => error.status === 401 && /inactive/.test(error.message)
    );
});

test('scoped access token fails closed when authorization snapshot is unavailable', async () => {
    mockUser();
    authorizationService.getAuthorizationSnapshot = async () => {
        throw new Error('authz unavailable');
    };
    const token = issueScopedAccessToken(
        { id: 7, username: 'admin@example.com' },
        { purpose: SCOPED_ACCESS_PURPOSES.UPLOAD_WS }
    );

    await assert.rejects(
        () => authenticateScopedAccessToken(token, { purpose: SCOPED_ACCESS_PURPOSES.UPLOAD_WS }),
        (error) => error.status === 503 && /authorization unavailable/.test(error.message)
    );
});

test('scoped access token fails closed for denied authorization snapshots', async () => {
    mockUser();
    authorizationService.getAuthorizationSnapshot = async () => ({
        state: 'denied',
        effectivePermissionKeys: [],
    });
    const token = issueScopedAccessToken(
        { id: 7, username: 'admin@example.com' },
        { purpose: SCOPED_ACCESS_PURPOSES.UPLOAD_WS }
    );

    await assert.rejects(
        () => authenticateScopedAccessToken(token, { purpose: SCOPED_ACCESS_PURPOSES.UPLOAD_WS }),
        (error) => error.status === 403 && /authorization is unavailable/.test(error.message)
    );
});
