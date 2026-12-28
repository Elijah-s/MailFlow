const {
    PersonnelGroup,
    PersonnelGroupMembership,
    PersonnelAdditionalGroupAccess,
    User,
} = require('../../models');
const {
    GROUP_KINDS,
} = require('../permissionCatalog');
const {
    getAuthorizationSnapshot,
} = require('../authorizationService');
const {
    hasRequiredEmailAssignmentPermissions,
} = require('../../services/emailAssignmentEligibility');
const {
    GROUP_KIND_TO_DEPARTMENT,
    ADDITIONAL_SUPPORT_ACCESS_TYPE,
    withAuthorizationMutation,
    serviceError,
    parsePositiveInteger,
    normalizeExpectedAuthorizationVersion,
    normalizePositionForGroup,
    loadControl,
    loadGroupForUpdate,
    loadSupportGroupForUpdate,
    loadActiveAdditionalSupportAccessesForUpdate,
    revokeAdditionalSupportAccessesForUser,
    serializeGroup,
    serializeUser,
    serializeAdditionalGroupAccess,
    buildAdditionalAccessState,
} = require('./shared');
const {
    getEffectivePermissions,
} = require('./userAccounts');

async function listAdditionalSupportAccesses() {
    const [accesses, control] = await Promise.all([
        PersonnelAdditionalGroupAccess.findAll({
            where: { accessType: ADDITIONAL_SUPPORT_ACCESS_TYPE, isActive: true },
            include: [
                {
                    model: User,
                    as: 'user',
                    attributes: ['id', 'username', 'displayName', 'role', 'department', 'employeeId', 'isActive'],
                },
                {
                    model: PersonnelGroup,
                    as: 'group',
                    attributes: ['id', 'key', 'name', 'kind', 'isSystem', 'isActive'],
                },
            ],
            order: [['userId', 'ASC'], ['id', 'ASC']],
        }),
        loadControl(),
    ]);

    return {
        accesses: accesses.map(serializeAdditionalGroupAccess),
        authorizationVersion: String(control.revision),
    };
}

async function setAdditionalSupportAccess({
    actorUserId,
    requestId = null,
    userId,
    enabled,
    expectedAuthorizationVersion,
}) {
    const targetUserId = parsePositiveInteger(userId, 'INVALID_USER_ID', '用户 ID 无效');
    if (typeof enabled !== 'boolean') {
        throw serviceError(400, 'INVALID_ACCESS_STATE', 'enabled 必须是布尔值');
    }
    const expectedRevision = normalizeExpectedAuthorizationVersion(expectedAuthorizationVersion);
    const action = enabled
        ? 'personnel.additional_support_access.grant'
        : 'personnel.additional_support_access.revoke';

    const result = await withAuthorizationMutation({
        actorUserId,
        requestId,
        action,
        rootMutation: true,
        prepare: async ({ transaction, previousRevision }) => {
            if (expectedRevision !== previousRevision.toString()) {
                throw serviceError(409, 'AUTHORIZATION_VERSION_CONFLICT', '授权版本已变化，请刷新后重试');
            }

            const user = await User.findByPk(targetUserId, {
                transaction,
                lock: transaction.LOCK.UPDATE,
            });
            if (!user) throw serviceError(404, 'USER_NOT_FOUND', '用户不存在');
            if (user.isActive === false) throw serviceError(400, 'USER_INACTIVE', '用户已停用');
            if (user.role !== 'agent') throw serviceError(400, 'ADDITIONAL_ACCESS_TARGET_INVALID', '只有普通人员可以附加支持权限');

            const membership = await PersonnelGroupMembership.findByPk(user.id, {
                transaction,
                lock: transaction.LOCK.UPDATE,
            });
            if (!membership) throw serviceError(400, 'ADDITIONAL_ACCESS_TARGET_INVALID', '目标用户没有人员分组');

            const primaryGroup = await PersonnelGroup.findByPk(membership.groupId, {
                transaction,
                lock: transaction.LOCK.UPDATE,
            });
            if (!primaryGroup || primaryGroup.kind !== GROUP_KINDS.CUSTOMER_SERVICE || primaryGroup.isActive !== true) {
                throw serviceError(400, 'ADDITIONAL_ACCESS_TARGET_INVALID', '附加支持权限只适用于启用中的客服人员');
            }
            if (!['member', 'leader'].includes(membership.position)) {
                throw serviceError(400, 'ADDITIONAL_ACCESS_TARGET_INVALID', '客服人员职位状态无效');
            }

            const supportGroup = await loadSupportGroupForUpdate(transaction);
            const access = await PersonnelAdditionalGroupAccess.findOne({
                where: {
                    userId: targetUserId,
                    groupId: supportGroup.id,
                    accessType: ADDITIONAL_SUPPORT_ACCESS_TYPE,
                },
                transaction,
                lock: transaction.LOCK.UPDATE,
            });
            const currentState = access?.isActive === true;
            const before = serializeAdditionalGroupAccess(access);
            if (currentState === enabled) {
                return {
                    skipMutation: true,
                    context: { user, access, supportGroup, noOp: true },
                };
            }

            return {
                context: { user, access, supportGroup },
                details: {
                    target: { type: 'user', userId: targetUserId },
                    before: { additionalSupportAccess: before },
                    after: {
                        additionalSupportAccess: buildAdditionalAccessState({
                            access,
                            userId: targetUserId,
                            group: supportGroup,
                            enabled,
                            actorUserId,
                        }),
                    },
                },
            };
        },
        work: async ({ transaction, context }) => {
            const { user, access, supportGroup } = context;
            if (context.noOp) {
                return { success: true, changed: false, user: serializeUser(user), access: serializeAdditionalGroupAccess(access) };
            }
            const now = new Date();
            let updatedAccess = access;
            if (enabled) {
                if (updatedAccess) {
                    await updatedAccess.update({
                        isActive: true,
                        grantedBy: actorUserId,
                        revokedBy: null,
                        grantedAt: now,
                        revokedAt: null,
                    }, { transaction });
                } else {
                    updatedAccess = await PersonnelAdditionalGroupAccess.create({
                        userId: user.id,
                        groupId: supportGroup.id,
                        accessType: ADDITIONAL_SUPPORT_ACCESS_TYPE,
                        isActive: true,
                        grantedBy: actorUserId,
                        revokedBy: null,
                        grantedAt: now,
                        revokedAt: null,
                    }, { transaction });
                }
            } else if (updatedAccess) {
                await updatedAccess.update({
                    isActive: false,
                    revokedBy: actorUserId,
                    revokedAt: now,
                }, { transaction });
            }

            return {
                success: true,
                changed: true,
                user: serializeUser(user),
                access: serializeAdditionalGroupAccess(updatedAccess),
            };
        },
    });

    return {
        ...result,
        effectiveAuthorization: await getEffectivePermissions(targetUserId),
    };
}

