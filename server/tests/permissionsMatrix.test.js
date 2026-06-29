const test = require('node:test');
const assert = require('node:assert/strict');

const {
    PERMISSIONS,
    hasPermission,
    requirePermission,
    canAccessReplyAudit,
    canAccessQualityReview,
    requireReplyAuditAccess,
} = require('../middleware/permissions');

const users = {
    superadmin: { role: 'superadmin', department: null },
    support: { role: 'agent', department: 'support' },
    operations: { role: 'agent', department: 'operations' },
    agent: { role: 'agent', department: 'agent' },
    legacyAdmin: { role: 'admin', department: null },
};

test('permission matrix keeps superadmin unrestricted', () => {
    for (const permission of Object.values(PERMISSIONS)) {
        assert.equal(hasPermission(users.superadmin, permission), true, permission);
    }
});

test('agent can process assigned emails but cannot manage runtime/system settings', () => {
    assert.equal(hasPermission(users.agent, PERMISSIONS.EMAIL_WRITE), true);
    assert.equal(hasPermission(users.agent, PERMISSIONS.EMAIL_DELETE), true);
    assert.equal(hasPermission(users.agent, PERMISSIONS.SYSTEM_CONFIG), false);
    assert.equal(hasPermission(users.agent, PERMISSIONS.ANNOUNCEMENT_MANAGE), false);
    assert.equal(hasPermission(users.agent, PERMISSIONS.ANALYTICS_MANAGE), false);
    assert.equal(hasPermission(users.agent, PERMISSIONS.RUNTIME_CONFIG_MANAGE), false);
});

test('operations can manage announcements and analytics but cannot process customer emails', () => {
    assert.equal(hasPermission(users.operations, PERMISSIONS.ANNOUNCEMENT_MANAGE), true);
    assert.equal(hasPermission(users.operations, PERMISSIONS.ANALYTICS_MANAGE), true);
    assert.equal(hasPermission(users.operations, PERMISSIONS.EMAIL_WRITE), false);
    assert.equal(hasPermission(users.operations, PERMISSIONS.EMAIL_DELETE), false);
});

test('support keeps system, analytics, AI, assignment, and email processing permissions', () => {
    assert.equal(hasPermission(users.support, PERMISSIONS.SYSTEM_CONFIG), true);
    assert.equal(hasPermission(users.support, PERMISSIONS.AI_CONFIG_MANAGE), true);
    assert.equal(hasPermission(users.support, PERMISSIONS.EMAIL_ASSIGN), true);
    assert.equal(hasPermission(users.support, PERMISSIONS.EMAIL_WRITE), true);
    assert.equal(hasPermission(users.support, PERMISSIONS.ANALYTICS_MANAGE), true);
});

test('legacy admin without department maps to support permissions', () => {
    assert.equal(hasPermission(users.legacyAdmin, PERMISSIONS.EMAIL_ASSIGN), true);
    assert.equal(hasPermission(users.legacyAdmin, PERMISSIONS.ANNOUNCEMENT_MANAGE), true);
    assert.equal(hasPermission(users.legacyAdmin, PERMISSIONS.USER_MANAGE), false);
});

test('reply audit access is limited to superadmin and support department', () => {
    assert.equal(canAccessReplyAudit(users.superadmin), true);
    assert.equal(canAccessReplyAudit(users.support), true);
    assert.equal(canAccessReplyAudit(users.operations), false);
    assert.equal(canAccessReplyAudit(users.agent), false);
    assert.equal(canAccessReplyAudit(users.legacyAdmin), false);
});

test('quality review access is limited to superadmin and support department', () => {
    assert.equal(canAccessQualityReview(users.superadmin), true);
    assert.equal(canAccessQualityReview(users.support), true);
    assert.equal(canAccessQualityReview(users.operations), false);
    assert.equal(canAccessQualityReview(users.agent), false);
    assert.equal(canAccessQualityReview(users.legacyAdmin), false);
});

test('requirePermission returns 403 for missing permission', () => {
    const middleware = requirePermission(PERMISSIONS.SYSTEM_CONFIG);
    const req = { user: users.agent };
    const res = {
        statusCode: 200,
        payload: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.payload = payload;
            return this;
        },
    };
    let nextCalled = false;

    middleware(req, res, () => {
        nextCalled = true;
    });

    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.payload, { error: '权限不足' });
});

test('requireReplyAuditAccess returns 403 for operations users', () => {
    const req = { user: users.operations };
    const res = {
        statusCode: 200,
        payload: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.payload = payload;
            return this;
        },
    };
    let nextCalled = false;

    requireReplyAuditAccess(req, res, () => {
        nextCalled = true;
    });

    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.payload, { error: '权限不足' });
});
