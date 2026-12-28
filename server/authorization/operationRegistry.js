const { getPermissionCatalogByKey } = require('./permissionCatalog');

const PRINCIPAL_TYPES = Object.freeze({
    PUBLIC: 'public',
    INTERNAL: 'internal',
    ACTIVE_USER: 'active_user',
    EXTERNAL_API_KEY: 'external_api_key',
    ROOT: 'root',
    SYSTEM: 'system',
});

const OPERATION_GROUPS = Object.freeze([
    group(PRINCIPAL_TYPES.PUBLIC, { rationale: 'Stable data-free JSON response for unmatched requests.' }, [
        'http.not-found',
    ]),
    group(PRINCIPAL_TYPES.PUBLIC, { rationale: 'Sanitized post-operation error response; it does not authorize business access.' }, [
        'http.error',
    ]),
    group(PRINCIPAL_TYPES.INTERNAL, { rationale: 'Runtime health/readiness endpoints; production exposure is controlled by gateway/host policy.' }, [
        'runtime.health',
        'runtime.ready',
    ]),
    group(PRINCIPAL_TYPES.PUBLIC, { rationale: 'Public authentication entry point; does not expose business data.' }, [
        'auth.post.login',
    ]),
    group(PRINCIPAL_TYPES.ACTIVE_USER, { rationale: 'Current active user self-service or non-secret session metadata.' }, [
        'auth.post.logout',
        'auth.get.me',
        'auth.post.scoped-token',
        'auth.put.profile',
        'auth.post.avatar',
        'api.get.announcement',
        'personnel-authorization.get.permissions.catalog',
    ]),
    group(PRINCIPAL_TYPES.PUBLIC, { rationale: 'Public avatar file access is restricted to the avatar storage branch.' }, [
        'upload.get.uploads.avatars.by-filename',
    ]),
    group(PRINCIPAL_TYPES.EXTERNAL_API_KEY, { rationale: 'External dispute email-check API uses API-key principal, rate limiting, and audit, not employee RBAC.' }, [
        'external.get.email-check',
    ]),

    permission('personnel:view', [
        'users.get.root',
        'users.get.by-id',
        'api.get.agents',
        'api.get.handlers',
    ]),
    root('personnel:account:manage', [
        'users.post.root',
        'users.put.by-id',
        'users.delete.by-id',
        'users.post.by-id.reset-password',
        'users.post.merge',
    ]),
    root('personnel:effective-access:view', [
        'personnel-authorization.get.users.by-id.effective-permissions',
    ]),
    root('personnel:audit:view', [
        'personnel-authorization.get.personnel-authorization-audit',
    ]),
    root('personnel:membership:manage', [
        'personnel-authorization.put.users.by-id.group-membership',
    ]),
    rootAny([
        'personnel:policy:manage',
        'personnel:membership:manage',
        'personnel:account:manage',
        'personnel:effective-access:view',
    ], [
        'personnel-authorization.get.personnel-groups',
        'personnel-authorization.get.personnel-groups.by-id',
    ]),
    rootAny([
        'personnel:policy:manage',
        'personnel:membership:manage',
        'personnel:account:manage',
    ], [
        'personnel-authorization.get.personnel-groups.members',
        'personnel-authorization.get.personnel-groups.by-id.members',
    ]),
    rootAny([
        'personnel:membership:manage',
        'personnel:account:manage',
        'personnel:effective-access:view',
    ], [
        'personnel-authorization.get.users.additional-support-access',
    ]),
    root('personnel:membership:manage', [
        'personnel-authorization.put.users.by-id.additional-support-access',
        'personnel-authorization.put.users.by-id.email-assignment',
    ]),
    root('personnel:policy:manage', [
        'personnel-authorization.post.personnel-groups',
        'personnel-authorization.patch.personnel-groups.by-id',
        'personnel-authorization.delete.personnel-groups.by-id',
        'personnel-authorization.put.personnel-groups.by-id.permissions',
        'personnel-authorization.put.personnel-groups.by-id.default',
        'personnel-authorization.put.users.by-id.permission-overrides.by-permissionKey',
    ]),

    permission('email:view', [
        'tickets.get.categories',
        'tickets.get.tickets',
        'tickets.get.emails.by-emailId.tickets',
        'tickets.get.tickets.by-id',
        'api.get.emails.search',
        'api.get.emails.my-tasks',
        'api.get.emails.my-processed',
        'api.get.emails',
        'api.get.emails.by-id.thread',
        'api.get.emails.by-id.sender-note',
        'api.get.emails.by-id',
        'api.get.emails.by-id.same-sender',
        'api.post.emails.by-id.remote-image-token',
        'api.get.emails.by-id.remote-image',
        'api.post.emails.by-id.inline-image-token',
        'api.get.accounts',
        'upload.post.uploads.by-filename.access-token',
        'upload.post.download.by-filename.access-token',
        'upload.get.download.by-filename',
        'upload.get.uploads.mail-inline.by-refId',
        'upload.get.uploads.by-filename',
    ]),
    permission('email:write', [
        'tickets.post.tickets',
        'tickets.patch.tickets.by-id',
        'api.put.emails.by-id.sender-note',
        'api.post.emails.by-id.fetch-attachments',
        'api.post.emails.by-id.sync-to-tickets',
        'api.patch.emails.by-id',
        'api.post.emails.by-id.close',
        'api.post.emails.mark-all-read',
        'api.post.emails.by-id.reply',
        'api.get.addresses.search',
        'api.post.emails.by-id.forward',
        'upload.post.upload.image.raw',
        'upload.post.upload.attachment.raw',
        'upload.post.upload.image',
        'upload.post.upload.attachments',
    ]),
    permission('email:compose', [
        'api.post.emails.compose',
        'ai.post.ai.compose-polish-stream',
    ]),
    permission('email:assign', [
        'api.post.emails.by-id.assign',
    ]),
    permission('email:delete', [
        'api.delete.emails.by-id',
    ]),

    permission('analytics:view', [
        'tickets.get.statistics.tickets',
        'tickets.get.statistics.overview',
        'tickets.get.statistics.conversations',
        'tickets.get.statistics.conversations.incomplete',
        'tickets.get.statistics.agents.summary',
        'tickets.get.statistics.agents.export',
        'tickets.get.statistics.agents.by-userId.detail',
        'analytics.get.accounts',
        'analytics.get.weekly-report',
        'analytics.get.custom-prompt',
        'analytics.get.default-prompt',
        'analytics.get.export',
        'analytics.get.saved-report',
        'analytics.get.share.by-token',
        'analytics.get.reports',
        'analytics.get.report.by-id',
    ]),
    permission('analytics:manage', [
        'analytics.post.generate-analysis',
        'analytics.post.save-report',
        'analytics.put.report.by-id',
        'analytics.delete.report.by-id',
        'analytics.post.report.by-id.share',
        'analytics.delete.report.by-id.share',
    ]),
    root('personnel:policy:manage', [
        'analytics.get.scopes',
        'analytics.put.scopes.group.by-groupId',
        'analytics.put.scopes.user.by-userId',
    ]),
    permission('analytics:prompt:manage', [
        'analytics.post.custom-prompt',
    ]),
    permission('reply-audit:view', [
        'reply-audit.get.summary',
        'reply-audit.get.messages',
    ]),

    permission('quality-review:view', [
        'quality-review.get.quality-review.reviewers',
        'quality-review.get.quality-review.handlers',
        'quality-review.get.quality-review.overview',
        'quality-review.get.quality-review.case-summary',
        'quality-review.get.quality-review.cases',
        'quality-review.get.quality-review.stats',
        'quality-review.get.quality-review.stats.export',
        'quality-review.get.quality-review.cases.by-id',
        'quality-review.get.quality-review.candidates',
        'quality-review.get.quality-review.batches',
    ]),
    permission('quality-review:manage', [
        'quality-review.post.quality-review.cases.bulk-claim',
        'quality-review.post.quality-review.cases.claim-next',
        'quality-review.patch.quality-review.cases.by-id',
        'quality-review.post.quality-review.cases.by-id.claim',
        'quality-review.post.quality-review.batches.manual',
        'quality-review.post.quality-review.batches.random',
        'quality-review.post.quality-review.batches.category',
    ]),
    permission('token-usage:view', [
        'token-usage.get.summary',
    ]),
    permission('dispute:view', [
        'api.get.dispute-logs',
        'api.get.dispute-logs.stats',
    ]),
    permission('dispute:query', [
        'api.post.dispute-check',
    ]),

    permission('ai:assist:use', [
        'ai.get.ai.models',
        'ai.post.translate',
        'ai.post.translate.jobs',
        'ai.get.translate.jobs.by-jobId',
        'ai.get.translate.jobs.by-email.by-emailId',
        'ai.get.translate.cache.by-emailId',
        'ai.post.polish',
        'ai.post.ai.smart-polish',
        'ai.post.ai.smart-polish-stream',
        'ai.post.thread-summaries',
    ]),
    permission('ai:chat:use', [
        'ai.post.chat',
        'ai.post.chat.stream',
        'ai.get.chat.tools',
    ]),
    permission('ai:config:view', [
        'ai.get.ai-config',
        'ai.get.ai.spam-logs',
    ]),
    permission('ai:config:manage', [
        'ai.post.ai-config',
        'ai.post.test-provider',
        'ai.post.provider-models',
        'ai.post.ai.provider-models',
        'ai.post.ai.run-spam-filter',
        'ai.get.ai.run-spam-filter-stream',
    ]),

    permission('mail-account:manage', [
        'api.post.accounts',
        'api.put.accounts.by-id',
        'api.post.accounts.test',
        'api.delete.accounts.by-id',
    ]),
    permission('mail-sync:manage', [
        'api.get.imap-idle.status',
        'sync.post.sync',
        'sync.post.sync.run',
        'sync.get.sync.status',
    ]),
    permission('ticket-category:manage', [
        'tickets.post.categories',
    ]),
    permission('announcement:manage', [
        'api.put.announcement',
    ]),
    permission('notification:manage', [
        'bot-notification.get.config',
        'bot-notification.put.config',
        'bot-notification.get.settings',
        'bot-notification.put.settings',
        'bot-notification.get.robots',
        'bot-notification.post.robots',
        'bot-notification.get.robots.by-id',
        'bot-notification.put.robots.by-id',
        'bot-notification.delete.robots.by-id',
        'bot-notification.post.robots.by-id.test',
        'bot-notification.get.robots.by-id.tests.by-requestId',
        'bot-notification.post.preview',
        'bot-notification.post.test',
        'bot-notification.get.business-lines',
        'bot-notification.get.deliveries',
    ]),
    permission('external-api:view', [
        'api.get.external-api-keys',
        'api.get.external-api-logs',
    ]),
    permission('external-api:manage', [
        'api.post.external-api-keys',
        'api.delete.external-api-keys.by-id',
        'api.delete.external-api-logs',
    ]),
    permission('reply-faq:use', [
        'reply-faq.get.reply-faqs.available',
    ]),
    permission('reply-faq:manage', [
        'reply-faq.get.reply-faqs.manage',
        'reply-faq.post.reply-faqs.manage',
        'reply-faq.post.reply-faqs.manage.copy',
        'reply-faq.patch.reply-faqs.manage.by-id',
        'reply-faq.delete.reply-faqs.manage.by-id',
        'reply-faq.get.reply-faqs.manage.by-id.revisions',
        'reply-faq.post.reply-faqs.manage.by-id.revisions.by-revision.rollback',
    ]),
    permission('knowledge:chat:use', [
        'knowledge-qa.post.emails.by-emailId.ask',
        'knowledge-qa.post.messages.by-id.feedback',
        'knowledge-qa.get.emails.by-emailId.messages',
        'knowledge-qa.delete.emails.by-emailId.messages',
        'knowledge-qa.get.images',
    ]),
    root('knowledge:chat:use', [
        'ai-reply.get.emails.by-id.reply-suggestion',
        'ai-reply.post.emails.by-id.reply-suggestion.generate',
        'ai-reply.post.reply-suggestions.by-id.insert',
        'ai-reply.post.reply-suggestions.by-id.reject',
        'ai-reply.post.reply-suggestions.by-id.regenerate',
    ]),
    root('knowledge:config:manage', [
        'knowledge-qa.get.config.mailboxes', 'knowledge-qa.get.config.knowledge-bases',
        'knowledge-qa.put.config.mailboxes.by-accountId',
        'knowledge-admin.get.knowledge-bases', 'knowledge-admin.get.documents', 'knowledge-admin.get.documents.content',
        'knowledge-admin.post.drafts', 'knowledge-admin.post.drafts.file', 'knowledge-admin.post.drafts.new-topic',
        'knowledge-admin.get.drafts.by-id', 'knowledge-admin.post.drafts.by-id.publish',
        'knowledge-admin.post.drafts.by-id.discard', 'knowledge-admin.get.revisions',
        'knowledge-admin.post.revisions.by-id.rollback',
        'knowledge-admin.get.gaps', 'knowledge-admin.post.gaps.regroup',
        'knowledge-admin.post.gaps.by-id.ignore', 'knowledge-admin.post.gaps.by-id.resolve',
        'knowledge-admin.post.gaps.by-id.reopen', 'knowledge-admin.post.gaps.by-id.link-revision',
        'ai-reply.get.ai-reply.overview', 'ai-reply.get.ai-reply.settings', 'ai-reply.put.ai-reply.settings',
    ]),
]);

