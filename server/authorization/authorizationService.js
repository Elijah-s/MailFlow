const {
    GROUP_KINDS,
    TIERS,
    getPermissionCatalog,
    getPermissionCatalogByKey,
} = require('./permissionCatalog');
const {
    evaluateEmailAssignmentEligibility,
} = require('../services/emailAssignmentEligibility');

const AUTHORIZATION_STATE = Object.freeze({
    READY: 'ready',
    DENIED: 'denied',
});

const AUTHORIZATION_ERROR_CODES = Object.freeze({
    DATABASE_UNAVAILABLE: 'AUTH_DATABASE_UNAVAILABLE',
    STATE_INVALID: 'AUTH_STATE_INVALID',
    UNKNOWN_PERMISSION: 'AUTH_UNKNOWN_PERMISSION',
});

const VALID_GROUP_KINDS = new Set(Object.values(GROUP_KINDS));
const VALID_TIERS = new Set(Object.values(TIERS));
const ADDITIONAL_SUPPORT_ACCESS_TYPE = 'support_base';
const OVERRIDABLE_PERMISSION_KEYS = Object.freeze(['knowledge:chat:use']);

const LEGACY_PERMISSION_KEY_MAP = Object.freeze({
    'user:manage': ['personnel:account:manage'],
    'user:view': ['personnel:view'],
    'system:config': ['mail-account:manage'],
    'runtime-config:manage': ['analytics:prompt:manage'],
});

function resolvePermissionKeys(permissionKey) {
    const mapped = LEGACY_PERMISSION_KEY_MAP[permissionKey];
    return mapped ? [...mapped] : [permissionKey];
}

const SNAPSHOT_CACHE_MAX = 500;
const authorizationSnapshotCache = new Map();

function canUseSnapshotCache(options = {}) {
    return !options.transaction && !options.models && process.env.NODE_ENV === 'production';
}

function getCachedSnapshot(cacheKey) {
    return authorizationSnapshotCache.get(cacheKey) || null;
}

function setCachedSnapshot(cacheKey, snapshot) {
    if (authorizationSnapshotCache.size >= SNAPSHOT_CACHE_MAX) {
        const oldestKey = authorizationSnapshotCache.keys().next().value;
        if (oldestKey !== undefined) authorizationSnapshotCache.delete(oldestKey);
    }
    authorizationSnapshotCache.set(cacheKey, snapshot);
}

