const test = require('node:test');
const assert = require('node:assert/strict');

const {
    PERMISSIONS,
    hasPermission,
    requirePermission,
    canAccessReplyAudit,
    canAccessQualityReview,
    canManageQualityReview,
    canViewExternalApiInfo,
    canViewTokenUsage,
    canAccessAiChat,
    requireReplyAuditAccess,
    requireQualityReviewManage,
    requireExternalApiInfoView,
    requireTokenUsageView,
    requireAiChatAccess,
} = require('../middleware/permissions');

function withAuthorization(keys, overrides = {}) {
    return {
        id: overrides.id || 7,
        role: overrides.role || 'agent',
        department: overrides.department || null,
        username: overrides.username || 'user',
        displayName: overrides.displayName || 'User',
        authorization: {
            state: 'ready',
            isRoot: overrides.isRoot === true,
            group: overrides.group || null,
            position: overrides.position || null,
            effectivePermissionKeys: [...keys],
            sources: keys.map(key => ({ key, source: 'test' })),
            authorizationVersion: '1',
        },
    };
}

const users = {
    superadmin: withAuthorization([], { role: 'superadmin', isRoot: true }),
    support: withAuthorization([
        'personnel:view',
        'email:view',
        'email:write',
        'email:assign',
        'email:delete',
        'analytics:view',
        'analytics:manage',
        'analytics:prompt:manage',
        'reply-audit:view',
        'quality-review:view',
        'quality-review:manage',
        'ai:config:view',
        'ai:config:manage',
        'mail-account:manage',
        'mail-sync:manage',
        'ticket-category:manage',
        'announcement:manage',
        'notification:manage',
        'external-api:view',
        'external-api:manage',
        'token-usage:view',
        'reply-faq:use',
        'reply-faq:manage',
    ], { group: { kind: 'support' } }),
    operations: withAuthorization([
        'personnel:view',
        'email:view',
        'analytics:view',
        'analytics:manage',
        'analytics:prompt:manage',
        'ai:config:view',
        'mail-account:manage',
        'mail-sync:manage',
        'ticket-category:manage',
        'announcement:manage',
        'notification:manage',
        'external-api:view',
        'external-api:manage',
        'token-usage:view',
        'reply-faq:use',
    ], { group: { kind: 'operations' } }),
    agent: withAuthorization([
        'personnel:view',
        'email:view',
        'email:write',
        'email:delete',
        'analytics:view',
        'reply-faq:use',
    ], { group: { kind: 'customer_service' }, position: 'member' }),
    agentLead: withAuthorization([
        'personnel:view',
        'email:view',
        'email:write',
        'email:delete',
        'analytics:view',
        'quality-review:view',
        'external-api:view',
        'token-usage:view',
        'reply-faq:use',
    ], { group: { kind: 'customer_service' }, position: 'leader', username: 'lead_agent', displayName: 'Lead Agent' }),
    legacyShapedUser: { role: 'superadmin', department: 'support' },
};

const permissionDeniedPayload = { error: '权限不足', code: 'AUTH_PERMISSION_DENIED' };