function group(principalType, options, ids) {
    return Object.freeze({
        principalType,
        permissionKey: options.permissionKey || null,
        anyPermissionKeys: Object.freeze(options.anyPermissionKeys ? [...options.anyPermissionKeys] : []),
        rootOnly: Boolean(options.rootOnly),
        rationale: options.rationale || null,
        ids: Object.freeze([...ids]),
    });
}

function permission(permissionKey, ids) {
    return group(PRINCIPAL_TYPES.ACTIVE_USER, { permissionKey }, ids);
}

function root(permissionKey, ids) {
    return group(PRINCIPAL_TYPES.ROOT, { permissionKey, rootOnly: true }, ids);
}

function rootAny(permissionKeys, ids) {
    return group(PRINCIPAL_TYPES.ROOT, { anyPermissionKeys: permissionKeys, rootOnly: true }, ids);
}

function getOperationRegistry() {
    return OPERATION_GROUPS.flatMap(item => item.ids.map(id => Object.freeze({
        id,
        principalType: item.principalType,
        permissionKey: item.permissionKey,
        anyPermissionKeys: item.anyPermissionKeys,
        rootOnly: item.rootOnly,
        rationale: item.rationale,
    })));
}

function getOperationById(id) {
    return getOperationRegistry().find(item => item.id === id) || null;
}