async function getAuthorizationSnapshot(userId, options = {}) {
    const models = options.models || require('../models');
    const user = options.user || await models.User.findByPk(userId, {
        transaction: options.transaction,
        attributes: ['id', 'username', 'displayName', 'role', 'department', 'employeeId', 'isActive'],
    });

    if (!user || user.isActive === false) {
        return deniedSnapshot(userId, 'inactive-or-missing-user');
    }

    const control = await models.PersonnelAuthorizationControl.findByPk(1, {
        transaction: options.transaction,
        attributes: ['revision'],
        raw: true,
    });
    if (!control) {
        throw authorizationStateError('Personnel authorization control row is missing');
    }

    const useCache = canUseSnapshotCache(options);
    const cacheKey = useCache ? `${user.id}:${control.revision}:${user.role}:${user.isActive}` : null;
    if (cacheKey) {
        const cached = getCachedSnapshot(cacheKey);
        if (cached) return cached;
    }

    if (user.role === 'superadmin') {
        const keys = getPermissionCatalog().map(item => item.key);
        const snapshot = readySnapshot(user, {
            isRoot: true,
            group: null,
            position: null,
            effectivePermissionKeys: keys,
            sources: keys.map(key => ({ key, source: 'root' })),
            additionalGroups: [],
            canReceiveAssignedEmails: false,
            authorizationVersion: String(control.revision),
        });
        if (cacheKey) setCachedSnapshot(cacheKey, snapshot);
        return snapshot;
    }

    if (user.role !== 'agent') {
        throw authorizationStateError(`Non-root user ${user.id} has non-canonical role ${user.role}`);
    }

    const membership = await models.PersonnelGroupMembership.findOne({
        transaction: options.transaction,
        where: { userId: user.id },
        include: [{
            model: models.PersonnelGroup,
            as: 'group',
            include: [{ model: models.PersonnelGroupPermission, as: 'permissions' }],
        }],
    });

    if (!membership || !membership.group) {
        throw authorizationStateError(`Active non-root user ${user.id} is missing personnel group membership`);
    }
    if (membership.group.isActive !== true) {
        throw authorizationStateError(`User ${user.id} belongs to inactive personnel group ${membership.groupId}`);
    }

    const groupKind = membership.group.kind;
    const position = membership.position || null;
    validateGroupKind(groupKind);
    if (groupKind === GROUP_KINDS.CUSTOMER_SERVICE) {
        if (!['member', 'leader'].includes(position)) {
            throw authorizationStateError(`Customer-service user ${user.id} has invalid position ${position}`);
        }
    } else if (position !== null) {
        throw authorizationStateError(`Non-customer-service user ${user.id} must not have a position`);
    }

    const permissions = filterStoredGrants(membership.group.permissions);
    validateRawGrantSet(groupKind, permissions);
    const primaryAccess = computeEffectiveKeys({ groupKind, position, permissions });

    const additionalAccesses = await models.PersonnelAdditionalGroupAccess.findAll({
        transaction: options.transaction,
        where: {
            userId: user.id,
            accessType: ADDITIONAL_SUPPORT_ACCESS_TYPE,
            isActive: true,
        },
        include: [{
            model: models.PersonnelGroup,
            as: 'group',
            include: [{ model: models.PersonnelGroupPermission, as: 'permissions' }],
        }],
        order: [['id', 'ASC']],
    });
    const additionalGroups = [];
    const additionalAccessKeys = [];
    const additionalAccessSources = [];
    for (const access of additionalAccesses) {
        const group = access.group;
        validateAdditionalSupportAccess(access, group, user.id, groupKind);
        const supportPermissions = filterStoredGrants(group.permissions);
        validateRawGrantSet(GROUP_KINDS.SUPPORT, supportPermissions);
        const supportAccess = computeEffectiveKeys({
            groupKind: GROUP_KINDS.SUPPORT,
            position: null,
            permissions: supportPermissions,
            baseSource: 'support:additional:base',
        });
        additionalAccessKeys.push(...supportAccess.keys);
        additionalAccessSources.push(...supportAccess.sources);
        additionalGroups.push({
            id: String(group.id),
            key: group.key,
            kind: group.kind,
            name: group.name,
            accessType: access.accessType,
            source: 'support:additional:base',
        });
    }

    const overrides = await models.PersonnelPermissionOverride.findAll({
        transaction: options.transaction,
        where: { userId: user.id },
        raw: true,
    });

    const keySet = new Set([...primaryAccess.keys, ...additionalAccessKeys]);
    let sources = [...primaryAccess.sources, ...additionalAccessSources];
    const catalog = getPermissionCatalogByKey();
    for (const override of overrides) {
        if (!OVERRIDABLE_PERMISSION_KEYS.includes(override.permissionKey)) continue;
        if (override.effect === 'deny') {
            keySet.delete(override.permissionKey);
            sources = sources.filter(source => source.key !== override.permissionKey);
        } else if (override.effect === 'grant'
            && !keySet.has(override.permissionKey)
            && catalog.get(override.permissionKey).prerequisites.every(key => keySet.has(key))) {
            keySet.add(override.permissionKey);
            sources.push({ key: override.permissionKey, source: 'user:override' });
        }
    }
    const keys = [...keySet].sort();
    validateCombinedGrantSet(keys);

    const assignmentEligibility = evaluateEmailAssignmentEligibility({
        user,
        membership,
        group: membership.group,
        effectivePermissionKeys: keys,
    });

    const snapshot = readySnapshot(user, {
        isRoot: false,
        group: {
            id: String(membership.group.id),
            key: membership.group.key,
            kind: groupKind,
            name: membership.group.name,
        },
        position,
        effectivePermissionKeys: keys,
        sources,
        additionalGroups,
        canReceiveAssignedEmails: assignmentEligibility.eligible,
        authorizationVersion: String(control.revision),
    });
    if (cacheKey) setCachedSnapshot(cacheKey, snapshot);
    return snapshot;
}