function createResponse() {
    return {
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
}

test('permission matrix keeps superadmin unrestricted through authorization snapshot', () => {
    for (const permission of Object.values(PERMISSIONS)) {
        assert.equal(hasPermission(users.superadmin, permission), true, permission);
    }
    assert.equal(hasPermission(users.legacyShapedUser, PERMISSIONS.EMAIL_WRITE), false);
});

test('customer-service member can process emails but cannot manage runtime/system settings', () => {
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
    assert.equal(hasPermission(users.operations, PERMISSIONS.SYSTEM_CONFIG), true);
    assert.equal(hasPermission(users.operations, PERMISSIONS.MAIL_ACCOUNT_MANAGE), true);
    assert.equal(hasPermission(users.operations, PERMISSIONS.MAIL_SYNC_MANAGE), true);
    assert.equal(hasPermission(users.operations, PERMISSIONS.TICKET_CATEGORY_MANAGE), true);
    assert.equal(hasPermission(users.operations, PERMISSIONS.EXTERNAL_API_MANAGE), true);
    assert.equal(hasPermission(users.operations, PERMISSIONS.NOTIFICATION_MANAGE), true);
    assert.equal(hasPermission(users.operations, PERMISSIONS.EMAIL_WRITE), false);
    assert.equal(hasPermission(users.operations, PERMISSIONS.EMAIL_DELETE), false);
});

test('support keeps analytics, AI, assignment, and email processing permissions', () => {
    assert.equal(hasPermission(users.support, PERMISSIONS.SYSTEM_CONFIG), true);
    assert.equal(hasPermission(users.support, PERMISSIONS.MAIL_ACCOUNT_MANAGE), true);
    assert.equal(hasPermission(users.support, PERMISSIONS.MAIL_SYNC_MANAGE), true);
    assert.equal(hasPermission(users.support, PERMISSIONS.TICKET_CATEGORY_MANAGE), true);
    assert.equal(hasPermission(users.support, PERMISSIONS.EXTERNAL_API_MANAGE), true);
    assert.equal(hasPermission(users.support, PERMISSIONS.AI_CONFIG_MANAGE), true);
    assert.equal(hasPermission(users.support, PERMISSIONS.EMAIL_ASSIGN), true);
    assert.equal(hasPermission(users.support, PERMISSIONS.EMAIL_WRITE), true);
    assert.equal(hasPermission(users.support, PERMISSIONS.ANALYTICS_MANAGE), true);
    assert.equal(hasPermission(users.support, PERMISSIONS.NOTIFICATION_MANAGE), true);
});

test('specialized helpers use effective permission keys, not role or department', () => {
    assert.equal(canAccessReplyAudit(users.superadmin), true);
    assert.equal(canAccessReplyAudit(users.support), true);
    assert.equal(canAccessReplyAudit(users.operations), false);
    assert.equal(canAccessReplyAudit(users.agent), false);
    assert.equal(canAccessReplyAudit(users.legacyShapedUser), false);

    assert.equal(canAccessQualityReview(users.superadmin), true);
    assert.equal(canAccessQualityReview(users.support), true);
    assert.equal(canAccessQualityReview(users.operations), false);
    assert.equal(canAccessQualityReview(users.agent), false);
    assert.equal(canAccessQualityReview(users.agentLead), true);
    assert.equal(canManageQualityReview(users.agentLead), false);
    assert.equal(canManageQualityReview(users.support), true);
});

test('customer-service leader position does not grant broader department permissions', () => {
    assert.equal(hasPermission(users.agentLead, PERMISSIONS.SYSTEM_CONFIG), false);
    assert.equal(hasPermission(users.agentLead, PERMISSIONS.ANALYTICS_MANAGE), false);
    assert.equal(canViewExternalApiInfo(users.agentLead), true);
    assert.equal(canViewTokenUsage(users.agentLead), true);
    assert.equal(canViewExternalApiInfo(users.agent), false);
    assert.equal(canViewTokenUsage(users.agent), false);
    assert.equal(canViewExternalApiInfo(users.operations), true);
    assert.equal(canViewTokenUsage(users.operations), true);
});

test('AI chat access is root-only until policy grants it explicitly', () => {
    assert.equal(canAccessAiChat(users.superadmin), true);
    assert.equal(canAccessAiChat(users.support), false);
    assert.equal(canAccessAiChat(users.operations), false);
    assert.equal(canAccessAiChat(users.agent), false);
    assert.equal(canAccessAiChat(users.agentLead), false);
});

test('requirePermission returns 403 for missing permission', () => {
    const middleware = requirePermission(PERMISSIONS.SYSTEM_CONFIG);
    const req = { user: users.agent };
    const res = createResponse();
    let nextCalled = false;

    middleware(req, res, () => {
        nextCalled = true;
    });

    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.payload, permissionDeniedPayload);
});

test('requireAiChatAccess rejects non-root users', () => {
    const req = { user: users.support };
    const res = createResponse();
    let nextCalled = false;

    requireAiChatAccess(req, res, () => {
        nextCalled = true;
    });

    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.payload, permissionDeniedPayload);
});

test('requireReplyAuditAccess returns 403 for operations users', () => {
    const req = { user: users.operations };
    const res = createResponse();
    let nextCalled = false;

    requireReplyAuditAccess(req, res, () => {
        nextCalled = true;
    });

    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.payload, permissionDeniedPayload);
});

test('view-only dashboard middlewares allow configured leaders and reject regular members', () => {
    for (const middleware of [requireExternalApiInfoView, requireTokenUsageView]) {
        const leadReq = { user: users.agentLead };
        const leadRes = createResponse();
        let leadNextCalled = false;

        middleware(leadReq, leadRes, () => {
            leadNextCalled = true;
        });

        assert.equal(leadNextCalled, true);
        assert.equal(leadRes.statusCode, 200);

        const regularReq = { user: users.agent };
        const regularRes = createResponse();
        let regularNextCalled = false;

        middleware(regularReq, regularRes, () => {
            regularNextCalled = true;
        });

        assert.equal(regularNextCalled, false);
        assert.equal(regularRes.statusCode, 403);
        assert.deepEqual(regularRes.payload, permissionDeniedPayload);
    }
});

test('quality review manage middleware rejects leaders because they are view-only', () => {
    const req = { user: users.agentLead };
    const res = createResponse();
    let nextCalled = false;

    requireQualityReviewManage(req, res, () => {
        nextCalled = true;
    });

    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.payload, permissionDeniedPayload);
});
