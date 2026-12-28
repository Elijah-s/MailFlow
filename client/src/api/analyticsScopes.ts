import { API_BASE_URL, getAuthHeaders } from './shared';
import type { AnalyticsScopesOverview } from './types/analyticsScopes';

async function parseErrorMessage(response: Response, fallback: string): Promise<string> {
    try {
        const data = await response.json();
        if (data && typeof data.error === 'string' && data.error.trim()) {
            return data.error;
        }
    } catch {
        // ignore JSON parse failure
    }
    return fallback;
}

export const analyticsScopesApi = {
    async getAnalyticsScopes(options?: { signal?: AbortSignal }): Promise<AnalyticsScopesOverview> {
        const response = await fetch(`${API_BASE_URL}/analytics/scopes`, {
            headers: getAuthHeaders(),
            signal: options?.signal,
        });
        if (!response.ok) {
            throw new Error(await parseErrorMessage(response, '获取报表业务线权限配置失败'));
        }
        return response.json();
    },

    async updateGroupAnalyticsScopes(groupId: number, accountIds: number[]): Promise<{ success: boolean; groupId: number; accountIds: number[] }> {
        const response = await fetch(`${API_BASE_URL}/analytics/scopes/group/${groupId}`, {
            method: 'PUT',
            headers: getAuthHeaders(),
            body: JSON.stringify({ accountIds }),
        });
        if (!response.ok) {
            throw new Error(await parseErrorMessage(response, '保存分组业务线权限失败'));
        }
        return response.json();
    },

    async updateUserAnalyticsScopes(userId: number, accountIds: number[]): Promise<{ success: boolean; userId: number; accountIds: number[] }> {
        const response = await fetch(`${API_BASE_URL}/analytics/scopes/user/${userId}`, {
            method: 'PUT',
            headers: getAuthHeaders(),
            body: JSON.stringify({ accountIds }),
        });
        if (!response.ok) {
            throw new Error(await parseErrorMessage(response, '保存个人业务线权限失败'));
        }
        return response.json();
    },
};