function validateAdditionalSupportAccess(access, group, userId, primaryGroupKind) {
    if (access?.accessType !== ADDITIONAL_SUPPORT_ACCESS_TYPE) {
        throw authorizationStateError(`User ${userId} has unsupported additional access type ${access?.accessType}`);
    }
    if (primaryGroupKind !== GROUP_KINDS.CUSTOMER_SERVICE) {
        throw authorizationStateError(`User ${userId} has additional support access outside customer-service membership`);
    }
    if (!group || group.kind !== GROUP_KINDS.SUPPORT || group.isSystem !== true || group.isActive !== true) {
        throw authorizationStateError(`User ${userId} has invalid additional support group access`);
    }
}

// Scope consumers use the already validated personnel facts, never permission
// labels, names or a second membership query with different eligibility rules.
function getAuthorizationScopeGroupIds(snapshot) {
    if (snapshot?.state !== AUTHORIZATION_STATE.READY || !Array.isArray(snapshot.additionalGroups)) {
        throw authorizationStateError('Scope calculation requires a ready personnel snapshot');
    }
    if (snapshot.isRoot === true) return Object.freeze([]);
    if (!snapshot.group) throw authorizationStateError('Non-root scope snapshot is missing its primary group');
    const groups = [snapshot.group, ...snapshot.additionalGroups];
    const ids = groups.map(group => String(group.id));
    if (ids.some(id => !/^[1-9][0-9]{0,18}$/.test(id) || BigInt(id) > 9223372036854775807n)) {
        throw authorizationStateError('Scope snapshot contains an invalid personnel group ID');
    }
    return Object.freeze([...new Set(ids)]);
}

function validateGroupKind(groupKind) {
    if (!VALID_GROUP_KINDS.has(groupKind)) {
        throw authorizationStateError(`Unknown personnel group kind ${groupKind}`);
    }
}

// Stored grants can outlive their catalog entries; writes still use strict validation.
function filterStoredGrants(permissions) {
    const catalog = getPermissionCatalogByKey();
    return (Array.isArray(permissions) ? permissions : []).filter(grant => catalog.has(grant?.permissionKey));
}

function validateRawGrantSet(groupKind, permissions) {
    validateGroupKind(groupKind);
    const catalog = getPermissionCatalogByKey();
    const baseKeys = new Set();
    const leaderExtraKeys = new Set();

    for (const grant of permissions) {
        const permissionKey = grant?.permissionKey;
        const tier = grant?.tier;
        const definition = catalog.get(permissionKey);

        if (!definition) {
            throw authorizationStateError(`Unknown personnel permission grant ${permissionKey}`);
        }
        if (!VALID_TIERS.has(tier)) {
            throw authorizationStateError(`Invalid permission tier ${tier} for ${permissionKey}`);
        }
        if (definition.rootOnly) {
            throw authorizationStateError(`Root-only permission ${permissionKey} cannot be granted to a group`);
        }
        if (!definition.allowedKinds.includes(groupKind)) {
            throw authorizationStateError(`Permission ${permissionKey} is not grantable to ${groupKind}`);
        }
        if (tier === TIERS.LEADER_EXTRA && groupKind !== GROUP_KINDS.CUSTOMER_SERVICE) {
            throw authorizationStateError(`Leader-extra grant ${permissionKey} is only valid for customer-service groups`);
        }

        if (tier === TIERS.BASE) baseKeys.add(permissionKey);
        if (tier === TIERS.LEADER_EXTRA) leaderExtraKeys.add(permissionKey);
    }

    for (const key of leaderExtraKeys) {
        if (baseKeys.has(key)) {
            throw authorizationStateError(`Leader-extra grant duplicates base grant for ${key}`);
        }
    }

    validateGrantPrerequisites(`${groupKind}:base`, baseKeys, catalog);
    if (groupKind === GROUP_KINDS.CUSTOMER_SERVICE) {
        validateGrantPrerequisites(
            'customer_service:leader_extra',
            new Set([...baseKeys, ...leaderExtraKeys]),
            catalog
        );
    } else if (leaderExtraKeys.size > 0) {
        throw authorizationStateError(`${groupKind} groups must not contain leader-extra grants`);
    }
}

