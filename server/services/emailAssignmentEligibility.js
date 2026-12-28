const { Op } = require('sequelize');
const {
    GROUP_KINDS,
    TIERS,
    getPermissionCatalogByKey,
} = require('../authorization/permissionCatalog');

const INVALID_ASSIGNEE_CODE = 'INVALID_ASSIGNEE';
const INVALID_ASSIGNEE_MESSAGE = '该人员当前无法接收指派，请重新选择';
const MAX_PG_INT4 = 2147483647;
const CANONICAL_POSITIVE_INT_PATTERN = /^[1-9]\d{0,9}$/;
const REQUIRED_SUPPORT_ASSIGNMENT_PERMISSIONS = Object.freeze(['email:view', 'email:write']);

function createInvalidAssigneeError(message = INVALID_ASSIGNEE_MESSAGE) {
    const error = new Error(message);
    error.status = 400;
    error.code = INVALID_ASSIGNEE_CODE;
    return error;
}

function normalizeAssigneeIdInput(rawValue, { allowNull = true } = {}) {
    if (rawValue === null) {
        if (allowNull) return null;
        throw createInvalidAssigneeError();
    }
    if (rawValue === undefined || typeof rawValue === 'boolean' || typeof rawValue === 'object') {
        throw createInvalidAssigneeError();
    }
    if (typeof rawValue === 'number') {
        if (!Number.isSafeInteger(rawValue) || rawValue <= 0 || rawValue > MAX_PG_INT4) {
            throw createInvalidAssigneeError();
        }
        return rawValue;
    }
    if (typeof rawValue === 'string') {
        if (!CANONICAL_POSITIVE_INT_PATTERN.test(rawValue)) {
            throw createInvalidAssigneeError();
        }
        const parsed = Number(rawValue);
        if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > MAX_PG_INT4) {
            throw createInvalidAssigneeError();
        }
        return parsed;
    }
    throw createInvalidAssigneeError();
}

function hasRequiredEmailAssignmentPermissions(permissionKeys) {
    if (!permissionKeys) return false;
    const keySet = permissionKeys instanceof Set
        ? permissionKeys
        : new Set(Array.isArray(permissionKeys) ? permissionKeys : []);
    return REQUIRED_SUPPORT_ASSIGNMENT_PERMISSIONS.every(key => keySet.has(key));
}

function extractBasePermissionKeysFromGroup(group) {
    const catalog = getPermissionCatalogByKey();
    const permissions = Array.isArray(group?.permissions) ? group.permissions : [];
    const keys = new Set();
    for (const grant of permissions) {
        if (grant?.tier === TIERS.BASE && catalog.has(grant?.permissionKey)) {
            keys.add(grant.permissionKey);
        }
    }
    return keys;
}

