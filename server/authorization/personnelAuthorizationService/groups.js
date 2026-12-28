const {
    sequelize,
    AnalyticsAccountScopeGrant,
    PersonnelGroup,
    PersonnelGroupPermission,
    PersonnelGroupMembership,
    User,
} = require('../../models');
const {
    GROUP_KINDS,
} = require('../permissionCatalog');
const {
    validateRawGrantSet,
    filterStoredGrants,
} = require('../authorizationService');
const {
    lockAuthorizationStateShared,
    withAuthorizationMutation,
    loadControl,
    loadGroup,
    loadGroupForUpdate,
    serializeGroup,
    serializeUser,
    serializePermissionGrants,
    assertMutableCustomerServiceGroup,
    assertVersion,
    assertGroupCanBeDisabled,
    assertGroupCanBeDeleted,
    serviceError,
    assertNonEmptyName,
    normalizeOptionalText,
    normalizeGrantPayload,
    preserveHiddenGrants,
    getRuntimePermissionKeySet,
    buildUniqueGroupKey,
} = require('./shared');

async function listGroups() {
    const [groups, control] = await Promise.all([
        PersonnelGroup.findAll({
            include: [
                { model: PersonnelGroupPermission, as: 'permissions' },
                { model: PersonnelGroupMembership, as: 'memberships', attributes: ['userId', 'position'] },
            ],
            order: [['kind', 'ASC'], ['name', 'ASC']],
        }),
        loadControl(),
    ]);

    return groups.map(group => serializeGroup(group, control));
}

async function getGroup(id) {
    const [group, control] = await Promise.all([
        loadGroup(id),
        loadControl(),
    ]);
    return serializeGroup(group, control);
}

function serializeGroupMembers(group) {
    return group.memberships
        .filter(membership => membership.user)
        .map(membership => ({
            userId: Number(membership.userId),
            position: membership.position || null,
            allowEmailAssignment: membership.allowEmailAssignment === true,
            user: serializeUser(membership.user),
        }))
        .sort((left, right) => String(left.user.displayName).localeCompare(String(right.user.displayName)));
}

function memberJoin() {
    return [{
        model: PersonnelGroupMembership,
        as: 'memberships',
        include: [{
            model: User,
            as: 'user',
            attributes: ['id', 'username', 'displayName', 'role', 'department', 'employeeId', 'isActive'],
        }],
    }];
}

async function listAllGroupMembers() {
    return sequelize.transaction(async transaction => {
        await lockAuthorizationStateShared(transaction);
        const control = await loadControl(transaction);
        const groups = await PersonnelGroup.findAll({ attributes:['id','version'],
            include:memberJoin(), order:[['id','ASC']], transaction });
        return { authorizationVersion:String(control.revision), groups:groups.map(group=>({
            groupId:String(group.id), version:Number(group.version), members:serializeGroupMembers(group),
        })) };
    });
}

async function listGroupMembers(id) {
    const group = await loadGroup(id, memberJoin());
    return serializeGroupMembers(group);
}

async function listGroupMembersWithVersion(id) {
    // Read control before memberships so authorizationVersion is never newer
    // than the returned membership snapshot under concurrent writes.
    const control = await loadControl();
    const group = await loadGroup(id, memberJoin());

    return {
        members: serializeGroupMembers(group),
        authorizationVersion: String(control.revision),
    };
}

async function createCustomerServiceGroup({ actorUserId, requestId = null, name, description = null }) {
    assertNonEmptyName(name);
    return withAuthorizationMutation({
        actorUserId,
        requestId,
        action: 'personnel.group.create',
        prepare: async ({ transaction }) => {
            const key = await buildUniqueGroupKey(transaction);
            const after = {
                key,
                name: String(name).trim(),
                description: normalizeOptionalText(description),
                kind: GROUP_KINDS.CUSTOMER_SERVICE,
                isSystem: false,
                isActive: true,
                version: 1,
            };
            return {
                context: { key },
                details: {
                    target: { type: 'personnel_group', key },
                    before: null,
                    after,
                },
            };
        },
        work: async ({ transaction, context }) => {
            const group = await PersonnelGroup.create({
                key: context.key,
                name: String(name).trim(),
                description: normalizeOptionalText(description),
                kind: GROUP_KINDS.CUSTOMER_SERVICE,
                isSystem: false,
                isActive: true,
                version: 1,
                createdBy: actorUserId,
                updatedBy: actorUserId,
            }, { transaction });
            return serializeGroup(group);
        },
    });
}

async function updateGroup({ actorUserId, requestId = null, groupId, version, name, description, isActive }) {
    return withAuthorizationMutation({
        actorUserId,
        requestId,
        action: 'personnel.group.update',
        prepare: async ({ transaction }) => {
            const group = await loadGroupForUpdate(groupId, transaction);
            assertMutableCustomerServiceGroup(group);
            assertVersion(group, version);
            if (isActive === false) {
                await assertGroupCanBeDisabled(group, transaction);
            }
            const before = serializeGroup(group);
            const fields = [];
            if (name !== undefined) fields.push('name');
            if (description !== undefined) fields.push('description');
            if (isActive !== undefined) fields.push('isActive');
            const after = {
                ...before,
                name: name === undefined ? before.name : String(name).trim(),
                description: description === undefined ? before.description : normalizeOptionalText(description),
                isActive: isActive === undefined ? before.isActive : Boolean(isActive),
                version: before.version + 1,
            };
            return {
                context: { group },
                details: {
                    target: { type: 'personnel_group', groupId: String(group.id), key: group.key },
                    fields,
                    before,
                    after,
                },
            };
        },
        work: async ({ transaction, context }) => {
            const group = context.group;
            const updates = { version: Number(group.version) + 1, updatedBy: actorUserId };
            if (name !== undefined) {
                assertNonEmptyName(name);
                updates.name = String(name).trim();
            }
            if (description !== undefined) updates.description = normalizeOptionalText(description);
            if (isActive !== undefined) updates.isActive = Boolean(isActive);

            await group.update(updates, { transaction });
            return serializeGroup(group);
        },
    });
}

