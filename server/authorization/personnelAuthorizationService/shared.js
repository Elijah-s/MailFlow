const crypto = require('node:crypto');
const { QueryTypes } = require('sequelize');
const {
    AuditLog,
    PersonnelAuthorizationControl,
    PersonnelAuthorizationMutation,
    PersonnelGroup,
    PersonnelGroupMembership,
    PersonnelGroupPermission,
    PersonnelAdditionalGroupAccess,
    User,
    sequelize,
} = require('../../models');
const {
    GROUP_KINDS,
    TIERS,
    getPermissionCatalog,
    getPermissionCatalogByKey,
} = require('../permissionCatalog');
const {
    validateRawGrantSet,
    filterStoredGrants,
} = require('../authorizationService');
const { assertPayloadKeysWritable } = require('../permissionKeysets');

const AUTHZ_RESOURCE = 'personnel_authorization';
const AUTHZ_SCHEMA_VERSION = 1;
const AUTHZ_LOCK_NAMESPACE = 7716;
const AUTHZ_STATE_LOCK_KEY = 1;
const AUTHZ_ROOT_LOCK_KEY = 2;
const ADDITIONAL_SUPPORT_ACCESS_TYPE = 'support_base';
const GROUP_KIND_TO_DEPARTMENT = Object.freeze({
    [GROUP_KINDS.CUSTOMER_SERVICE]: 'agent',
    [GROUP_KINDS.SUPPORT]: 'support',
    [GROUP_KINDS.OPERATIONS]: 'operations',
});

function serviceError(status, code, message) {
    const error = new Error(message);
    error.status = status;
    error.code = code;
    return error;
}

function serializeCatalog() {
    return getPermissionCatalog().map(item => ({
        key: item.key,
        label: item.label,
        description: item.description,
        category: item.category,
        risk: item.risk,
        prerequisites: [...item.prerequisites],
        allowedKinds: [...item.allowedKinds],
        rootOnly: item.rootOnly,
        initialGrants: item.initialGrants,
    }));
}

async function withAuthorizationMutation({ actorUserId, requestId = null, action, details = {}, prepare = null, work, rootMutation = false }) {
    return sequelize.transaction(async (transaction) => {
        await lockAuthorizationState(transaction);
        if (rootMutation) {
            await lockRootMutation(transaction);
        }
        const control = await PersonnelAuthorizationControl.findByPk(1, {
            transaction,
            lock: transaction.LOCK.UPDATE,
        });
        if (!control) {
            throw serviceError(503, 'AUTHORIZATION_UNAVAILABLE', '授权控制状态不可用');
        }

        const previousRevision = BigInt(String(control.revision));
        const revision = previousRevision + 1n;
        const prepared = prepare
            ? await prepare({ transaction, control, previousRevision, revision })
            : {};
        if (prepared.skipMutation) {
            return work({
                transaction,
                control,
                previousRevision,
                revision: previousRevision,
                context: prepared.context || {},
                evidenceDetails: null,
            });
        }
        const evidenceDetails = {
            schemaVersion: AUTHZ_SCHEMA_VERSION,
            action,
            actorUserId: actorUserId || null,
            requestId: requestId || null,
            eventAt: new Date().toISOString(),
            success: true,
            previousRevision: previousRevision.toString(),
            authorizationRevision: revision.toString(),
            ...details,
            ...(prepared.details || {}),
        };
        const audit = await AuditLog.create({
            action,
            userId: actorUserId || null,
            details: evidenceDetails,
            success: true,
            resource: AUTHZ_RESOURCE,
            resourceId: normalizeAuditResourceId(evidenceDetails?.target?.groupId || evidenceDetails?.target?.userId),
        }, { transaction });

        const [{ transactionId }] = await sequelize.query(
            'SELECT pg_current_xact_id()::text AS "transactionId"',
            { transaction, type: QueryTypes.SELECT }
        );
        const mutation = await PersonnelAuthorizationMutation.create({
            transactionId,
            previousRevision: previousRevision.toString(),
            revision: revision.toString(),
            auditLogId: audit.id,
            actorUserId: actorUserId || null,
            action,
        }, { transaction });
        const controlPatch = prepared.controlPatch || {};
        await control.update({
            ...controlPatch,
            revision: revision.toString(),
            lastMutationId: mutation.id,
            updatedBy: actorUserId || null,
        }, { transaction });

        const result = await work({
            transaction,
            control,
            previousRevision,
            revision,
            context: prepared.context || {},
            evidenceDetails,
        });
        return result;
    });
}