function computeEffectiveKeys({ groupKind, position, permissions, baseSource = `${groupKind}:base` }) {
    const keys = new Set();
    const sources = [];

    for (const grant of permissions) {
        if (grant.tier === TIERS.BASE) {
            keys.add(grant.permissionKey);
            sources.push({ key: grant.permissionKey, source: baseSource });
        }
    }

    if (groupKind === GROUP_KINDS.CUSTOMER_SERVICE && position === 'leader') {
        for (const grant of permissions) {
            if (grant.tier === TIERS.LEADER_EXTRA) {
                keys.add(grant.permissionKey);
                sources.push({ key: grant.permissionKey, source: 'customer_service:leader_extra' });
            }
        }
    }

    return {
        keys: [...keys].sort(),
        sources,
    };
}

function validateCombinedGrantSet(keys) {
    validateGrantPrerequisites('effective', new Set(keys), getPermissionCatalogByKey());
}

function validateEffectiveGrantSet(groupKind, position, keys) {
    const catalog = getPermissionCatalogByKey();
    const keySet = new Set(keys);

    for (const key of keys) {
        const definition = catalog.get(key);
        if (!definition) {
            throw authorizationStateError(`Unknown personnel permission grant ${key}`);
        }
        if (definition.rootOnly || !definition.allowedKinds.includes(groupKind)) {
            throw authorizationStateError(`Permission ${key} is not grantable to ${groupKind}`);
        }
    }
    validateGrantPrerequisites(`${groupKind}:${position || 'base'}`, keySet, catalog);

    if (groupKind === GROUP_KINDS.CUSTOMER_SERVICE && !['member', 'leader'].includes(position)) {
        throw authorizationStateError(`Invalid customer-service position ${position}`);
    }
}

function validateGrantPrerequisites(profileName, keySet, catalog) {
    for (const key of keySet) {
        const definition = catalog.get(key);
        if (!definition) {
            throw authorizationStateError(`Unknown personnel permission grant ${key}`);
        }
        for (const prerequisite of definition.prerequisites) {
            if (!keySet.has(prerequisite)) {
                throw authorizationStateError(`Permission profile ${profileName} grants ${key} without prerequisite ${prerequisite}`);
            }
        }
    }
}

function hasPermission(snapshotOrUser, permissionKey) {
    const snapshot = snapshotOrUser?.authorization || snapshotOrUser;
    if (!snapshot || snapshot.state !== AUTHORIZATION_STATE.READY) {
        return false;
    }
    const requestedKeys = resolvePermissionKeys(permissionKey);
    if (!requestedKeys.every(isKnownPermissionKey)) {
        return false;
    }
    if (snapshot.isRoot) {
        return true;
    }

    const keys = Array.isArray(snapshot.effectivePermissionKeys)
        ? snapshot.effectivePermissionKeys
        : [];
    const granted = new Set(keys);
    return requestedKeys.some(key => granted.has(key));
}

function isKnownPermissionKey(key) {
    return getPermissionCatalogByKey().has(key);
}

