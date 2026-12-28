'use strict';

/**
 * AnalyticsAccountScopeGrants Service
 *
 * Authorization boundary:
 * - Governs the entire Analytics / Reporting / Statistics / Dispute / Reply-Audit /
 *   AI-Chat / External-API-Log boundary (endpoints rooted in analytics:view,
 *   analytics:manage, analytics:prompt:manage, dispute:view, dispute:query,
 *   reply-audit:view, ai:chat:use, external-api:view, external-api:manage).
 * - SuperAdmin (authorization.isRoot === true) automatically has access to all
 *   operational mailboxes.
 * - Non-root users are fail-closed: access is granted ONLY for operational mailboxes
 *   explicitly bound to their active primary group, active additional support group,
 *   or direct userId grant in AnalyticsAccountScopeGrants.
 * - Mail Inbox (email:view) and Quality Review (quality-review:*) intentionally
 *   remain on their separate operational permission boundary.
 */

const { Op } = require('sequelize');
const defaultModels = require('../models');
const {
    assertMailAccountOperational,
    isMailAccountRemoved,
} = require('./mailAccountLifecycleService');

const ANALYTICS_ACCOUNT_SCOPE_DENIED = 'ANALYTICS_ACCOUNT_SCOPE_DENIED';
const ACCOUNT_ID_REQUIRED = 'ACCOUNT_ID_REQUIRED';

class AnalyticsScopeError extends Error {
    constructor(statusCode, code, message) {
        super(message);
        this.name = 'AnalyticsScopeError';
        this.statusCode = statusCode;
        this.status = statusCode;
        this.code = code;
    }
}

function parsePositiveInt(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'number') {
        return Number.isSafeInteger(value) && value > 0 ? value : null;
    }
    const raw = String(value).trim();
    if (!/^[1-9][0-9]*$/.test(raw)) return null;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function isUserAuthorizationReady(user) {
    return Boolean(user && user.authorization && user.authorization.state === 'ready');
}

function isRootUser(user) {
    return isUserAuthorizationReady(user) && user.authorization.isRoot === true;
}

function extractAuthorizedGroupIds(user) {
    if (!isUserAuthorizationReady(user)) return [];
    const ids = new Set();
    const primaryGroupId = parsePositiveInt(user.authorization.group?.id);
    if (primaryGroupId !== null) ids.add(primaryGroupId);

    const additionalGroups = Array.isArray(user.authorization.additionalGroups)
        ? user.authorization.additionalGroups
        : [];
    for (const item of additionalGroups) {
        const id = parsePositiveInt(item?.id ?? item?.groupId);
        if (id !== null) ids.add(id);
    }
    return [...ids];
}

async function getAuthorizedAnalyticsAccountIds(user, options = {}) {
    const models = options.models || defaultModels;
    const transaction = options.transaction;

    if (!isUserAuthorizationReady(user)) return [];

    const operationalAccounts = await models.MailAccount.findAll({
        where: { removedAt: null },
        attributes: ['id'],
        order: [['id', 'ASC']],
        transaction,
        raw: true,
    });
    const operationalIds = operationalAccounts
        .map(row => parsePositiveInt(row.id))
        .filter(id => id !== null);

    if (operationalIds.length === 0) return [];
    if (isRootUser(user)) return operationalIds;

    const userId = parsePositiveInt(user.id);
    const groupIds = extractAuthorizedGroupIds(user);
    const orClauses = [];
    if (userId !== null) orClauses.push({ userId });
    if (groupIds.length > 0) orClauses.push({ groupId: { [Op.in]: groupIds } });
    if (orClauses.length === 0) return [];

    const grants = await models.AnalyticsAccountScopeGrant.findAll({
        where: {
            accountId: { [Op.in]: operationalIds },
            [Op.or]: orClauses,
        },
        attributes: ['accountId'],
        transaction,
        raw: true,
    });

    const operationalSet = new Set(operationalIds);
    const allowed = new Set();
    for (const grant of grants) {
        const accountId = parsePositiveInt(grant.accountId);
        if (accountId !== null && operationalSet.has(accountId)) {
            allowed.add(accountId);
        }
    }
    return operationalIds.filter(id => allowed.has(id));
}

async function getAuthorizedAnalyticsAccounts(user, options = {}) {
    const models = options.models || defaultModels;
    const transaction = options.transaction;
    const allowedIds = await getAuthorizedAnalyticsAccountIds(user, { models, transaction });
    if (allowedIds.length === 0) return [];

    return models.MailAccount.findAll({
        where: {
            id: { [Op.in]: allowedIds },
            removedAt: null,
        },
        attributes: ['id', 'email', 'externalCode', 'isActive', 'aiReplySignatureName'],
        order: [['id', 'ASC']],
        transaction,
    });
}