async function lockAuthorizationState(transaction) {
    await sequelize.query(
        `SELECT pg_advisory_xact_lock(${AUTHZ_LOCK_NAMESPACE}, ${AUTHZ_STATE_LOCK_KEY})`,
        { transaction }
    );
}

async function lockAuthorizationStateShared(transaction, sequelizeInstance = sequelize) {
    if (!transaction || typeof sequelizeInstance?.query !== 'function') return;
    await sequelizeInstance.query(
        `SELECT pg_advisory_xact_lock_shared(${AUTHZ_LOCK_NAMESPACE}, ${AUTHZ_STATE_LOCK_KEY})`,
        { transaction }
    );
}

async function lockRootMutation(transaction) {
    await sequelize.query(
        `SELECT pg_advisory_xact_lock(${AUTHZ_LOCK_NAMESPACE}, ${AUTHZ_ROOT_LOCK_KEY})`,
        { transaction }
    );
}

async function loadControl(transaction) {
    const control = await PersonnelAuthorizationControl.findByPk(1, {
        transaction,
        include: [{ model: PersonnelGroup, as: 'defaultCustomerServiceGroup' }],
    });
    if (!control) throw serviceError(503, 'AUTHORIZATION_UNAVAILABLE', '授权控制状态不可用');
    return control;
}

async function loadGroup(id, include = [
    { model: PersonnelGroupPermission, as: 'permissions' },
    { model: PersonnelGroupMembership, as: 'memberships', attributes: ['userId', 'position'] },
]) {
    const group = await PersonnelGroup.findByPk(id, { include });
    if (!group) throw serviceError(404, 'GROUP_NOT_FOUND', '分组不存在');
    return group;
}

async function loadGroupForUpdate(id, transaction) {
    const lockedGroup = await PersonnelGroup.findByPk(id, {
        transaction,
        lock: transaction.LOCK.UPDATE,
    });
    if (!lockedGroup) throw serviceError(404, 'GROUP_NOT_FOUND', '分组不存在');

    // PostgreSQL cannot apply FOR UPDATE to the nullable side of the permissions
    // outer join. The first query holds the group row lock for this transaction;
    // this second query safely hydrates the associated grants.
    const hydratedGroup = await PersonnelGroup.findByPk(id, {
        transaction,
        include: [{ model: PersonnelGroupPermission, as: 'permissions' }],
    });
    if (!hydratedGroup) throw serviceError(404, 'GROUP_NOT_FOUND', '分组不存在');
    return hydratedGroup;
}

async function loadDefaultCustomerServiceGroupForUpdate(control, transaction) {
    const group = await PersonnelGroup.findByPk(control.defaultCustomerServiceGroupId, {
        transaction,
        lock: transaction.LOCK.UPDATE,
    });
    if (!group || group.kind !== GROUP_KINDS.CUSTOMER_SERVICE || group.isActive !== true) {
        throw serviceError(503, 'INVALID_DEFAULT_GROUP', '默认客服组配置不可用');
    }
    return group;
}

async function loadSupportGroupForUpdate(transaction) {
    const group = await PersonnelGroup.findOne({
        where: { kind: GROUP_KINDS.SUPPORT, isSystem: true },
        transaction,
        lock: transaction.LOCK.UPDATE,
    });
    if (!group || group.isActive !== true) {
        throw serviceError(503, 'SUPPORT_GROUP_UNAVAILABLE', '支持组配置不可用');
    }
    return group;
}

async function loadActiveAdditionalSupportAccessesForUpdate(userId, transaction) {
    return PersonnelAdditionalGroupAccess.findAll({
        where: {
            userId,
            accessType: ADDITIONAL_SUPPORT_ACCESS_TYPE,
            isActive: true,
        },
        include: [{ model: PersonnelGroup, as: 'group' }],
        transaction,
        // The nullable group join is read-only; lock only the access rows.
        lock: { level: transaction.LOCK.UPDATE, of: PersonnelAdditionalGroupAccess },
        order: [['id', 'ASC']],
    });
}

