const { Op } = require('sequelize');
const {
    AnalyticsAccountScopeGrant,
    AuditLog,
    EmployeeIdentity,
    PersonnelGroupMembership,
    PersonnelPermissionOverride,
    User,
} = require('../../models');
const {
    getPermissionCatalogByKey,
} = require('../permissionCatalog');
const {
    getAuthorizationSnapshot,
    explainEffectivePermissions,
    OVERRIDABLE_PERMISSION_KEYS,
} = require('../authorizationService');
const {
    AUTHZ_RESOURCE,
    GROUP_KIND_TO_DEPARTMENT,
    withAuthorizationMutation,
    serviceError,
    parsePositiveInteger,
    normalizeManualRole,
    normalizePositionForGroup,
    assertNonEmptyText,
    loadGroupForUpdate,
    loadActiveAdditionalSupportAccessesForUpdate,
    revokeAdditionalSupportAccessesForUser,
    serializeUser,
    serializeAdditionalGroupAccess,
    serializeUserLifecycleState,
    buildLifecycleAfterState,
    assertLoginCapableSuperadminRemains,
} = require('./shared');

async function createManualUserAccount({
    actorUserId,
    requestId = null,
    username,
    passwordHash,
    displayName,
    role = 'agent',
    groupId,
    position,
}) {
    assertNonEmptyText(username, 'INVALID_USERNAME', '用户名不能为空');
    assertNonEmptyText(passwordHash, 'INVALID_PASSWORD', '密码不能为空');
    assertNonEmptyText(displayName, 'INVALID_DISPLAY_NAME', '显示名称不能为空');
    const normalizedRole = normalizeManualRole(role);

    return withAuthorizationMutation({
        actorUserId,
        requestId,
        action: 'personnel.account.create',
        rootMutation: normalizedRole === 'superadmin',
        prepare: async ({ transaction }) => {
            const existing = await User.findOne({ where: { username }, transaction, lock: transaction.LOCK.UPDATE });
            if (existing) throw serviceError(400, 'USERNAME_EXISTS', '用户名已存在');
            if (normalizedRole === 'superadmin') {
                return {
                    context: { group: null, resolvedPosition: null },
                    details: {
                        target: { type: 'user', username: String(username) },
                        before: null,
                        after: {
                            username: String(username),
                            displayName: String(displayName),
                            role: 'superadmin',
                            department: null,
                            membership: null,
                        },
                    },
                };
            }
            const group = await loadGroupForUpdate(groupId, transaction);
            if (group.isActive !== true) throw serviceError(400, 'GROUP_INACTIVE', '目标分组未启用');
            const resolvedPosition = normalizePositionForGroup(group.kind, position);
            return {
                context: { group, resolvedPosition },
                details: {
                    target: { type: 'user', username: String(username) },
                    before: null,
                    after: {
                        username: String(username),
                        displayName: String(displayName),
                        role: 'agent',
                        department: GROUP_KIND_TO_DEPARTMENT[group.kind],
                        membership: {
                            groupId: String(group.id),
                            position: resolvedPosition,
                            allowEmailAssignment: false,
                        },
                    },
                },
            };
        },
        work: async ({ transaction, context }) => {
            if (normalizedRole === 'superadmin') {
                const user = await User.create({
                    username,
                    password: passwordHash,
                    displayName,
                    role: 'superadmin',
                    department: null,
                    isActive: true,
                }, { transaction });
                return serializeUser(user);
            }
            const user = await User.create({
                username,
                password: passwordHash,
                displayName,
                role: 'agent',
                department: GROUP_KIND_TO_DEPARTMENT[context.group.kind],
                isActive: true,
            }, { transaction });
            await PersonnelGroupMembership.create({
                userId: user.id,
                groupId: context.group.id,
                position: context.resolvedPosition,
                allowEmailAssignment: false,
                createdBy: actorUserId,
                updatedBy: actorUserId,
            }, { transaction });
            return serializeUser(user);
        },
    });
}

function canChangeAdminRole(userId) {
    const configured = String(process.env.PERSONNEL_ROLE_OWNER_USER_IDS || '')
        .split(',')
        .map(item => item.trim())
        .filter(Boolean);
    if (configured.length === 0) return true;
    return configured.includes(String(userId));
}

