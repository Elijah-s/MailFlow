const {
    getPermissionCatalog,
    getPermissionCatalogByKey,
} = require('./permissionCatalog');

const AUTHORIZATION_KEYSET_VERSION_HEADER = 'x-authorization-keyset-version';
const CLIENT_KEYSET_V1 = '1';
const CLIENT_KEYSET_V2 = '2';
const CLIENT_KEYSET_V3 = '3';
const CLIENT_KEYSET_V4 = '4';
const BOT_NOTIFICATION_PERMISSION_KEY = 'notification:manage';
const BOT_NOTIFICATION_PERMISSION_NOT_ACTIVATED = 'BOT_NOTIFICATION_PERMISSION_NOT_ACTIVATED';
const KNOWLEDGE_PERMISSION_KEYS = Object.freeze([
    'knowledge:chat:use',
    'knowledge:config:manage',
]);

const V1_PERMISSION_KEYS = Object.freeze([
    'ai:assist:use',
    'ai:chat:use',
    'ai:config:manage',
    'ai:config:view',
    'analytics:manage',
    'analytics:prompt:manage',
    'analytics:view',
    'announcement:manage',
    'dispute:query',
    'dispute:view',
    'email:assign',
    'email:delete',
    'email:view',
    'email:write',
    'external-api:manage',
    'external-api:view',
    'mail-account:manage',
    'mail-sync:manage',
    'personnel:account:manage',
    'personnel:audit:view',
    'personnel:effective-access:view',
    'personnel:membership:manage',
    'personnel:policy:manage',
    'personnel:view',
    'quality-review:manage',
    'quality-review:view',
    'reply-audit:view',
    'reply-faq:manage',
    'reply-faq:use',
    'ticket-category:manage',
    'token-usage:view',
]);

// v2 predates knowledge permissions. Never derive its writable set from the
// growing runtime catalog: old PUT payloads must preserve hidden grant tiers.
const V2_PERMISSION_KEYS = Object.freeze([...V1_PERMISSION_KEYS, BOT_NOTIFICATION_PERMISSION_KEY].sort());
// v3 predates email:compose. Keep frozen so open v3 browser tabs never fail keyset validation.
const V3_PERMISSION_KEYS = Object.freeze([...V2_PERMISSION_KEYS, ...KNOWLEDGE_PERMISSION_KEYS].sort());

function resolveClientKeysetVersion(req) {
    const value = String(req?.headers?.[AUTHORIZATION_KEYSET_VERSION_HEADER] || req?.get?.(AUTHORIZATION_KEYSET_VERSION_HEADER) || '').trim();
    return [CLIENT_KEYSET_V2, CLIENT_KEYSET_V3, CLIENT_KEYSET_V4].includes(value) ? value : CLIENT_KEYSET_V1;
}

async function loadResponsePermissionKeySet(req, options = {}) {
    const version = resolveClientKeysetVersion(req);
    if (version === CLIENT_KEYSET_V1) {
        return new Set(V1_PERMISSION_KEYS.filter(key => getPermissionCatalogByKey().has(key)));
    }
    const activated = await loadActivatedRuntimePermissionKeySet(options);
    if (version === CLIENT_KEYSET_V2) {
        return new Set(V2_PERMISSION_KEYS.filter(key => activated.has(key)));
    }
    if (version === CLIENT_KEYSET_V3) {
        return new Set(V3_PERMISSION_KEYS.filter(key => activated.has(key)));
    }
    return activated;
}

async function loadActivatedRuntimePermissionKeySet({ models = require('../models'), transaction = null } = {}) {
    const runtimeKeys = new Set(getPermissionCatalog().map(item => item.key));
    const sequelize = models.sequelize || models;
    const escapedKeys = [...runtimeKeys].map(sqlString).join(', ');
    const [rows] = await sequelize.query(`
        SELECT "permissionKey"
        FROM "PersonnelPermissionCatalog"
        WHERE "permissionKey" IN (${escapedKeys})
    `, { transaction });
    return new Set((rows || []).map(row => row.permissionKey).filter(key => runtimeKeys.has(key)));
}

async function assertBotNotificationPermissionActivated(options = {}) {
    const keySet = await loadActivatedRuntimePermissionKeySet(options);
    if (!keySet.has(BOT_NOTIFICATION_PERMISSION_KEY)) {
        const error = new Error('机器人通知权限尚未完成数据库激活');
        error.status = 409;
        error.code = BOT_NOTIFICATION_PERMISSION_NOT_ACTIVATED;
        throw error;
    }
}

function filterCatalogForClient(catalog, permissionKeySet) {
    return catalog.filter(item => permissionKeySet.has(item.key));
}

function filterAuthorizationForClient(authorization, permissionKeySet) {
    if (!authorization || authorization.state !== 'ready') return authorization;
    const effectivePermissionKeys = Array.isArray(authorization.effectivePermissionKeys)
        ? authorization.effectivePermissionKeys.filter(key => permissionKeySet.has(key))
        : [];
    const sources = Array.isArray(authorization.sources)
        ? authorization.sources.filter(source => permissionKeySet.has(source.key))
        : [];
    return {
        ...authorization,
        effectivePermissionKeys,
        sources,
    };
}

function filterGroupForClient(group, permissionKeySet) {
    if (!group) return group;
    const permissions = Array.isArray(group.permissions)
        ? group.permissions.filter(permission => permissionKeySet.has(permission.key))
        : [];
    return {
        ...group,
        permissions,
    };
}

function filterGroupsForClient(groups, permissionKeySet) {
    return groups.map(group => filterGroupForClient(group, permissionKeySet));
}

function assertPayloadKeysWritable({ base = [], leaderExtra = [], writablePermissionKeySet }) {
    const catalog = getPermissionCatalogByKey();
    for (const key of [...base, ...leaderExtra].map(value => String(value || '').trim()).filter(Boolean)) {
        if (!catalog.has(key)) {
            const error = new Error(`未知权限：${key}`);
            error.status = 400;
            error.code = 'INVALID_PERMISSION_SET';
            throw error;
        }
        if (!writablePermissionKeySet.has(key)) {
            const error = new Error(`未激活权限：${key}`);
            error.status = 400;
            error.code = 'INVALID_PERMISSION_SET';
            throw error;
        }
    }
}

module.exports = {
    V2_PERMISSION_KEYS,
    V3_PERMISSION_KEYS,
    assertBotNotificationPermissionActivated,
    assertPayloadKeysWritable,
    filterAuthorizationForClient,
    filterCatalogForClient,
    filterGroupForClient,
    filterGroupsForClient,
    loadActivatedRuntimePermissionKeySet,
    loadResponsePermissionKeySet,
    resolveClientKeysetVersion,
};

function sqlString(value) {
    return `'${String(value).replace(/'/g, "''")}'`;
}