async function revokeAdditionalSupportAccessesForUser(userId, actorUserId, transaction, accesses = null) {
    const activeAccesses = accesses || await loadActiveAdditionalSupportAccessesForUpdate(userId, transaction);
    if (activeAccesses.length === 0) return 0;
    const now = new Date();
    for (const access of activeAccesses) {
        await access.update({
            isActive: false,
            revokedBy: actorUserId,
            revokedAt: now,
        }, { transaction });
    }
    return activeAccesses.length;
}

function serializeGroup(group, control = null) {
    const plain = typeof group.get === 'function' ? group.get({ plain: true }) : group;
    const permissions = filterStoredGrants(plain.permissions);
    const memberships = Array.isArray(plain.memberships) ? plain.memberships : [];
    return {
        id: String(plain.id),
        key: plain.key,
        name: plain.name,
        description: plain.description || null,
        kind: plain.kind,
        isSystem: Boolean(plain.isSystem),
        isActive: Boolean(plain.isActive),
        isDefaultCustomerService: control ? String(control.defaultCustomerServiceGroupId) === String(plain.id) : false,
        version: Number(plain.version),
        memberCount: memberships.length,
        permissions: permissions
            .map(permission => ({ key: permission.permissionKey, tier: permission.tier }))
            .sort((left, right) => `${left.tier}:${left.key}`.localeCompare(`${right.tier}:${right.key}`)),
        createdAt: plain.createdAt || null,
        updatedAt: plain.updatedAt || null,
    };
}

function serializePermissionGrants(grants) {
    return grants
        .map(grant => ({
            key: grant.permissionKey,
            tier: grant.tier,
        }))
        .sort((left, right) => `${left.tier}:${left.key}`.localeCompare(`${right.tier}:${right.key}`));
}

function serializeUser(user) {
    const plain = typeof user.get === 'function' ? user.get({ plain: true }) : user;
    return {
        id: Number(plain.id),
        username: plain.username,
        displayName: plain.displayName,
        role: plain.role,
        department: plain.department,
        employeeId: plain.employeeId || null,
        isActive: plain.isActive !== false,
    };
}

function serializeAdditionalGroupAccess(access) {
    if (!access) return null;
    const plain = typeof access.get === 'function' ? access.get({ plain: true }) : access;
    const group = plain.group || null;
    const user = plain.user || null;
    return {
        id: Number(plain.id),
        userId: Number(plain.userId),
        groupId: String(plain.groupId),
        accessType: plain.accessType,
        isActive: plain.isActive === true,
        grantedBy: plain.grantedBy == null ? null : Number(plain.grantedBy),
        revokedBy: plain.revokedBy == null ? null : Number(plain.revokedBy),
        grantedAt: plain.grantedAt || null,
        revokedAt: plain.revokedAt || null,
        group: group ? {
            id: String(group.id),
            key: group.key,
            name: group.name,
            kind: group.kind,
            isSystem: Boolean(group.isSystem),
            isActive: Boolean(group.isActive),
        } : null,
        user: user ? serializeUser(user) : null,
    };
}

function buildAdditionalAccessState({ access, userId, group, enabled, actorUserId }) {
    const serialized = serializeAdditionalGroupAccess(access) || {
        id: null,
        userId,
        groupId: String(group.id),
        accessType: ADDITIONAL_SUPPORT_ACCESS_TYPE,
        grantedBy: null,
        revokedBy: null,
        grantedAt: null,
        revokedAt: null,
        group: {
            id: String(group.id),
            key: group.key,
            name: group.name,
            kind: group.kind,
            isSystem: Boolean(group.isSystem),
            isActive: Boolean(group.isActive),
        },
        user: null,
    };
    return {
        ...serialized,
        isActive: enabled,
        grantedBy: enabled ? actorUserId : serialized.grantedBy,
        revokedBy: enabled ? null : actorUserId,
        revokedAt: enabled ? null : new Date().toISOString(),
    };
}

function assertMutableCustomerServiceGroup(group) {
    if (group.kind !== GROUP_KINDS.CUSTOMER_SERVICE) {
        throw serviceError(400, 'INVALID_GROUP_KIND', '只能管理客服自定义分组');
    }
    if (group.isSystem) {
        throw serviceError(409, 'SYSTEM_GROUP_PROTECTED', '系统分组不能改名、停用或删除');
    }
}

function assertVersion(group, version) {
    if (!Number.isInteger(Number(version)) || Number(version) !== Number(group.version)) {
        throw serviceError(409, 'GROUP_VERSION_CONFLICT', '分组版本已变化，请刷新后重试');
    }
}