async function setPermissionOverride({
    actorUserId,
    requestId = null,
    userId,
    permissionKey,
    effect,
}) {
    const targetUserId = parsePositiveInteger(userId, 'INVALID_USER_ID', '用户 ID 无效');
    if (!OVERRIDABLE_PERMISSION_KEYS.includes(permissionKey)) {
        throw serviceError(400, 'PERMISSION_NOT_OVERRIDABLE', '该权限不支持单独设置');
    }
    if (!['inherit', 'grant', 'deny'].includes(effect)) {
        throw serviceError(400, 'INVALID_OVERRIDE_EFFECT', 'effect 只能是 inherit、grant 或 deny');
    }

    return withAuthorizationMutation({
        actorUserId,
        requestId,
        action: 'personnel.permission.override',
        prepare: async ({ transaction }) => {
            const user = await User.findByPk(targetUserId, { transaction, lock: transaction.LOCK.UPDATE });
            if (!user) throw serviceError(404, 'USER_NOT_FOUND', '用户不存在');
            if (user.isActive === false) throw serviceError(400, 'USER_INACTIVE', '用户已停用');
            if (user.role !== 'agent') throw serviceError(400, 'OVERRIDE_TARGET_INVALID', '管理员无需单独设置权限');

            if (effect === 'grant') {
                const snapshot = await getAuthorizationSnapshot(user.id, { transaction });
                const granted = new Set(snapshot.effectivePermissionKeys);
                const missing = getPermissionCatalogByKey().get(permissionKey).prerequisites.find(key => !granted.has(key));
                if (missing) throw serviceError(409, 'OVERRIDE_PREREQUISITE_MISSING', `缺少前置权限 ${missing}`);
            }

            const existing = await PersonnelPermissionOverride.findOne({
                where: { userId: user.id, permissionKey },
                transaction,
                lock: transaction.LOCK.UPDATE,
            });
            return {
                context: { user, existing },
                details: {
                    target: { type: 'user', userId: Number(user.id) },
                    before: { permissionKey, effect: existing?.effect || 'inherit' },
                    after: { permissionKey, effect },
                },
            };
        },
        work: async ({ transaction, context }) => {
            const { user, existing } = context;
            if (effect === 'inherit') {
                if (existing) await existing.destroy({ transaction });
            } else if (existing) {
                await existing.update({ effect, createdBy: actorUserId }, { transaction });
            } else {
                await PersonnelPermissionOverride.create({
                    userId: user.id, permissionKey, effect, createdBy: actorUserId,
                }, { transaction });
            }
            return { userId: Number(user.id), permissionKey, effect };
        },
    });
}

