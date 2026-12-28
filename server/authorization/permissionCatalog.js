const GROUP_KINDS = Object.freeze({
    CUSTOMER_SERVICE: 'customer_service',
    SUPPORT: 'support',
    OPERATIONS: 'operations',
});

const TIERS = Object.freeze({
    BASE: 'base',
    LEADER_EXTRA: 'leader_extra',
});

const KIND_KEYS = Object.freeze({
    [GROUP_KINDS.CUSTOMER_SERVICE]: 'customerService',
    [GROUP_KINDS.SUPPORT]: 'support',
    [GROUP_KINDS.OPERATIONS]: 'operations',
});

const PERMISSION_CATALOG = Object.freeze([
    permission('personnel:view', 'Personnel view', 'View ordinary personnel directory and group fields.', 'personnel', 'personal-data view', [], ['CS', 'SUP', 'OPS'], ['M', 'S', 'O']),
    permission('personnel:effective-access:view', 'Effective access view', 'View computed grants and sources.', 'personnel', 'sensitive view', ['personnel:view'], ['ROOT'], []),
    permission('personnel:audit:view', 'Personnel audit view', 'View authorization and lifecycle audit history.', 'personnel', 'sensitive view', ['personnel:view'], ['ROOT'], []),
    permission('personnel:account:manage', 'Personnel account manage', 'Manage account lifecycle, root transitions, and resets.', 'personnel', 'destructive', ['personnel:view'], ['ROOT'], []),
    permission('personnel:membership:manage', 'Personnel membership manage', 'Move personnel between groups and change customer-service position.', 'personnel', 'privilege change', ['personnel:view'], ['ROOT'], []),
    permission('personnel:policy:manage', 'Personnel policy manage', 'Manage groups, default group, and grants.', 'personnel', 'privilege administration', ['personnel:view'], ['ROOT'], []),
    permission('email:view', 'Email view', 'Read mail, threads, tickets, notes, categories, and protected files.', 'email', 'customer-data view', [], ['CS', 'SUP', 'OPS'], ['M', 'S', 'O']),
    permission('email:write', 'Email write', 'Operate mail/ticket workflow, uploads, replies, and forwards.', 'email', 'external side effect', ['email:view'], ['CS', 'SUP'], ['M', 'S']),
    permission('email:compose', 'Email compose', 'Compose and proactively send new outbound emails.', 'email', 'external side effect', ['email:view', 'email:write'], ['SUP'], ['S']),
    permission('email:assign', 'Email assign', 'Assign and reassign mail or tickets.', 'email', 'workflow manage', ['email:view'], ['CS', 'SUP'], ['S']),
    permission('email:delete', 'Email delete', 'Delete local managed email.', 'email', 'destructive', ['email:view'], ['CS', 'SUP'], ['M', 'S']),
    permission('analytics:view', 'Analytics view', 'View and export operational analytics and reports.', 'analytics', 'sensitive view', [], ['CS', 'SUP', 'OPS'], ['M', 'S', 'O']),
    permission('analytics:manage', 'Analytics manage', 'Generate AI analysis and mutate saved reports.', 'analytics', 'AI cost/manage', ['analytics:view'], ['SUP', 'OPS'], ['S', 'O']),
    permission('analytics:prompt:manage', 'Analytics prompt manage', 'Manage per-account analytics prompt configuration.', 'analytics', 'configuration', ['analytics:view'], ['SUP', 'OPS'], ['S', 'O']),
    permission('reply-audit:view', 'Reply audit view', 'View reply audit summary and detail.', 'analytics', 'sensitive view', ['analytics:view'], ['SUP'], ['S']),
    permission('quality-review:view', 'Quality review view', 'View quality queues, cases, stats, and exports.', 'quality', 'sensitive view', ['email:view'], ['CS', 'SUP'], ['L', 'S']),
    permission('quality-review:manage', 'Quality review manage', 'Claim, create, and save quality-review work.', 'quality', 'workflow manage', ['quality-review:view'], ['SUP'], ['S']),
    permission('token-usage:view', 'Token usage view', 'View global AI token and cost usage.', 'analytics', 'sensitive view', ['analytics:view'], ['CS', 'SUP', 'OPS'], ['L', 'S', 'O']),
    permission('dispute:view', 'Dispute view', 'View dispute logs, status, and aggregates.', 'dispute', 'sensitive view', ['analytics:view'], ['CS', 'SUP', 'OPS'], ['M', 'S', 'O']),
    permission('dispute:query', 'Dispute query', 'Submit manual external dispute lookups.', 'dispute', 'external side effect', ['dispute:view'], ['CS', 'SUP', 'OPS'], ['M', 'S', 'O']),
    permission('ai:assist:use', 'AI assist use', 'Use translation, polish, summary, and model assistance.', 'ai', 'AI cost/operate', ['email:view'], ['CS', 'SUP', 'OPS'], ['M', 'S', 'O']),
    permission('ai:chat:use', 'AI Chat use', 'Use AI Chat and database-backed tools.', 'ai', 'high-risk query', ['analytics:view'], ['SUP'], []),
    permission('ai:config:view', 'AI config view', 'View redacted provider/configuration metadata and spam logs.', 'ai', 'sensitive view', [], ['SUP', 'OPS'], ['S', 'O']),
    permission('ai:config:manage', 'AI config manage', 'Manage providers, tests, models, secrets, and spam runs.', 'ai', 'secret-bearing manage', ['ai:config:view'], ['SUP'], ['S']),
    permission('mail-account:manage', 'Mail account manage', 'Manage mailbox credentials and configuration lifecycle.', 'mail-account', 'secret-bearing destructive', ['email:view'], ['SUP', 'OPS'], ['S', 'O']),
    permission('mail-sync:manage', 'Mail sync manage', 'Run sync and inspect sync/IMAP-IDLE status.', 'mail-account', 'operational manage', ['mail-account:manage'], ['SUP', 'OPS'], ['S', 'O']),
    permission('ticket-category:manage', 'Ticket category manage', 'Mutate ticket/email category metadata.', 'email', 'configuration', ['email:view'], ['SUP', 'OPS'], ['S', 'O']),
    permission('announcement:manage', 'Announcement manage', 'Mutate the application announcement.', 'system', 'configuration', [], ['SUP', 'OPS'], ['S', 'O']),
    permission('notification:manage', 'Bot notification manage', 'Manage bot notification webhook settings and test delivery.', 'notification', 'secret-bearing external side effect', [], ['SUP', 'OPS'], ['S', 'O']),
    permission('external-api:view', 'External API view', 'View external API key metadata and invocation logs.', 'external-api', 'sensitive view', ['analytics:view'], ['CS', 'SUP', 'OPS'], ['L', 'S', 'O']),
    permission('external-api:manage', 'External API manage', 'Create/revoke API keys and purge invocation logs.', 'external-api', 'secret-bearing destructive', ['external-api:view'], ['SUP', 'OPS'], ['S', 'O']),
    permission('reply-faq:use', 'Reply FAQ use', 'Load enabled account FAQ snippets.', 'reply-faq', 'workflow view', ['email:view'], ['CS', 'SUP', 'OPS'], ['M', 'S', 'O']),
    permission('reply-faq:manage', 'Reply FAQ manage', 'Manage FAQ content and revision lifecycle.', 'reply-faq', 'content manage', ['reply-faq:use'], ['SUP'], ['S']),
    permission('knowledge:chat:use', 'Knowledge assistant', 'Query explicitly authorized mailbox knowledge scopes.', 'knowledge', 'customer-data AI use', ['email:view'], ['CS', 'SUP', 'OPS'], []),
    permission('knowledge:config:manage', 'Knowledge configuration', 'Manage redacted bindings and audited account scope grants.', 'knowledge', 'root configuration', [], ['ROOT'], []),
]);

