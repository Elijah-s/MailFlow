'use strict';

module.exports = function defineUsersPersonnelModels({ sequelize, DataTypes }) {
    const User = sequelize.define('User', {
        id: {
            type: DataTypes.INTEGER,
            primaryKey: true,
            autoIncrement: true,
        },
        username: {
            type: DataTypes.STRING,
            allowNull: false,
        },
        password: {
            type: DataTypes.STRING,
            allowNull: false,
        },
        role: {
            type: DataTypes.ENUM('superadmin', 'admin', 'agent'),
            allowNull: false,
            defaultValue: 'agent',
            comment: '角色：superadmin=超级管理员, admin=管理员, agent=客服（兼容旧数据）',
        },
        department: {
            type: DataTypes.ENUM('operations', 'support', 'agent'),
            allowNull: true,
            defaultValue: 'agent',
            comment: '分组：operations=运营组, support=支持组, agent=客服组',
        },
        displayName: {
            type: DataTypes.STRING,
            allowNull: false,
        },
        avatar: {
            type: DataTypes.STRING,
            allowNull: true,
            comment: '用户头像 URL 路径',
        },
        employeeId: {
            type: DataTypes.STRING,
            allowNull: true,
            comment: '可选外部员工编号',
        },
        isActive: {
            type: DataTypes.BOOLEAN,
            allowNull: false,
            defaultValue: true,
            comment: '停用用户不可通过任何认证方式进入系统',
        },
        deactivatedAt: {
            type: DataTypes.DATE,
            allowNull: true,
        },
        deactivatedBy: {
            type: DataTypes.INTEGER,
            allowNull: true,
        },
    }, {
        indexes: [
            { fields: ['username'], unique: true, name: 'user_username_unique_idx' },
            { fields: ['employeeId'], unique: true, name: 'user_employee_id_unique_idx' },
        ],
    });

    const EmployeeIdentity = sequelize.define('EmployeeIdentity', {
        id: {
            type: DataTypes.BIGINT,
            primaryKey: true,
            autoIncrement: true,
        },
        employeeId: {
            type: DataTypes.STRING,
            allowNull: false,
            unique: true,
        },
        state: {
            type: DataTypes.ENUM('active', 'disabled', 'merged'),
            allowNull: false,
            defaultValue: 'active',
        },
        userId: {
            type: DataTypes.INTEGER,
            allowNull: true,
        },
        mergedIntoUserId: {
            type: DataTypes.INTEGER,
            allowNull: true,
        },
        disabledAt: {
            type: DataTypes.DATE,
            allowNull: true,
        },
        disabledBy: {
            type: DataTypes.INTEGER,
            allowNull: true,
        },
    }, {
        indexes: [
            { fields: ['employeeId'], unique: true, name: 'employee_identity_employee_id_unique_idx' },
            { fields: ['userId'], name: 'employee_identity_user_id_idx' },
        ],
    });

    const PersonnelGroup = sequelize.define('PersonnelGroup', {
        id: {
            type: DataTypes.BIGINT,
            primaryKey: true,
            autoIncrement: true,
        },
        key: {
            type: DataTypes.STRING(80),
            allowNull: false,
            unique: true,
        },
        name: {
            type: DataTypes.STRING(120),
            allowNull: false,
        },
        description: {
            type: DataTypes.TEXT,
            allowNull: true,
        },
        kind: {
            type: DataTypes.STRING(32),
            allowNull: false,
        },
        isSystem: {
            type: DataTypes.BOOLEAN,
            allowNull: false,
            defaultValue: false,
        },
        isActive: {
            type: DataTypes.BOOLEAN,
            allowNull: false,
            defaultValue: true,
        },
        version: {
            type: DataTypes.INTEGER,
            allowNull: false,
            defaultValue: 1,
        },
        createdBy: {
            type: DataTypes.INTEGER,
            allowNull: true,
        },
        updatedBy: {
            type: DataTypes.INTEGER,
            allowNull: true,
        },
    }, {
        indexes: [
            { fields: ['key'], unique: true, name: 'personnel_groups_key_unique' },
            { fields: ['kind', 'isActive'], name: 'personnel_groups_kind_active_idx' },
        ],
    });

    const PersonnelGroupPermission = sequelize.define('PersonnelGroupPermission', {
        id: {
            type: DataTypes.BIGINT,
            primaryKey: true,
            autoIncrement: true,
        },
        groupId: {
            type: DataTypes.BIGINT,
            allowNull: false,
        },
        permissionKey: {
            type: DataTypes.STRING(120),
            allowNull: false,
        },
        tier: {
            type: DataTypes.STRING(24),
            allowNull: false,
        },
        createdBy: {
            type: DataTypes.INTEGER,
            allowNull: true,
        },
    }, {
        indexes: [
            { fields: ['groupId', 'permissionKey', 'tier'], unique: true, name: 'personnel_group_permissions_unique' },
            { fields: ['groupId', 'tier'], name: 'personnel_group_permissions_group_tier_idx' },
        ],
    });

    const PersonnelGroupMembership = sequelize.define('PersonnelGroupMembership', {
        userId: {
            type: DataTypes.INTEGER,
            primaryKey: true,
        },
        groupId: {
            type: DataTypes.BIGINT,
            allowNull: false,
        },
        position: {
            type: DataTypes.STRING(16),
            allowNull: true,
        },
        allowEmailAssignment: {
            type: DataTypes.BOOLEAN,
            allowNull: false,
            defaultValue: false,
        },
        createdBy: {
            type: DataTypes.INTEGER,
            allowNull: true,
        },
        updatedBy: {
            type: DataTypes.INTEGER,
            allowNull: true,
        },
    }, {
        indexes: [
            { fields: ['groupId'], name: 'personnel_group_memberships_group_idx' },
        ],
    });

    const PersonnelAdditionalGroupAccess = sequelize.define('PersonnelAdditionalGroupAccess', {
        id: {
            type: DataTypes.BIGINT,
            primaryKey: true,
            autoIncrement: true,
        },
        userId: {
            type: DataTypes.INTEGER,
            allowNull: false,
        },
        groupId: {
            type: DataTypes.BIGINT,
            allowNull: false,
        },
        accessType: {
            type: DataTypes.STRING(32),
            allowNull: false,
            defaultValue: 'support_base',
        },
        isActive: {
            type: DataTypes.BOOLEAN,
            allowNull: false,
            defaultValue: true,
        },
        grantedBy: {
            type: DataTypes.INTEGER,
            allowNull: true,
        },
        revokedBy: {
            type: DataTypes.INTEGER,
            allowNull: true,
        },
        grantedAt: {
            type: DataTypes.DATE,
            allowNull: false,
        },
        revokedAt: {
            type: DataTypes.DATE,
            allowNull: true,
        },
    }, {
        tableName: 'PersonnelAdditionalGroupAccesses',
        indexes: [
            { fields: ['userId', 'groupId', 'accessType'], unique: true, name: 'personnel_additional_group_access_unique' },
            { fields: ['userId', 'isActive'], name: 'personnel_additional_group_access_user_active_idx' },
            { fields: ['groupId', 'isActive'], name: 'personnel_additional_group_access_group_active_idx' },
        ],
    });

    const PersonnelPermissionOverride = sequelize.define('PersonnelPermissionOverride', {
        id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
        userId: { type: DataTypes.INTEGER, allowNull: false },
        permissionKey: { type: DataTypes.STRING(96), allowNull: false },
        effect: { type: DataTypes.STRING(8), allowNull: false },
        createdBy: { type: DataTypes.INTEGER, allowNull: true },
    }, {
        tableName: 'PersonnelPermissionOverrides',
        indexes: [
            { fields: ['userId', 'permissionKey'], unique: true, name: 'personnel_permission_overrides_user_key_unique' },
        ],
    });

    const PersonnelAuthorizationMutation = sequelize.define('PersonnelAuthorizationMutation', {
        id: {
            type: DataTypes.BIGINT,
            primaryKey: true,
            autoIncrement: true,
        },
        transactionId: {
            type: DataTypes.TEXT,
            allowNull: false,
            unique: true,
        },
        previousRevision: {
            type: DataTypes.BIGINT,
            allowNull: false,
        },
        revision: {
            type: DataTypes.BIGINT,
            allowNull: false,
        },
        auditLogId: {
            type: DataTypes.INTEGER,
            allowNull: false,
        },
        actorUserId: {
            type: DataTypes.INTEGER,
            allowNull: true,
        },
        action: {
            type: DataTypes.STRING(120),
            allowNull: false,
        },
    }, {
        updatedAt: false,
        indexes: [
            { fields: ['transactionId'], unique: true, name: 'personnel_authorization_mutation_xact_unique_idx' },
            { fields: ['revision'], name: 'personnel_authorization_mutation_revision_idx' },
        ],
    });

    const PersonnelAuthorizationControl = sequelize.define('PersonnelAuthorizationControl', {
        id: {
            type: DataTypes.INTEGER,
            primaryKey: true,
            defaultValue: 1,
        },
        defaultCustomerServiceGroupId: {
            type: DataTypes.BIGINT,
            allowNull: false,
        },
        revision: {
            type: DataTypes.BIGINT,
            allowNull: false,
            defaultValue: 0,
        },
        lastMutationId: {
            type: DataTypes.BIGINT,
            allowNull: false,
        },
        updatedBy: {
            type: DataTypes.INTEGER,
            allowNull: true,
        },
    }, {
        tableName: 'PersonnelAuthorizationControl',
        createdAt: false,
    });

    return {
        User,
        EmployeeIdentity,
        PersonnelGroup,
        PersonnelGroupPermission,
        PersonnelGroupMembership,
        PersonnelAdditionalGroupAccess,
        PersonnelPermissionOverride,
        PersonnelAuthorizationMutation,
        PersonnelAuthorizationControl,
    };
};