async function updateUserAccountLifecycle({
    actorUserId,
    requestId = null,
    userId,
    displayName,
    role,
    groupId,
    position,
}) {
    const targetUserId = parsePositiveInteger(userId, 'INVALID_USER_ID', '用户 ID 无效');
    const normalizedRole = role === undefined ? undefined : normalizeManualRole(role);

    return withAuthorizationMutation({
        actorUserId,
        requestId,
        action: 'personnel.account.update',
        rootMutation: normalizedRole !== undefined,
        prepare: async ({ transaction }) => {
            const user = await User.findByPk(targetUserId, { transaction, lock: transaction.LOCK.UPDATE });
            if (!user) throw serviceError(404, 'USER_NOT_FOUND', '用户不存在');
            if (user.isActive === false) throw serviceError(400, 'USER_INACTIVE', '用户已停用');
            if (Number(user.id) === Number(actorUserId) && normalizedRole && normalizedRole !== user.role) {
                throw serviceError(400, 'SELF_ROOT_MUTATION_REJECTED', '不能更改自己的超级管理员角色');
            }

            const crossesAdminBoundary = normalizedRole !== undefined && normalizedRole !== user.role;
            if (crossesAdminBoundary && !canChangeAdminRole(actorUserId)) {
                throw serviceError(403, 'PERSONNEL_ROLE_OWNER_REQUIRED', '只有指定的管理员可以调整管理员身份');
            }

            const before = await serializeUserLifecycleState(user, transaction);
            const additionalAccesses = normalizedRole === 'superadmin' && user.role !== 'superadmin'
                ? await loadActiveAdditionalSupportAccessesForUpdate(user.id, transaction)
                : [];
            const context = { user, before, group: null, resolvedPosition: null, additionalAccesses };

            if (normalizedRole === 'agent' && user.role === 'superadmin') {
                const group = await loadGroupForUpdate(groupId, transaction);
                if (group.isActive !== true) throw serviceError(400, 'GROUP_INACTIVE', '目标分组未启用');
                context.group = group;
                context.resolvedPosition = normalizePositionForGroup(group.kind, position);
            } else if ((normalizedRole === 'agent' || (normalizedRole === undefined && user.role === 'agent'))
                && user.role !== 'superadmin'
                && (groupId !== undefined || position !== undefined)) {
                throw serviceError(400, 'USE_MEMBERSHIP_ENDPOINT', '普通人员分组调整请使用分组移动接口');
            }

            return {
                context,
                details: {
                    target: { type: 'user', userId: Number(user.id) },
                    before,
                    after: buildLifecycleAfterState({ user, displayName, normalizedRole, group: context.group, position: context.resolvedPosition }),
                    additionalSupportAccess: {
                        before: additionalAccesses.map(serializeAdditionalGroupAccess),
                        after: normalizedRole === 'superadmin' && user.role !== 'superadmin' ? [] : additionalAccesses.map(serializeAdditionalGroupAccess),
                    },
                },
            };
        },
        work: async ({ transaction, context }) => {
            const { user, group, resolvedPosition } = context;
            const updates = {};
            if (displayName !== undefined && String(displayName).trim()) updates.displayName = String(displayName).trim();

            if (normalizedRole === 'superadmin' && user.role !== 'superadmin') {
                await revokeAdditionalSupportAccessesForUser(user.id, actorUserId, transaction, context.additionalAccesses);
                if (AnalyticsAccountScopeGrant) {
                    await AnalyticsAccountScopeGrant.destroy({ where: { userId: user.id }, transaction });
                }
                updates.role = 'superadmin';
                updates.department = null;
                await PersonnelGroupMembership.destroy({ where: { userId: user.id }, transaction });
            } else if (normalizedRole === 'agent' && user.role === 'superadmin') {
                updates.role = 'agent';
                updates.department = GROUP_KIND_TO_DEPARTMENT[group.kind];
                await PersonnelGroupMembership.upsert({
                    userId: user.id,
                    groupId: group.id,
                    position: resolvedPosition,
                    allowEmailAssignment: false,
                    createdBy: actorUserId,
                    updatedBy: actorUserId,
                }, { transaction });
            }

            if (Object.keys(updates).length > 0) {
                await user.update(updates, { transaction });
            }
            if (normalizedRole === 'agent' && context.before.role === 'superadmin') {
                await assertLoginCapableSuperadminRemains(transaction);
            }
            return serializeUser(user);
        },
    });
}