function explainEffectivePermissions(snapshotOrUser) {
    const snapshot = snapshotOrUser?.authorization || snapshotOrUser;
    if (!snapshot || snapshot.state !== AUTHORIZATION_STATE.READY) {
        return {
            state: AUTHORIZATION_STATE.DENIED,
            effectivePermissionKeys: [],
            sources: [],
            additionalGroups: [],
            canReceiveAssignedEmails: false,
            authorizationVersion: null,
        };
    }

    return {
        state: snapshot.state,
        isRoot: snapshot.isRoot,
        group: snapshot.group,
        position: snapshot.position,
        effectivePermissionKeys: [...snapshot.effectivePermissionKeys],
        sources: [...snapshot.sources],
        additionalGroups: [...(snapshot.additionalGroups || [])],
        canReceiveAssignedEmails: Boolean(snapshot.canReceiveAssignedEmails),
        authorizationVersion: snapshot.authorizationVersion,
    };
}

function readySnapshot(user, details) {
    return Object.freeze({
        state: AUTHORIZATION_STATE.READY,
        userId: Number(user.id),
        isRoot: details.isRoot,
        group: details.group,
        position: details.position,
        effectivePermissionKeys: Object.freeze([...details.effectivePermissionKeys].sort()),
        sources: Object.freeze(details.sources.map(source => Object.freeze({ ...source }))),
        additionalGroups: Object.freeze((details.additionalGroups || []).map(group => Object.freeze({ ...group }))),
        canReceiveAssignedEmails: Boolean(details.canReceiveAssignedEmails),
        authorizationVersion: details.authorizationVersion,
    });
}

function deniedSnapshot(userId, reason) {
    return Object.freeze({
        state: AUTHORIZATION_STATE.DENIED,
        userId: userId == null ? null : Number(userId),
        reason,
        isRoot: false,
        group: null,
        position: null,
        effectivePermissionKeys: Object.freeze([]),
        sources: Object.freeze([]),
        additionalGroups: Object.freeze([]),
        canReceiveAssignedEmails: false,
        authorizationVersion: null,
    });
}

function authorizationStateError(message) {
    const error = new Error(message);
    error.code = AUTHORIZATION_ERROR_CODES.STATE_INVALID;
    return error;
}

async function verifyActorPermissionsInTransaction(actorUserId, requiredPermissions = [], options = {}) {
    const parsedUserId = Number(actorUserId);
    if (!Number.isInteger(parsedUserId) || parsedUserId <= 0) {
        const error = new Error('未认证或账号无效');
        error.status = 401;
        error.code = 'AUTH_UNAUTHORIZED';
        throw error;
    }
    const snapshot = await getAuthorizationSnapshot(parsedUserId, {
        transaction: options.transaction,
        models: options.models,
    });
    if (!snapshot || snapshot.state !== AUTHORIZATION_STATE.READY) {
        const error = new Error('账号已被停用或登录状态失效');
        error.status = 401;
        error.code = 'ACCOUNT_INACTIVE';
        throw error;
    }
    const perms = Array.isArray(requiredPermissions) ? requiredPermissions.filter(Boolean) : [];
    for (const permission of perms) {
        if (!hasPermission(snapshot, permission)) {
            const error = new Error('您没有执行此操作的权限');
            error.status = 403;
            error.code = 'PERMISSION_DENIED';
            throw error;
        }
    }
    return {
        snapshot,
        groupKind: snapshot.isRoot ? 'superadmin' : (snapshot.group?.kind || null),
        groupId: snapshot.isRoot ? null : (snapshot.group?.id ? String(snapshot.group.id) : null),
    };
}

module.exports = {
    AUTHORIZATION_STATE,
    AUTHORIZATION_ERROR_CODES,
    LEGACY_PERMISSION_KEY_MAP,
    OVERRIDABLE_PERMISSION_KEYS,
    getAuthorizationSnapshot,
    getAuthorizationScopeGroupIds,
    hasPermission,
    explainEffectivePermissions,
    verifyActorPermissionsInTransaction,
    validateEffectiveGrantSet,
    validateRawGrantSet,
    filterStoredGrants,
    resolvePermissionKeys,
};