async function setUserEmailAssignment({
    actorUserId,
    requestId = null,
    userId,
    enabled,
    expectedAuthorizationVersion,
}) {
    const targetUserId = parsePositiveInteger(userId, 'INVALID_USER_ID', '用户 ID 无效');
    if (typeof enabled !== 'boolean') {
        throw serviceError(400, 'INVALID_EMAIL_ASSIGNMENT_STATE', 'enabled 必须是布尔值');
    }
    const expectedRevision = normalizeExpectedAuthorizationVersion(expectedAuthorizationVersion);
    const action = enabled
        ? 'personnel.email_assignment.enable'
        : 'personnel.email_assignment.disable';

    return withAuthorizationMutation({
        actorUserId,
        requestId,
        action,
        rootMutation: true,
        prepare: async ({ transaction, previousRevision }) => {
            if (expectedRevision !== previousRevision.toString()) {
                throw serviceError(409, 'AUTHORIZATION_VERSION_CONFLICT', '授权版本已变化，请刷新后重试');
            }

            const user = await User.findByPk(targetUserId, {
                transaction,
                lock: transaction.LOCK.UPDATE,
            });
            if (!user) throw serviceError(404, 'USER_NOT_FOUND', '用户不存在');
            if (user.role !== 'agent') {
                throw serviceError(400, 'EMAIL_ASSIGNMENT_TARGET_INVALID', '仅支持组普通成员可配置邮件指派开关');
            }

            const membership = await PersonnelGroupMembership.findByPk(user.id, {
                transaction,
                lock: transaction.LOCK.UPDATE,
            });
            if (!membership) {
                throw serviceError(400, 'EMAIL_ASSIGNMENT_TARGET_INVALID', '目标用户没有人员分组');
            }

            const primaryGroup = await loadGroupForUpdate(membership.groupId, transaction);
            const currentEnabled = membership.allowEmailAssignment === true;

            if (enabled) {
                if (user.isActive === false) {
                    throw serviceError(400, 'USER_INACTIVE', '用户已停用');
                }
                if (
                    primaryGroup.kind !== GROUP_KINDS.SUPPORT
                    || primaryGroup.isActive !== true
                    || user.department !== 'support'
                ) {
                    throw serviceError(400, 'EMAIL_ASSIGNMENT_TARGET_INVALID', '只有启用中的支持组人员可以开启接收邮件指派');
                }
                const snapshot = await getAuthorizationSnapshot(user.id, { transaction, user });
                if (!hasRequiredEmailAssignmentPermissions(snapshot.effectivePermissionKeys)) {
                    throw serviceError(
                        400,
                        'EMAIL_ASSIGNMENT_PERMISSION_MISSING',
                        '该支持组当前缺少邮件查看或处理权限，无法开启接收邮件指派'
                    );
                }
            } else if (primaryGroup.kind !== GROUP_KINDS.SUPPORT && !currentEnabled) {
                throw serviceError(400, 'EMAIL_ASSIGNMENT_TARGET_INVALID', '仅支持组人员可配置邮件指派开关');
            }

            if (currentEnabled === enabled) {
                return {
                    skipMutation: true,
                    context: { user, membership, primaryGroup, noOp: true },
                };
            }

            return {
                context: { user, membership, primaryGroup, noOp: false },
                details: {
                    target: { type: 'user', userId: targetUserId },
                    group: {
                        id: String(primaryGroup.id),
                        key: primaryGroup.key,
                        name: primaryGroup.name,
                        kind: primaryGroup.kind,
                    },
                    before: { allowEmailAssignment: currentEnabled },
                    after: { allowEmailAssignment: enabled },
                },
            };
        },
        work: async ({ transaction, revision, context }) => {
            const { user, membership, noOp } = context;
            if (noOp) {
                return {
                    success: true,
                    changed: false,
                    userId: Number(user.id),
                    allowEmailAssignment: membership.allowEmailAssignment === true,
                    authorizationVersion: revision.toString(),
                };
            }

            await membership.update({
                allowEmailAssignment: enabled,
                updatedBy: actorUserId,
            }, { transaction });

            return {
                success: true,
                changed: true,
                userId: Number(user.id),
                allowEmailAssignment: enabled,
                authorizationVersion: revision.toString(),
            };
        },
    });
}

