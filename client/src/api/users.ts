import type { PermissionKey } from '../auth/authorization';
import { API_BASE_URL, getAuthHeaders } from './shared';
import type {
    AdditionalSupportAccessListResponse,
    AdditionalSupportAccessMutationResponse,
    EffectivePermissionSummary,
    MergeUsersResult,
    MoveUserMembershipResult,
    PermissionCatalogItem,
    PersonnelAuthorizationAuditResponse,
    PersonnelGroup,
    PersonnelGroupMembersResponse,
    GroupMemberSnapshot,
    PersonnelOverrideEffect,
    UserEmailAssignmentMutationResponse,
    UserInfo,
    UsersResponse,
} from './types/user';

export const usersApi = {
    async getUsers(): Promise<UsersResponse> {
        const response = await fetch(`${API_BASE_URL}/users`, {
            headers: getAuthHeaders()
        });
        if (!response.ok) throw new Error('Failed to fetch users');
        return response.json();
    },

    async getPermissionCatalog(): Promise<{ catalog: PermissionCatalogItem[] }> {
        const response = await fetch(`${API_BASE_URL}/permissions/catalog`, {
            headers: getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.error || '获取权限目录失败');
        }
        return response.json();
    },

    async getPersonnelGroups(): Promise<{ groups: PersonnelGroup[] }> {
        const response = await fetch(`${API_BASE_URL}/personnel-groups`, {
            headers: getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.error || '获取权限组失败');
        }
        return response.json();
    },

    async createPersonnelGroup(payload: { name: string; description?: string | null }): Promise<{ group: PersonnelGroup }> {
        const response = await fetch(`${API_BASE_URL}/personnel-groups`, {
            method: 'POST',
            headers: getAuthHeaders(),
            body: JSON.stringify(payload)
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.error || '创建权限组失败');
        }
        return response.json();
    },

    async updatePersonnelGroup(groupId: string, payload: { version: number; name?: string; description?: string | null; isActive?: boolean }): Promise<{ group: PersonnelGroup }> {
        const response = await fetch(`${API_BASE_URL}/personnel-groups/${encodeURIComponent(groupId)}`, {
            method: 'PATCH',
            headers: getAuthHeaders(),
            body: JSON.stringify(payload)
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.error || '更新权限组失败');
        }
        return response.json();
    },

    async deletePersonnelGroup(groupId: string, version: number): Promise<{ success: boolean }> {
        const response = await fetch(`${API_BASE_URL}/personnel-groups/${encodeURIComponent(groupId)}?version=${encodeURIComponent(String(version))}`, {
            method: 'DELETE',
            headers: getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.error || '删除权限组失败');
        }
        return response.json();
    },

    async replacePersonnelGroupPermissions(groupId: string, payload: { version: number; base: PermissionKey[]; leaderExtra: PermissionKey[] }): Promise<{ group: PersonnelGroup }> {
        const response = await fetch(`${API_BASE_URL}/personnel-groups/${encodeURIComponent(groupId)}/permissions`, {
            method: 'PUT',
            headers: getAuthHeaders(),
            body: JSON.stringify(payload)
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.error || '更新权限配置失败');
        }
        return response.json();
    },

    async setPersonnelGroupDefault(groupId: string, version: number): Promise<{ success: boolean }> {
        const response = await fetch(`${API_BASE_URL}/personnel-groups/${encodeURIComponent(groupId)}/default`, {
            method: 'PUT',
            headers: getAuthHeaders(),
            body: JSON.stringify({ version })
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.error || '设置默认组失败');
        }
        return response.json();
    },

    async getMemberSnapshot(): Promise<GroupMemberSnapshot | null> {
        const response = await fetch(API_BASE_URL + '/personnel-groups/members', {headers:getAuthHeaders(),cache:'no-store'});
        if (response.status === 404) {
            const data = await response.json().catch(()=>null);
            if (data?.code === 'HTTP_NOT_FOUND' || data?.code === 'GROUP_NOT_FOUND') return null;
        }
        if (!response.ok) throw new Error('获取组成员失败');
        return response.json();
    },

    async getPersonnelGroupMembers(groupId: string): Promise<PersonnelGroupMembersResponse> {
        const response = await fetch(`${API_BASE_URL}/personnel-groups/${encodeURIComponent(groupId)}/members`, {
            headers: getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.error || '获取组成员失败');
        }
        return response.json();
    },

    async moveUserGroupMembership(userId: number, payload: { groupId: string; position?: 'member' | 'leader' | null }): Promise<MoveUserMembershipResult> {
        const response = await fetch(`${API_BASE_URL}/users/${userId}/group-membership`, {
            method: 'PUT',
            headers: getAuthHeaders(),
            body: JSON.stringify(payload)
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.error || '移动人员分组失败');
        }
        return response.json();
    },

    async getAdditionalSupportAccesses(): Promise<AdditionalSupportAccessListResponse> {
        const response = await fetch(`${API_BASE_URL}/users/additional-support-access`, {
            headers: getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.error || '获取附加支持权限失败');
        }
        return response.json();
    },

    async setAdditionalSupportAccess(
        userId: number,
        payload: { enabled: boolean; expectedAuthorizationVersion: string }
    ): Promise<AdditionalSupportAccessMutationResponse> {
        const response = await fetch(`${API_BASE_URL}/users/${userId}/additional-support-access`, {
            method: 'PUT',
            headers: getAuthHeaders(),
            body: JSON.stringify(payload)
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw Object.assign(new Error(error.error || '更新附加支持权限失败'), {
                status: response.status,
                code: error.code,
            });
        }
        return response.json();
    },

    async setUserEmailAssignment(
        userId: number,
        payload: { enabled: boolean; expectedAuthorizationVersion: string }
    ): Promise<UserEmailAssignmentMutationResponse> {
        const response = await fetch(`${API_BASE_URL}/users/${userId}/email-assignment`, {
            method: 'PUT',
            headers: getAuthHeaders(),
            body: JSON.stringify(payload)
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw Object.assign(new Error(error.error || '更新邮件指派开关失败'), {
                status: response.status,
                code: error.code,
            });
        }
        return response.json();
    },

    async setPermissionOverride(
        userId: number,
        permissionKey: PermissionKey,
        effect: PersonnelOverrideEffect
    ): Promise<{ userId: number; permissionKey: PermissionKey; effect: PersonnelOverrideEffect }> {
        const response = await fetch(`${API_BASE_URL}/users/${userId}/permission-overrides/${encodeURIComponent(permissionKey)}`, {
            method: 'PUT',
            headers: getAuthHeaders(),
            body: JSON.stringify({ effect })
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.error || '更新个人权限失败');
        }
        return response.json();
    },

    async getUserEffectivePermissions(userId: number): Promise<{ authorization: EffectivePermissionSummary }> {
        const response = await fetch(`${API_BASE_URL}/users/${userId}/effective-permissions`, {
            headers: getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.error || '获取有效权限失败');
        }
        return response.json();
    },

    async getPersonnelAuthorizationAudit(params: { page?: number; limit?: number; action?: string; actorUserId?: number } = {}): Promise<PersonnelAuthorizationAuditResponse> {
        const searchParams = new URLSearchParams();
        if (params.page) searchParams.set('page', String(params.page));
        if (params.limit) searchParams.set('limit', String(params.limit));
        if (params.action) searchParams.set('action', params.action);
        if (params.actorUserId) searchParams.set('actorUserId', String(params.actorUserId));
        const query = searchParams.toString();
        const response = await fetch(`${API_BASE_URL}/personnel-authorization-audit${query ? `?${query}` : ''}`, {
            headers: getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.error || '获取权限审计失败');
        }
        return response.json();
    },

    async createUser(userData: { username: string; password: string; displayName: string; role?: 'superadmin' | 'agent'; groupId?: string; position?: 'member' | 'leader' | null }): Promise<UserInfo> {
        const response = await fetch(`${API_BASE_URL}/users`, {
            method: 'POST',
            headers: getAuthHeaders(),
            body: JSON.stringify(userData)
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '创建用户失败');
        }
        return response.json();
    },

    async updateUser(userId: number, updates: { displayName?: string; role?: 'superadmin' | 'agent'; groupId?: string; position?: 'member' | 'leader' | null }): Promise<UserInfo> {
        const response = await fetch(`${API_BASE_URL}/users/${userId}`, {
            method: 'PUT',
            headers: getAuthHeaders(),
            body: JSON.stringify(updates)
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '更新用户失败');
        }
        return response.json();
    },

    async deleteUser(userId: number): Promise<void> {
        const response = await fetch(`${API_BASE_URL}/users/${userId}`, {
            method: 'DELETE',
            headers: getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '删除用户失败');
        }
    },

    async resetUserPassword(userId: number, newPassword: string): Promise<void> {
        const response = await fetch(`${API_BASE_URL}/users/${userId}/reset-password`, {
            method: 'POST',
            headers: getAuthHeaders(),
            body: JSON.stringify({ newPassword })
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '重置密码失败');
        }
    },

    // 合并用户账号
    async mergeUsers(sourceUserId: number, targetUserId: number): Promise<MergeUsersResult> {
        const response = await fetch(`${API_BASE_URL}/users/merge`, {
            method: 'POST',
            headers: getAuthHeaders(),
            body: JSON.stringify({ sourceUserId, targetUserId })
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '合并用户失败');
        }
        return response.json();
    },
};
