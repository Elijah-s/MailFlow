import type { PermissionKey } from '../../auth/authorization';

export interface UserInfo {
    id: number;
    username: string;
    displayName: string;
    role: 'superadmin' | 'agent';
    department?: 'operations' | 'support' | 'agent';
    employeeId?: string;  // 可选外部员工编号
    isActive?: boolean;
    permissionOverrides?: PersonnelPermissionOverride[];
    createdAt?: string;
    updatedAt?: string;
}

interface PersonnelPermissionOverride {
    permissionKey: PermissionKey;
    effect: 'grant' | 'deny';
}

export type PersonnelOverrideEffect = 'inherit' | 'grant' | 'deny';

type PersonnelGroupKind = 'customer_service' | 'support' | 'operations';
export type PersonnelGroupPosition = 'member' | 'leader';
type PersonnelPermissionTier = 'base' | 'leader_extra';

export interface PermissionCatalogItem {
    key: PermissionKey;
    label: string;
    description: string;
    category: string;
    risk: string;
    prerequisites: PermissionKey[];
    allowedKinds: PersonnelGroupKind[];
    rootOnly: boolean;
    initialGrants: {
        customerService: { base: boolean; leaderExtra: boolean };
        support: boolean;
        operations: boolean;
    };
}

interface PersonnelGroupPermissionGrant {
    key: PermissionKey;
    tier: PersonnelPermissionTier;
}

export interface PersonnelGroup {
    id: string;
    key: string;
    name: string;
    description: string | null;
    kind: PersonnelGroupKind;
    isSystem: boolean;
    isActive: boolean;
    isDefaultCustomerService: boolean;
    version: number;
    memberCount: number;
    permissions: PersonnelGroupPermissionGrant[];
    createdAt?: string | null;
    updatedAt?: string | null;
}

interface PersonnelGroupMember {
    userId: number;
    position: PersonnelGroupPosition | null;
    allowEmailAssignment?: boolean;
    user: UserInfo;
}

export interface GroupMemberSnapshot {
    authorizationVersion: string;
    groups: Array<{ groupId: string; version: number; members: PersonnelGroupMember[] }>;
}
export interface PersonnelGroupMembersResponse {
    members: PersonnelGroupMember[];
    authorizationVersion?: string;
}

export interface UserEmailAssignmentMutationResponse {
    success: boolean;
    changed: boolean;
    userId: number;
    allowEmailAssignment: boolean;
    authorizationVersion: string;
}

export interface AdditionalSupportAccess {
    id: number;
    userId: number;
    groupId: string;
    accessType: 'support_base';
    isActive: boolean;
    grantedBy: number | null;
    revokedBy: number | null;
    grantedAt: string | null;
    revokedAt: string | null;
    group: Pick<PersonnelGroup, 'id' | 'key' | 'name' | 'kind' | 'isSystem' | 'isActive'> | null;
    user: UserInfo | null;
}

export interface AdditionalSupportAccessListResponse {
    accesses: AdditionalSupportAccess[];
    authorizationVersion: string;
}

export interface EffectivePermissionSummary {
    state: 'ready';
    isRoot: boolean;
    group: {
        id: string;
        key: string;
        kind: PersonnelGroupKind;
        name: string;
    } | null;
    position: PersonnelGroupPosition | null;
    effectivePermissionKeys: PermissionKey[];
    sources: Array<{ key: PermissionKey; source: string }>;
    additionalGroups?: Array<{
        id: string;
        key: string;
        kind: PersonnelGroupKind;
        name: string;
        accessType: 'support_base';
        source: 'support:additional:base';
    }>;
    canReceiveAssignedEmails?: boolean;
    authorizationVersion: string;
}

export interface MoveUserMembershipResult {
    success: boolean;
    user: UserInfo;
    membership: {
        group: PersonnelGroup;
        position: PersonnelGroupPosition | null;
        allowEmailAssignment?: boolean;
    };
    effectiveAuthorization: EffectivePermissionSummary;
}

export interface AdditionalSupportAccessMutationResponse {
    success: boolean;
    changed: boolean;
    user: UserInfo;
    access: AdditionalSupportAccess | null;
    effectiveAuthorization: EffectivePermissionSummary;
}

export interface PersonnelAuthorizationAuditLog {
    id: number;
    action: string;
    actorUserId: number | null;
    username: string | null;
    success: boolean;
    resourceId: number | null;
    details: Record<string, unknown> | null;
    createdAt: string;
}

export interface PersonnelAuthorizationAuditResponse {
    logs: PersonnelAuthorizationAuditLog[];
    pagination: {
        page: number;
        limit: number;
        total: number;
        totalPages: number;
    };
}

interface UserPermissions {
    canManage: boolean;
    canViewAIConfig?: boolean;
    canManageAIConfig?: boolean;
}

export interface UsersResponse {
    users: UserInfo[];
    permissions: UserPermissions;
}

export interface MergeUsersResult {
    success: boolean;
    message: string;
    targetUser: UserInfo;
}