async function assertAnalyticsAccountAccess(user, rawAccountId, options = {}) {
    const models = options.models || defaultModels;
    const transaction = options.transaction;
    const accountId = parsePositiveInt(rawAccountId);
    if (accountId === null) {
        throw new AnalyticsScopeError(400, ACCOUNT_ID_REQUIRED, '请选择有效的业务线邮箱');
    }

    const account = options.account || await models.MailAccount.findByPk(accountId, {
        attributes: ['id', 'email', 'externalCode', 'isActive', 'removedAt'],
        transaction,
    });
    assertMailAccountOperational(account);

    if (!isUserAuthorizationReady(user)) {
        throw new AnalyticsScopeError(
            403,
            ANALYTICS_ACCOUNT_SCOPE_DENIED,
            '您没有该业务线邮箱的数据分析权限，请联系管理员授权',
        );
    }

    if (isRootUser(user)) {
        return account;
    }

    const userId = parsePositiveInt(user.id);
    const groupIds = extractAuthorizedGroupIds(user);
    const orClauses = [];
    if (userId !== null) orClauses.push({ userId });
    if (groupIds.length > 0) orClauses.push({ groupId: { [Op.in]: groupIds } });

    if (orClauses.length === 0) {
        throw new AnalyticsScopeError(
            403,
            ANALYTICS_ACCOUNT_SCOPE_DENIED,
            '您没有该业务线邮箱的数据分析权限，请联系管理员授权',
        );
    }

    const grant = await models.AnalyticsAccountScopeGrant.findOne({
        where: {
            accountId,
            [Op.or]: orClauses,
        },
        attributes: ['id'],
        transaction,
        raw: true,
    });

    if (!grant) {
        throw new AnalyticsScopeError(
            403,
            ANALYTICS_ACCOUNT_SCOPE_DENIED,
            '您没有该业务线邮箱的数据分析权限，请联系管理员授权',
        );
    }

    return account;
}

function sendAnalyticsScopeError(res, error) {
    if (error instanceof AnalyticsScopeError) {
        res.status(error.statusCode).json({
            error: error.message,
            code: error.code,
        });
        return true;
    }
    return false;
}

function normalizeAccountIdList(rawAccountIds) {
    if (!Array.isArray(rawAccountIds)) {
        throw new AnalyticsScopeError(400, 'INVALID_ACCOUNT_IDS', 'accountIds 必须是邮箱编号数组');
    }
    const ids = new Set();
    for (const item of rawAccountIds) {
        const parsed = parsePositiveInt(item);
        if (parsed === null) {
            throw new AnalyticsScopeError(400, 'INVALID_ACCOUNT_IDS', '存在无效的邮箱编号');
        }
        ids.add(parsed);
    }
    return [...ids].sort((a, b) => a - b);
}

async function assertAllAccountsOperational(accountIds, { models, transaction }) {
    if (accountIds.length === 0) return [];
    const accounts = await models.MailAccount.findAll({
        where: { id: { [Op.in]: accountIds } },
        attributes: ['id', 'email', 'externalCode', 'removedAt'],
        transaction,
    });
    if (accounts.length !== accountIds.length) {
        throw new AnalyticsScopeError(400, 'ACCOUNT_NOT_FOUND', '包含不存在的邮箱账号');
    }
    for (const account of accounts) {
        if (isMailAccountRemoved(account)) {
            throw new AnalyticsScopeError(409, 'ACCOUNT_REMOVED', `邮箱 ${account.email} 已下线，无法授权`);
        }
    }
    return accounts;
}