const ROOT_ONLY = Object.freeze(PERMISSION_CATALOG
    .filter(item => item.rootOnly)
    .map(item => item.key));

function permission(key, label, description, category, risk, prerequisites, allowed, initialGrants) {
    const allowedKinds = new Set();
    if (allowed.includes('CS')) allowedKinds.add(GROUP_KINDS.CUSTOMER_SERVICE);
    if (allowed.includes('SUP')) allowedKinds.add(GROUP_KINDS.SUPPORT);
    if (allowed.includes('OPS')) allowedKinds.add(GROUP_KINDS.OPERATIONS);

    return Object.freeze({
        key,
        label,
        description,
        category,
        risk,
        prerequisites: Object.freeze([...prerequisites]),
        allowedKinds: Object.freeze([...allowedKinds]),
        rootOnly: allowed.includes('ROOT'),
        initialGrants: Object.freeze({
            customerService: Object.freeze({
                base: initialGrants.includes('M'),
                leaderExtra: initialGrants.includes('L'),
            }),
            support: initialGrants.includes('S'),
            operations: initialGrants.includes('O'),
        }),
    });
}

function getPermissionCatalog() {
    return PERMISSION_CATALOG;
}

function getPermissionCatalogByKey() {
    return new Map(PERMISSION_CATALOG.map(item => [item.key, item]));
}