async function assertGroupCanBeDisabled(group, transaction) {
    const control = await PersonnelAuthorizationControl.findByPk(1, { transaction, lock: transaction.LOCK.UPDATE });
    if (String(control.defaultCustomerServiceGroupId) === String(group.id)) {
        throw serviceError(409, 'GROUP_IS_DEFAULT', '默认客服组不能停用');
    }
    const activeMembers = await PersonnelGroupMembership.count({
        where: { groupId: group.id },
        include: [{ model: User, as: 'user', where: { isActive: true }, required: true }],
        transaction,
    });
    if (activeMembers > 0) {
        throw serviceError(409, 'GROUP_HAS_ACTIVE_MEMBERS', '分组还有启用成员，不能停用');
    }
}

async function assertGroupCanBeDeleted(group, transaction) {
    await assertGroupCanBeDisabled(group, transaction);
    const memberCount = await PersonnelGroupMembership.count({ where: { groupId: group.id }, transaction });
    if (memberCount > 0) {
        throw serviceError(409, 'GROUP_HAS_ACTIVE_MEMBERS', '分组还有历史成员，不能删除');
    }
}

function normalizeGrantPayload(groupKind, base, leaderExtra, options = {}) {
    if (!Array.isArray(base) || !Array.isArray(leaderExtra)) {
        throw serviceError(400, 'INVALID_PERMISSION_SET', '权限列表格式错误');
    }
    if (groupKind !== GROUP_KINDS.CUSTOMER_SERVICE && leaderExtra.length > 0) {
        throw serviceError(400, 'INVALID_PERMISSION_SET', '非客服组不能配置组长补充权限');
    }
    const writablePermissionKeySet = options.writablePermissionKeySet || getRuntimePermissionKeySet();
    assertPayloadKeysWritable({ base, leaderExtra, writablePermissionKeySet });
    const catalog = getPermissionCatalogByKey();
    const grants = [
        ...dedupeKeys(base).map(permissionKey => ({ permissionKey, tier: TIERS.BASE })),
        ...dedupeKeys(leaderExtra).map(permissionKey => ({ permissionKey, tier: TIERS.LEADER_EXTRA })),
    ];
    for (const grant of grants) {
        if (!catalog.has(grant.permissionKey)) {
            throw serviceError(400, 'INVALID_PERMISSION_SET', `未知权限：${grant.permissionKey}`);
        }
    }
    try {
        validateRawGrantSet(groupKind, grants);
    } catch (error) {
        throw serviceError(400, 'INVALID_PERMISSION_SET', error.message);
    }
    return grants;
}

function preserveHiddenGrants(permissions, writablePermissionKeySet) {
    return permissions
        .filter(grant => !writablePermissionKeySet.has(grant.permissionKey))
        .map(grant => ({
            permissionKey: grant.permissionKey,
            tier: grant.tier,
        }));
}

function getRuntimePermissionKeySet() {
    return new Set(getPermissionCatalog().map(item => item.key));
}

function dedupeKeys(values) {
    return [...new Set(values.map(value => String(value || '').trim()).filter(Boolean))];
}

function normalizePositionForGroup(groupKind, position) {
    if (groupKind === GROUP_KINDS.CUSTOMER_SERVICE) {
        if (!['member', 'leader'].includes(position)) {
            throw serviceError(400, 'INVALID_GROUP_POSITION', '客服组必须选择组员或组长');
        }
        return position;
    }
    if (position !== undefined && position !== null && position !== '') {
        throw serviceError(400, 'INVALID_GROUP_POSITION', '支持组和运营组不区分组员/组长');
    }
    return null;
}

function assertNonEmptyName(name) {
    if (!String(name || '').trim()) {
        throw serviceError(400, 'INVALID_GROUP_NAME', '分组名称不能为空');
    }
}

function normalizeOptionalText(value) {
    if (value === undefined || value === null) return null;
    const text = String(value).trim();
    return text || null;
}

function assertNonEmptyText(value, code, message) {
    if (!String(value || '').trim()) {
        throw serviceError(400, code, message);
    }
}

function parsePositiveInteger(value, code, message) {
    const numberValue = Number(value);
    if (!Number.isInteger(numberValue) || numberValue <= 0) {
        throw serviceError(400, code, message);
    }
    return numberValue;
}