function validateOperationRegistry(registry = getOperationRegistry()) {
    const errors = [];
    const ids = new Set();
    const catalog = getPermissionCatalogByKey();

    for (const item of registry) {
        if (ids.has(item.id)) {
            errors.push(`Duplicate operation id: ${item.id}`);
        }
        ids.add(item.id);

        if (!Object.values(PRINCIPAL_TYPES).includes(item.principalType)) {
            errors.push(`Unknown principal type on ${item.id}: ${item.principalType}`);
        }

        if (item.permissionKey && !catalog.has(item.permissionKey)) {
            errors.push(`Unknown permission key on ${item.id}: ${item.permissionKey}`);
        }
        for (const permissionKey of item.anyPermissionKeys || []) {
            if (!catalog.has(permissionKey)) {
                errors.push(`Unknown any-permission key on ${item.id}: ${permissionKey}`);
            }
        }

        if (!item.permissionKey && !(item.anyPermissionKeys || []).length && !item.rootOnly && !item.rationale) {
            errors.push(`Operation ${item.id} requires permission, root boundary, or rationale`);
        }

        if (item.rootOnly && item.principalType !== PRINCIPAL_TYPES.ROOT) {
            errors.push(`Root-only operation must use root principal: ${item.id}`);
        }
    }

    if (errors.length > 0) {
        const error = new Error(`Operation registry validation failed: ${errors.join('; ')}`);
        error.code = 'OPERATION_REGISTRY_INVALID';
        error.details = errors;
        throw error;
    }

    return true;
}

module.exports = {
    getOperationRegistry,
    getOperationById,
    validateOperationRegistry,
};