function validatePermissionCatalog(catalog = PERMISSION_CATALOG) {
    const errors = [];
    const byKey = new Map();

    for (const item of catalog) {
        if (byKey.has(item.key)) {
            errors.push(`Duplicate permission key: ${item.key}`);
        }
        byKey.set(item.key, item);

        if (item.rootOnly && item.allowedKinds.length > 0) {
            errors.push(`Root-only permission cannot be group-grantable: ${item.key}`);
        }

        for (const prerequisite of item.prerequisites) {
            if (!byKey.has(prerequisite) && !catalog.some(candidate => candidate.key === prerequisite)) {
                errors.push(`Unknown prerequisite ${prerequisite} on ${item.key}`);
            }
        }

        validateInitialGrantShape(item, errors);
    }

    for (const item of catalog) {
        const visiting = new Set();
        const visited = new Set();
        detectCycle(item.key, byKey, visiting, visited, errors);
    }
    validateInitialGrantPrerequisites(catalog, errors);

    if (errors.length > 0) {
        const error = new Error(`Permission catalog validation failed: ${errors.join('; ')}`);
        error.code = 'PERMISSION_CATALOG_INVALID';
        error.details = errors;
        throw error;
    }

    return true;
}

function validateInitialGrantPrerequisites(catalog, errors) {
    const grants = buildInitialGrantSets(catalog);
    const profiles = [
        ['customerServiceBase', new Set(grants.customerServiceBase)],
        ['customerServiceLeader', new Set([...grants.customerServiceBase, ...grants.customerServiceLeaderExtra])],
        ['supportBase', new Set(grants.supportBase)],
        ['operationsBase', new Set(grants.operationsBase)],
    ];
    const byKey = new Map(catalog.map(item => [item.key, item]));

    for (const [profileName, keys] of profiles) {
        for (const key of keys) {
            const item = byKey.get(key);
            for (const prerequisite of item.prerequisites) {
                if (!keys.has(prerequisite)) {
                    errors.push(`Initial grant profile ${profileName} grants ${key} without prerequisite ${prerequisite}`);
                }
            }
        }
    }
}

function validateInitialGrantShape(item, errors) {
    for (const kind of item.allowedKinds) {
        const kindKey = KIND_KEYS[kind];
        if (!kindKey) {
            errors.push(`Unknown grantable group kind on ${item.key}: ${kind}`);
        }
    }

    if (!item.allowedKinds.includes(GROUP_KINDS.CUSTOMER_SERVICE) && item.initialGrants.customerService.base) {
        errors.push(`Customer-service base grant not allowed for ${item.key}`);
    }
    if (!item.allowedKinds.includes(GROUP_KINDS.CUSTOMER_SERVICE) && item.initialGrants.customerService.leaderExtra) {
        errors.push(`Customer-service leader grant not allowed for ${item.key}`);
    }
    if (!item.allowedKinds.includes(GROUP_KINDS.SUPPORT) && item.initialGrants.support) {
        errors.push(`Support grant not allowed for ${item.key}`);
    }
    if (!item.allowedKinds.includes(GROUP_KINDS.OPERATIONS) && item.initialGrants.operations) {
        errors.push(`Operations grant not allowed for ${item.key}`);
    }
    if (item.rootOnly && hasAnyInitialGrant(item)) {
        errors.push(`Root-only permission has an initial group grant: ${item.key}`);
    }
    if (item.initialGrants.customerService.base && item.initialGrants.customerService.leaderExtra) {
        errors.push(`Leader-extra grant duplicates base grant for ${item.key}`);
    }
}

function hasAnyInitialGrant(item) {
    return item.initialGrants.customerService.base ||
        item.initialGrants.customerService.leaderExtra ||
        item.initialGrants.support ||
        item.initialGrants.operations;
}

function detectCycle(key, byKey, visiting, visited, errors) {
    if (visited.has(key)) return;
    if (visiting.has(key)) {
        errors.push(`Circular prerequisite detected at ${key}`);
        return;
    }

    visiting.add(key);
    const item = byKey.get(key);
    if (item) {
        for (const prerequisite of item.prerequisites) {
            detectCycle(prerequisite, byKey, visiting, visited, errors);
        }
    }
    visiting.delete(key);
    visited.add(key);
}

function buildInitialGrantSets(catalog = PERMISSION_CATALOG) {
    return {
        customerServiceBase: catalog.filter(item => item.initialGrants.customerService.base).map(item => item.key),
        customerServiceLeaderExtra: catalog.filter(item => item.initialGrants.customerService.leaderExtra).map(item => item.key),
        supportBase: catalog.filter(item => item.initialGrants.support).map(item => item.key),
        operationsBase: catalog.filter(item => item.initialGrants.operations).map(item => item.key),
        rootOnly: catalog.filter(item => item.rootOnly).map(item => item.key),
    };
}

module.exports = {
    GROUP_KINDS,
    ROOT_ONLY,
    TIERS,
    getPermissionCatalog,
    getPermissionCatalogByKey,
    validatePermissionCatalog,
    buildInitialGrantSets,
};