async function listAnalyticsScopeOverview(options = {}) {
    const models = options.models || defaultModels;
    const [accounts, groups, users, grants] = await Promise.all([
        models.MailAccount.findAll({
            where: { removedAt: null },
            attributes: ['id', 'email', 'externalCode', 'isActive'],
            order: [['id', 'ASC']],
            raw: true,
        }),
        models.PersonnelGroup.findAll({
            where: { isActive: true },
            attributes: ['id', 'key', 'name', 'kind', 'isActive'],
            include: [{
                model: models.PersonnelGroupMembership,
                as: 'memberships',
                attributes: ['userId'],
            }],
            order: [['id', 'ASC']],
        }),
        models.User.findAll({
            where: { isActive: true, role: { [Op.ne]: 'superadmin' } },
            attributes: ['id', 'username', 'displayName', 'role', 'department', 'employeeId'],
            include: [
                {
                    model: models.PersonnelGroupMembership,
                    as: 'personnelGroupMembership',
                    attributes: ['groupId', 'position'],
                    required: false,
                },
                {
                    model: models.PersonnelAdditionalGroupAccess,
                    as: 'additionalGroupAccesses',
                    where: { isActive: true },
                    attributes: ['groupId'],
                    required: false,
                },
            ],
            order: [['id', 'ASC']],
        }),
        models.AnalyticsAccountScopeGrant.findAll({
            attributes: ['id', 'accountId', 'groupId', 'userId', 'createdBy', 'createdAt'],
            order: [['id', 'ASC']],
            raw: true,
        }),
    ]);

    const groupGrantMap = new Map();
    const userGrantMap = new Map();
    const operationalIdSet = new Set(accounts.map(a => Number(a.id)));

    for (const grant of grants) {
        const accountId = Number(grant.accountId);
        if (!operationalIdSet.has(accountId)) continue;
        if (grant.groupId != null) {
            const gid = Number(grant.groupId);
            if (!groupGrantMap.has(gid)) groupGrantMap.set(gid, []);
            groupGrantMap.get(gid).push(accountId);
        } else if (grant.userId != null) {
            const uid = Number(grant.userId);
            if (!userGrantMap.has(uid)) userGrantMap.set(uid, []);
            userGrantMap.get(uid).push(accountId);
        }
    }

    const groupNameById = new Map(groups.map(g => [Number(g.id), g.name]));

    return {
        accounts: accounts.map(a => ({
            id: Number(a.id),
            email: a.email,
            externalCode: a.externalCode || null,
            isActive: Boolean(a.isActive),
        })),
        groups: groups.map(g => {
            const gid = Number(g.id);
            const accountIds = [...new Set(groupGrantMap.get(gid) || [])].sort((a, b) => a - b);
            return {
                id: gid,
                key: g.key,
                name: g.name,
                kind: g.kind,
                memberCount: Array.isArray(g.memberships) ? g.memberships.length : 0,
                accountIds,
            };
        }),
        users: users.map(u => {
            const uid = Number(u.id);
            const primaryGroupId = parsePositiveInt(u.personnelGroupMembership?.groupId);
            const additionalGroupIds = (u.additionalGroupAccesses || [])
                .map(a => parsePositiveInt(a.groupId))
                .filter(id => id !== null);
            const inheritedSet = new Set();
            if (primaryGroupId !== null) {
                for (const accId of groupGrantMap.get(primaryGroupId) || []) inheritedSet.add(accId);
            }
            for (const addGid of additionalGroupIds) {
                for (const accId of groupGrantMap.get(addGid) || []) inheritedSet.add(accId);
            }
            const directAccountIds = [...new Set(userGrantMap.get(uid) || [])].sort((a, b) => a - b);
            const inheritedAccountIds = [...inheritedSet].sort((a, b) => a - b);
            const effectiveAccountIds = [...new Set([...inheritedAccountIds, ...directAccountIds])].sort((a, b) => a - b);
            return {
                id: uid,
                username: u.username,
                displayName: u.displayName,
                employeeId: u.employeeId || null,
                primaryGroupId,
                primaryGroupName: primaryGroupId !== null ? (groupNameById.get(primaryGroupId) || null) : null,
                directAccountIds,
                inheritedAccountIds,
                effectiveAccountIds,
            };
        }),
    };
}