function normalizeExpectedAuthorizationVersion(value) {
    if (typeof value !== 'string' || !/^(0|[1-9]\d*)$/.test(value)) {
        throw serviceError(400, 'INVALID_AUTHORIZATION_VERSION', '授权版本格式无效');
    }
    return value;
}

function normalizeManualRole(role) {
    const normalized = String(role || 'agent').trim();
    if (!['agent', 'superadmin'].includes(normalized)) {
        throw serviceError(400, 'INVALID_ROLE', '人员角色只能是普通人员或超级管理员');
    }
    return normalized;
}

async function serializeUserLifecycleState(user, transaction) {
    const membership = await PersonnelGroupMembership.findByPk(user.id, { transaction });
    return {
        id: Number(user.id),
        username: user.username,
        displayName: user.displayName,
        role: user.role,
        department: user.department || null,
        employeeId: user.employeeId || null,
        isActive: user.isActive !== false,
        membership: membership ? {
            groupId: String(membership.groupId),
            position: membership.position || null,
            allowEmailAssignment: membership.allowEmailAssignment === true,
        } : null,
    };
}

function buildLifecycleAfterState({ user, displayName, normalizedRole, group, position }) {
    const after = {
        id: Number(user.id),
        username: user.username,
        displayName: displayName !== undefined && String(displayName).trim() ? String(displayName).trim() : user.displayName,
        role: normalizedRole || user.role,
        department: user.department || null,
    };
    if (normalizedRole === 'superadmin') {
        after.department = null;
        after.membership = null;
    } else if (normalizedRole === 'agent' && group) {
        after.department = GROUP_KIND_TO_DEPARTMENT[group.kind];
        after.membership = { groupId: String(group.id), position, allowEmailAssignment: false };
    }
    return after;
}

async function assertLoginCapableSuperadminRemains(transaction) {
    const rows = await sequelize.query(`
        SELECT COUNT(*)::int AS count
        FROM "Users" u
        WHERE u."isActive" IS TRUE
          AND u."role" = 'superadmin'
    `, { transaction, type: QueryTypes.SELECT });
    const count = Number(rows?.[0]?.count || 0);
    if (count < 1) {
        throw serviceError(409, 'LAST_SUPERADMIN', '至少需要保留一个启用的超级管理员');
    }
}

function normalizeAuditResourceId(value) {
    if (value === undefined || value === null || value === '') return null;
    const numberValue = Number(value);
    if (!Number.isInteger(numberValue) || numberValue <= 0 || numberValue > 2147483647) return null;
    return numberValue;
}

async function buildUniqueGroupKey(transaction) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
        const key = `cs_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
        const existing = await PersonnelGroup.findOne({ where: { key }, transaction });
        if (!existing) return key;
    }
    throw serviceError(409, 'GROUP_KEY_CONFLICT', '无法生成唯一分组标识');
}

module.exports = {
    AUTHZ_RESOURCE,
    AUTHZ_SCHEMA_VERSION,
    ADDITIONAL_SUPPORT_ACCESS_TYPE,
    GROUP_KIND_TO_DEPARTMENT,
    serviceError,
    serializeCatalog,
    withAuthorizationMutation,
    lockAuthorizationStateShared,
    assertLoginCapableSuperadminRemains,
    revokeAdditionalSupportAccessesForUser,
    loadControl,
    loadGroup,
    loadGroupForUpdate,
    loadDefaultCustomerServiceGroupForUpdate,
    loadSupportGroupForUpdate,
    loadActiveAdditionalSupportAccessesForUpdate,
    serializeGroup,
    serializePermissionGrants,
    serializeUser,
    serializeAdditionalGroupAccess,
    buildAdditionalAccessState,
    assertMutableCustomerServiceGroup,
    assertVersion,
    assertGroupCanBeDisabled,
    assertGroupCanBeDeleted,
    normalizeGrantPayload,
    preserveHiddenGrants,
    getRuntimePermissionKeySet,
    normalizePositionForGroup,
    assertNonEmptyName,
    normalizeOptionalText,
    assertNonEmptyText,
    parsePositiveInteger,
    normalizeExpectedAuthorizationVersion,
    normalizeManualRole,
    serializeUserLifecycleState,
    buildLifecycleAfterState,
    normalizeAuditResourceId,
    buildUniqueGroupKey,
};