async function disableUserAccount({
    actorUserId,
    requestId = null,
    targetUserId,
}) {
    const userId = parsePositiveInteger(targetUserId, 'INVALID_USER_ID', '用户 ID 无效');
    if (Number(userId) === Number(actorUserId)) {
        throw serviceError(400, 'SELF_DISABLE_REJECTED', '不能删除当前登录的账户');
    }

    return withAuthorizationMutation({
        actorUserId,
        requestId,
        action: 'personnel.account.disable',
        rootMutation: true,
        prepare: async ({ transaction }) => {
            const identities = await EmployeeIdentity.findAll({
                where: {
                    state: { [Op.in]: ['active', 'merged'] },
                    [Op.or]: [{ userId }, { mergedIntoUserId: userId }],
                },
                transaction,
                lock: transaction.LOCK.UPDATE,
                order: [['id', 'ASC']],
            });
            const user = await User.findByPk(userId, { transaction, lock: transaction.LOCK.UPDATE });
            if (!user) throw serviceError(404, 'USER_NOT_FOUND', '用户不存在');
            if (identities.some(identity => identity.state === 'merged')) {
                throw serviceError(409, 'MERGED_IDENTITY_TARGET_CANNOT_DISABLE', '该用户存在已合并的工号身份，当前不能停用');
            }
            const membership = await PersonnelGroupMembership.findByPk(userId, {
                transaction,
                lock: transaction.LOCK.UPDATE,
            });
            const additionalAccesses = await loadActiveAdditionalSupportAccessesForUpdate(userId, transaction);
            const directAnalyticsScopes = AnalyticsAccountScopeGrant
                ? await AnalyticsAccountScopeGrant.findAll({
                    where: { userId },
                    attributes: ['accountId'],
                    transaction,
                    raw: true,
                })
                : [];
            return {
                context: { identities, user, membership, additionalAccesses },
                details: {
                    target: { type: 'user', userId },
                    before: await serializeUserLifecycleState(user, transaction),
                    after: {
                        isActive: false,
                        identityState: identities.length > 0 ? 'disabled' : null,
                        membership: membership ? {
                            groupId: String(membership.groupId),
                            position: membership.position || null,
                            allowEmailAssignment: false,
                        } : null,
                    },
                    additionalSupportAccess: {
                        before: additionalAccesses.map(serializeAdditionalGroupAccess),
                        after: [],
                    },
                    clearedAnalyticsScopeAccountIds: directAnalyticsScopes
                        .map(g => Number(g.accountId))
                        .sort((a, b) => a - b),
                },
            };
        },
        work: async ({ transaction, context }) => {
            const { identities, user, membership, additionalAccesses } = context;
            const now = new Date();
            if (membership && membership.allowEmailAssignment === true) {
                await membership.update({
                    allowEmailAssignment: false,
                    updatedBy: actorUserId,
                }, { transaction });
            }
            await revokeAdditionalSupportAccessesForUser(user.id, actorUserId, transaction, additionalAccesses);
            if (AnalyticsAccountScopeGrant) {
                await AnalyticsAccountScopeGrant.destroy({ where: { userId: user.id }, transaction });
            }
            for (const identity of identities) {
                await identity.update({
                    state: 'disabled',
                    userId: null,
                    mergedIntoUserId: null,
                    disabledAt: now,
                    disabledBy: actorUserId,
                }, { transaction });
            }
            await user.update({
                employeeId: null,
                isActive: false,
                deactivatedAt: now,
                deactivatedBy: actorUserId,
            }, { transaction });
            await assertLoginCapableSuperadminRemains(transaction);
            return { success: true, message: '用户已停用' };
        },
    });
}

async function getEffectivePermissions(userId) {
    const snapshot = await getAuthorizationSnapshot(userId);
    return explainEffectivePermissions(snapshot);
}

async function listAuthorizationAudit({ page = 1, limit = 20, action = null, actorUserId = null } = {}) {
    const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
    const safeLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 20));
    const where = { resource: AUTHZ_RESOURCE };
    if (action) where.action = String(action);
    if (actorUserId) where.userId = Number(actorUserId);

    const { count, rows } = await AuditLog.findAndCountAll({
        where,
        order: [['createdAt', 'DESC']],
        limit: safeLimit,
        offset: (safePage - 1) * safeLimit,
        attributes: ['id', 'action', 'userId', 'username', 'details', 'success', 'resourceId', 'createdAt'],
    });

    return {
        logs: rows.map(row => ({
            id: Number(row.id),
            action: row.action,
            actorUserId: row.userId == null ? null : Number(row.userId),
            username: row.username || null,
            success: row.success,
            resourceId: row.resourceId == null ? null : Number(row.resourceId),
            details: row.details || null,
            createdAt: row.createdAt,
        })),
        pagination: {
            page: safePage,
            limit: safeLimit,
            total: count,
            totalPages: Math.ceil(count / safeLimit),
        },
    };
}

module.exports = {
    createManualUserAccount,
    canChangeAdminRole,
    setPermissionOverride,
    updateUserAccountLifecycle,
    disableUserAccount,
    getEffectivePermissions,
    listAuthorizationAudit,
};