function evaluateEmailAssignmentEligibility({
    user,
    membership,
    group,
    effectivePermissionKeys = null,
} = {}) {
    if (!user) {
        return {
            eligible: false,
            reason: 'USER_NOT_FOUND',
            groupKind: null,
            groupId: null,
            groupName: null,
            allowEmailAssignment: false,
        };
    }

    const allowEmailAssignment = membership?.allowEmailAssignment === true;
    const groupKind = group?.kind || null;
    const groupId = group?.id == null ? null : String(group.id);
    const groupName = group?.name || null;

    if (user.isActive === false) {
        return {
            eligible: false,
            reason: 'USER_INACTIVE',
            groupKind,
            groupId,
            groupName,
            allowEmailAssignment,
        };
    }

    if (user.role !== 'agent') {
        return {
            eligible: false,
            reason: 'NON_AGENT_ROLE',
            groupKind,
            groupId,
            groupName,
            allowEmailAssignment,
        };
    }

    if (!membership || !group) {
        return {
            eligible: false,
            reason: 'MISSING_MEMBERSHIP',
            groupKind,
            groupId,
            groupName,
            allowEmailAssignment,
        };
    }

    if (group.isActive !== true) {
        return {
            eligible: false,
            reason: 'GROUP_INACTIVE',
            groupKind,
            groupId,
            groupName,
            allowEmailAssignment,
        };
    }

    if (groupKind === GROUP_KINDS.CUSTOMER_SERVICE) {
        const position = membership.position || null;
        if (user.department !== 'agent') {
            return {
                eligible: false,
                reason: 'DEPARTMENT_MISMATCH',
                groupKind,
                groupId,
                groupName,
                allowEmailAssignment,
            };
        }
        if (!['member', 'leader'].includes(position)) {
            return {
                eligible: false,
                reason: 'INVALID_POSITION',
                groupKind,
                groupId,
                groupName,
                allowEmailAssignment,
            };
        }
        return {
            eligible: true,
            reason: null,
            groupKind,
            groupId,
            groupName,
            allowEmailAssignment,
        };
    }

    if (groupKind === GROUP_KINDS.SUPPORT) {
        const position = membership.position || null;
        if (user.department !== 'support') {
            return {
                eligible: false,
                reason: 'DEPARTMENT_MISMATCH',
                groupKind,
                groupId,
                groupName,
                allowEmailAssignment,
            };
        }
        if (position !== null) {
            return {
                eligible: false,
                reason: 'INVALID_POSITION',
                groupKind,
                groupId,
                groupName,
                allowEmailAssignment,
            };
        }
        if (!allowEmailAssignment) {
            return {
                eligible: false,
                reason: 'SUPPORT_OPT_IN_DISABLED',
                groupKind,
                groupId,
                groupName,
                allowEmailAssignment,
            };
        }
        const permissionKeys = effectivePermissionKeys || extractBasePermissionKeysFromGroup(group);
        if (!hasRequiredEmailAssignmentPermissions(permissionKeys)) {
            return {
                eligible: false,
                reason: 'MISSING_EMAIL_PERMISSIONS',
                groupKind,
                groupId,
                groupName,
                allowEmailAssignment,
            };
        }
        return {
            eligible: true,
            reason: null,
            groupKind,
            groupId,
            groupName,
            allowEmailAssignment,
        };
    }

    return {
        eligible: false,
        reason: 'UNSUPPORTED_GROUP_KIND',
        groupKind,
        groupId,
        groupName,
        allowEmailAssignment,
    };
}

async function loadEligibleAssignees({ models = require('../models'), transaction } = {}) {
    const {
        User,
        PersonnelGroup,
        PersonnelGroupMembership,
        PersonnelGroupPermission,
    } = models;

    const users = await User.findAll({
        where: {
            role: 'agent',
            department: { [Op.in]: ['agent', 'support'] },
            isActive: true,
        },
        attributes: ['id', 'username', 'displayName', 'role', 'department', 'isActive'],
        include: [
            {
                model: PersonnelGroupMembership,
                as: 'personnelGroupMembership',
                required: true,
                attributes: ['groupId', 'position', 'allowEmailAssignment'],
                include: [
                    {
                        model: PersonnelGroup,
                        as: 'group',
                        required: true,
                        attributes: ['id', 'name', 'kind', 'isActive'],
                        where: {
                            kind: { [Op.in]: [GROUP_KINDS.CUSTOMER_SERVICE, GROUP_KINDS.SUPPORT] },
                            isActive: true,
                        },
                        include: [
                            {
                                model: PersonnelGroupPermission,
                                as: 'permissions',
                                required: false,
                                attributes: ['permissionKey', 'tier'],
                            },
                        ],
                    },
                ],
            },
        ],
        order: [['displayName', 'ASC'], ['id', 'ASC']],
        transaction,
    });

    const eligible = [];
    for (const user of users) {
        const plain = user?.toJSON ? user.toJSON() : user;
        const membership = plain.personnelGroupMembership || null;
        const group = membership?.group || null;
        const verdict = evaluateEmailAssignmentEligibility({
            user: plain,
            membership,
            group,
        });
        if (!verdict.eligible) continue;
        eligible.push({
            user: plain,
            membership,
            group,
            eligibility: verdict,
        });
    }
    return eligible;
}