async function deleteGroup({ actorUserId, requestId = null, groupId, version }) {
    return withAuthorizationMutation({
        actorUserId,
        requestId,
        action: 'personnel.group.delete',
        prepare: async ({ transaction }) => {
            const group = await loadGroupForUpdate(groupId, transaction);
            assertMutableCustomerServiceGroup(group);
            assertVersion(group, version);
            await assertGroupCanBeDeleted(group, transaction);
            const scopeGrants = AnalyticsAccountScopeGrant
                ? await AnalyticsAccountScopeGrant.findAll({
                    where: { groupId: group.id },
                    attributes: ['accountId'],
                    transaction,
                    raw: true,
                })
                : [];
            return {
                context: { group },
                details: {
                    target: { type: 'personnel_group', groupId: String(group.id), key: group.key },
                    before: serializeGroup(group),
                    after: null,
                    clearedAnalyticsScopeAccountIds: scopeGrants.map(g => Number(g.accountId)).sort((a, b) => a - b),
                },
            };
        },
        work: async ({ transaction, context }) => {
            const group = context.group;
            if (AnalyticsAccountScopeGrant) {
                await AnalyticsAccountScopeGrant.destroy({ where: { groupId: group.id }, transaction });
            }
            await PersonnelGroupPermission.destroy({ where: { groupId: group.id }, transaction });
            await group.destroy({ transaction });
            return { success: true };
        },
    });
}

async function replaceGroupPermissions({ actorUserId, requestId = null, groupId, version, base = [], leaderExtra = [], clientPermissionKeySet = null }) {
    return withAuthorizationMutation({
        actorUserId,
        requestId,
        action: 'personnel.group.permissions.replace',
        prepare: async ({ transaction }) => {
            const group = await loadGroupForUpdate(groupId, transaction);
            assertVersion(group, version);
            if (group.isActive !== true) {
                throw serviceError(409, 'GROUP_INACTIVE', '不能修改已停用分组的权限');
            }

            const writablePermissionKeySet = clientPermissionKeySet || getRuntimePermissionKeySet();
            const visibleGrants = normalizeGrantPayload(group.kind, base, leaderExtra, { writablePermissionKeySet });
            const hiddenGrants = preserveHiddenGrants(group.permissions || [], writablePermissionKeySet);
            const grants = [...visibleGrants, ...hiddenGrants];
            try {
                validateRawGrantSet(group.kind, filterStoredGrants(grants));
            } catch (error) {
                throw serviceError(400, 'INVALID_PERMISSION_SET', error.message);
            }
            const before = serializePermissionGrants(group.permissions || []);
            const after = serializePermissionGrants(grants);
            return {
                context: { group, grants },
                details: {
                    target: { type: 'personnel_group', groupId: String(group.id), key: group.key },
                    before: { permissions: before, version: Number(group.version) },
                    after: { permissions: after, version: Number(group.version) + 1 },
                },
            };
        },
        work: async ({ transaction, context }) => {
            const { group, grants } = context;
            await PersonnelGroupPermission.destroy({ where: { groupId: group.id }, transaction });
            if (grants.length > 0) {
                await PersonnelGroupPermission.bulkCreate(grants.map(grant => ({
                    groupId: group.id,
                    permissionKey: grant.permissionKey,
                    tier: grant.tier,
                    createdBy: actorUserId,
                })), { transaction });
            }
            await group.update({ version: Number(group.version) + 1, updatedBy: actorUserId }, { transaction });
            const updated = await PersonnelGroup.findByPk(group.id, {
                transaction,
                include: [
                    { model: PersonnelGroupPermission, as: 'permissions' },
                    { model: PersonnelGroupMembership, as: 'memberships', attributes: ['userId', 'position'] },
                ],
            });
            return serializeGroup(updated);
        },
    });
}

async function setDefaultCustomerServiceGroup({ actorUserId, requestId = null, groupId, version }) {
    return withAuthorizationMutation({
        actorUserId,
        requestId,
        action: 'personnel.default_group.update',
        prepare: async ({ transaction, control }) => {
            const group = await loadGroupForUpdate(groupId, transaction);
            assertVersion(group, version);
            if (group.kind !== GROUP_KINDS.CUSTOMER_SERVICE || group.isActive !== true) {
                throw serviceError(400, 'INVALID_DEFAULT_GROUP', '默认分组必须是启用中的客服组');
            }
            return {
                controlPatch: { defaultCustomerServiceGroupId: group.id },
                details: {
                    target: { type: 'personnel_group', groupId: String(group.id), key: group.key },
                    before: { defaultCustomerServiceGroupId: String(control.defaultCustomerServiceGroupId) },
                    after: { defaultCustomerServiceGroupId: String(group.id) },
                },
            };
        },
        work: async ({ control }) => {
            return {
                success: true,
                defaultCustomerServiceGroupId: String(control.defaultCustomerServiceGroupId),
                authorizationVersion: String(control.revision),
            };
        },
    });
}

module.exports = {
    listGroups,
    getGroup,
    listGroupMembers,
    listAllGroupMembers,
    listGroupMembersWithVersion,
    createCustomerServiceGroup,
    updateGroup,
    deleteGroup,
    replaceGroupPermissions,
    setDefaultCustomerServiceGroup,
};