async function moveUserMembership({
    actorUserId,
    requestId = null,
    userId,
    groupId,
    position,
    effectivePermissionsLoader = getEffectivePermissions,
}) {
    const result = await withAuthorizationMutation({
        actorUserId,
        requestId,
        action: 'personnel.membership.move',
        prepare: async ({ transaction }) => {
            const [group, user] = await Promise.all([
                loadGroupForUpdate(groupId, transaction),
                User.findByPk(userId, { transaction, lock: transaction.LOCK.UPDATE }),
            ]);
            if (!user) throw serviceError(404, 'USER_NOT_FOUND', '用户不存在');
            if (user.isActive === false) throw serviceError(400, 'USER_INACTIVE', '用户已停用');
            if (user.role === 'superadmin') {
                throw serviceError(400, 'ROOT_MEMBERSHIP_NOT_ALLOWED', '超级管理员不属于人员分组');
            }
            if (group.isActive !== true) throw serviceError(400, 'GROUP_INACTIVE', '目标分组未启用');

            const resolvedPosition = normalizePositionForGroup(group.kind, position);
            const existingMembership = await PersonnelGroupMembership.findByPk(user.id, { transaction, lock: transaction.LOCK.UPDATE });
            const additionalAccesses = await loadActiveAdditionalSupportAccessesForUpdate(user.id, transaction);
            const shouldRevokeAdditionalSupportAccess = group.kind !== GROUP_KINDS.CUSTOMER_SERVICE;
            const sameSupportGroup = group.kind === GROUP_KINDS.SUPPORT
                && existingMembership
                && String(existingMembership.groupId) === String(group.id);
            const nextAllowEmailAssignment = sameSupportGroup
                ? existingMembership.allowEmailAssignment === true
                : false;
            const before = existingMembership ? {
                groupId: String(existingMembership.groupId),
                position: existingMembership.position || null,
                allowEmailAssignment: existingMembership.allowEmailAssignment === true,
                department: user.department || null,
            } : null;
            const after = {
                groupId: String(group.id),
                position: resolvedPosition,
                allowEmailAssignment: nextAllowEmailAssignment,
                department: GROUP_KIND_TO_DEPARTMENT[group.kind],
            };
            return {
                context: {
                    group,
                    user,
                    resolvedPosition,
                    nextAllowEmailAssignment,
                    additionalAccesses,
                    shouldRevokeAdditionalSupportAccess,
                },
                details: {
                    target: { type: 'user', userId: Number(user.id) },
                    before,
                    after,
                    additionalSupportAccess: {
                        before: additionalAccesses.map(serializeAdditionalGroupAccess),
                        after: shouldRevokeAdditionalSupportAccess ? [] : additionalAccesses.map(serializeAdditionalGroupAccess),
                    },
                },
            };
        },
        work: async ({ transaction, context }) => {
            const { group, user, resolvedPosition, nextAllowEmailAssignment } = context;
            if (context.shouldRevokeAdditionalSupportAccess) {
                await revokeAdditionalSupportAccessesForUser(user.id, actorUserId, transaction, context.additionalAccesses);
            }
            await PersonnelGroupMembership.upsert({
                userId: user.id,
                groupId: group.id,
                position: resolvedPosition,
                allowEmailAssignment: nextAllowEmailAssignment,
                updatedBy: actorUserId,
                createdBy: actorUserId,
            }, { transaction });
            await user.update({
                role: 'agent',
                department: GROUP_KIND_TO_DEPARTMENT[group.kind],
            }, { transaction });

            return {
                success: true,
                user: serializeUser(user),
                membership: {
                    group: serializeGroup(group),
                    position: resolvedPosition,
                    allowEmailAssignment: nextAllowEmailAssignment,
                },
            };
        },
    });
    return {
        ...result,
        effectiveAuthorization: await effectivePermissionsLoader(userId),
    };
}

module.exports = {
    listAdditionalSupportAccesses,
    setAdditionalSupportAccess,
    setUserEmailAssignment,
    moveUserMembership,
};