async function replaceGroupAnalyticsScopes({ actorUser, groupId, accountIds, requestInfo = {}, options = {} }) {
    const models = options.models || defaultModels;
    const sequelizeInstance = options.sequelize || models.sequelize;
    const parsedGroupId = parsePositiveInt(groupId);
    if (parsedGroupId === null) {
        throw new AnalyticsScopeError(400, 'INVALID_GROUP_ID', '分组编号无效');
    }
    const normalizedIds = normalizeAccountIdList(accountIds);

    return sequelizeInstance.transaction(async transaction => {
        const group = await models.PersonnelGroup.findByPk(parsedGroupId, {
            transaction,
            lock: transaction.LOCK?.UPDATE,
        });
        if (!group) {
            throw new AnalyticsScopeError(404, 'GROUP_NOT_FOUND', '人员分组不存在');
        }
        if (group.isActive !== true) {
            throw new AnalyticsScopeError(409, 'GROUP_INACTIVE', '已停用的分组不能修改业务线授权');
        }
        await assertAllAccountsOperational(normalizedIds, { models, transaction });

        const existing = await models.AnalyticsAccountScopeGrant.findAll({
            where: { groupId: parsedGroupId },
            attributes: ['accountId'],
            transaction,
            raw: true,
        });
        const beforeAccountIds = existing.map(r => Number(r.accountId)).sort((a, b) => a - b);

        await models.AnalyticsAccountScopeGrant.destroy({
            where: { groupId: parsedGroupId },
            transaction,
        });

        if (normalizedIds.length > 0) {
            await models.AnalyticsAccountScopeGrant.bulkCreate(
                normalizedIds.map(accountId => ({
                    accountId,
                    groupId: parsedGroupId,
                    userId: null,
                    createdBy: parsePositiveInt(actorUser?.id),
                })),
                { transaction },
            );
        }

        await models.AuditLog.create({
            action: 'analytics_scope_group_updated',
            userId: parsePositiveInt(actorUser?.id),
            username: actorUser?.username || null,
            ipAddress: requestInfo.ipAddress || null,
            userAgent: requestInfo.userAgent ? String(requestInfo.userAgent).slice(0, 255) : null,
            details: {
                groupId: parsedGroupId,
                groupName: group.name,
                beforeAccountIds,
                afterAccountIds: normalizedIds,
            },
            success: true,
            resource: 'analytics_scope',
            resourceId: parsedGroupId,
        }, { transaction });

        return {
            groupId: parsedGroupId,
            groupName: group.name,
            accountIds: normalizedIds,
        };
    });
}

async function replaceUserAnalyticsScopes({ actorUser, userId, accountIds, requestInfo = {}, options = {} }) {
    const models = options.models || defaultModels;
    const sequelizeInstance = options.sequelize || models.sequelize;
    const parsedUserId = parsePositiveInt(userId);
    if (parsedUserId === null) {
        throw new AnalyticsScopeError(400, 'INVALID_USER_ID', '用户编号无效');
    }
    const normalizedIds = normalizeAccountIdList(accountIds);

    return sequelizeInstance.transaction(async transaction => {
        const targetUser = await models.User.findByPk(parsedUserId, {
            attributes: ['id', 'username', 'displayName', 'role', 'isActive'],
            transaction,
            lock: transaction.LOCK?.UPDATE,
        });
        if (!targetUser) {
            throw new AnalyticsScopeError(404, 'USER_NOT_FOUND', '用户不存在');
        }
        if (targetUser.isActive === false) {
            throw new AnalyticsScopeError(409, 'USER_INACTIVE', '已停用的用户不能修改业务线授权');
        }
        if (targetUser.role === 'superadmin') {
            throw new AnalyticsScopeError(400, 'ROOT_SCOPE_IMPLICIT', '超级管理员默认拥有全部业务线权限，无需单独配置');
        }
        await assertAllAccountsOperational(normalizedIds, { models, transaction });

        const existing = await models.AnalyticsAccountScopeGrant.findAll({
            where: { userId: parsedUserId },
            attributes: ['accountId'],
            transaction,
            raw: true,
        });
        const beforeAccountIds = existing.map(r => Number(r.accountId)).sort((a, b) => a - b);

        await models.AnalyticsAccountScopeGrant.destroy({
            where: { userId: parsedUserId },
            transaction,
        });

        if (normalizedIds.length > 0) {
            await models.AnalyticsAccountScopeGrant.bulkCreate(
                normalizedIds.map(accountId => ({
                    accountId,
                    groupId: null,
                    userId: parsedUserId,
                    createdBy: parsePositiveInt(actorUser?.id),
                })),
                { transaction },
            );
        }

        await models.AuditLog.create({
            action: 'analytics_scope_user_updated',
            userId: parsePositiveInt(actorUser?.id),
            username: actorUser?.username || null,
            ipAddress: requestInfo.ipAddress || null,
            userAgent: requestInfo.userAgent ? String(requestInfo.userAgent).slice(0, 255) : null,
            details: {
                targetUserId: parsedUserId,
                targetUsername: targetUser.username,
                beforeAccountIds,
                afterAccountIds: normalizedIds,
            },
            success: true,
            resource: 'analytics_scope',
            resourceId: parsedUserId,
        }, { transaction });

        return {
            userId: parsedUserId,
            username: targetUser.username,
            accountIds: normalizedIds,
        };
    });
}

module.exports = {
    ACCOUNT_ID_REQUIRED,
    parsePositiveInt,
    isRootUser,
    getAuthorizedAnalyticsAccountIds,
    getAuthorizedAnalyticsAccounts,
    assertAnalyticsAccountAccess,
    sendAnalyticsScopeError,
    listAnalyticsScopeOverview,
    replaceGroupAnalyticsScopes,
    replaceUserAnalyticsScopes,
};