async function getEmailAssignmentEligibilityForUser(userId, { models = require('../models'), transaction } = {}) {
    const normalizedId = Number(userId);
    if (!Number.isInteger(normalizedId) || normalizedId <= 0) {
        return evaluateEmailAssignmentEligibility({ user: null });
    }

    const {
        User,
        PersonnelGroup,
        PersonnelGroupMembership,
        PersonnelGroupPermission,
    } = models;

    const user = await User.findByPk(normalizedId, {
        attributes: ['id', 'username', 'displayName', 'role', 'department', 'isActive'],
        transaction,
    });
    if (!user) {
        return {
            ...evaluateEmailAssignmentEligibility({ user: null }),
            user: null,
            membership: null,
            group: null,
        };
    }

    const membership = await PersonnelGroupMembership.findByPk(normalizedId, {
        attributes: ['userId', 'groupId', 'position', 'allowEmailAssignment'],
        transaction,
    });
    const group = membership
        ? await PersonnelGroup.findByPk(membership.groupId, {
            attributes: ['id', 'key', 'name', 'kind', 'isActive'],
            include: PersonnelGroupPermission
                ? [{
                    model: PersonnelGroupPermission,
                    as: 'permissions',
                    required: false,
                    attributes: ['permissionKey', 'tier'],
                }]
                : [],
            transaction,
        })
        : null;

    const verdict = evaluateEmailAssignmentEligibility({
        user,
        membership,
        group,
    });
    return {
        ...verdict,
        user,
        membership,
        group,
    };
}

function inferGroupKindFromUserFallback(user) {
    if (!user) return null;
    if (user.role === 'superadmin') return 'superadmin';
    if (user.department === 'agent') return GROUP_KINDS.CUSTOMER_SERVICE;
    if (user.department === 'support') return GROUP_KINDS.SUPPORT;
    if (user.department === 'operations') return GROUP_KINDS.OPERATIONS;
    return null;
}

async function resolveUserGroupSnapshot(userId, { models = require('../models'), transaction } = {}) {
    const normalizedId = Number(userId);
    if (!Number.isInteger(normalizedId) || normalizedId <= 0) {
        return { groupKind: null, groupId: null };
    }
    const { User, PersonnelGroup, PersonnelGroupMembership } = models || {};
    if (!User?.findByPk) {
        return { groupKind: null, groupId: null };
    }

    const user = await User.findByPk(normalizedId, {
        attributes: ['id', 'role', 'department'],
        transaction,
    });
    if (!user) {
        return { groupKind: null, groupId: null };
    }
    if (user.role === 'superadmin') {
        return { groupKind: 'superadmin', groupId: null };
    }
    if (PersonnelGroupMembership?.findByPk && PersonnelGroup?.findByPk) {
        const membership = await PersonnelGroupMembership.findByPk(normalizedId, {
            attributes: ['groupId'],
            transaction,
        });
        if (membership?.groupId != null) {
            const group = await PersonnelGroup.findByPk(membership.groupId, {
                attributes: ['id', 'kind'],
                transaction,
            });
            if (group?.kind) {
                return {
                    groupKind: group.kind,
                    groupId: String(group.id),
                };
            }
        }
    }
    return {
        groupKind: inferGroupKindFromUserFallback(user),
        groupId: null,
    };
}

module.exports = {
    createInvalidAssigneeError,
    normalizeAssigneeIdInput,
    hasRequiredEmailAssignmentPermissions,
    evaluateEmailAssignmentEligibility,
    loadEligibleAssignees,
    getEmailAssignmentEligibilityForUser,
    inferGroupKindFromUserFallback,
    resolveUserGroupSnapshot,
};
