import { API_BASE_URL, getAuthHeaders } from './shared';
import type { ExternalApiKey, ExternalApiLogsResponse } from './types/externalApi';

export const externalApiApi = {
    async getExternalApiKeys(): Promise<{ keys: ExternalApiKey[] }> {
        const response = await fetch(`${API_BASE_URL}/external-api-keys`, {
            headers: getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '获取 API Key 列表失败');
        }
        return response.json();
    },

    async createExternalApiKey(name: string, accountId: number): Promise<{ success: boolean; apiKey: ExternalApiKey; rawKey: string }> {
        const response = await fetch(`${API_BASE_URL}/external-api-keys`, {
            method: 'POST',
            headers: getAuthHeaders(),
            body: JSON.stringify({ name, accountId })
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '创建 API Key 失败');
        }
        return response.json();
    },

    async deleteExternalApiKey(keyId: number): Promise<{ success: boolean }> {
        const response = await fetch(`${API_BASE_URL}/external-api-keys/${keyId}`, {
            method: 'DELETE',
            headers: getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '删除 API Key 失败');
        }
        return response.json();
    },

    async getExternalApiLogs(params: { page?: number; limit?: number; queryEmail?: string } = {}): Promise<ExternalApiLogsResponse> {
        const searchParams = new URLSearchParams();
        if (params.page) searchParams.set('page', String(params.page));
        if (params.limit) searchParams.set('limit', String(params.limit));
        if (params.queryEmail) searchParams.set('queryEmail', params.queryEmail);

        const response = await fetch(`${API_BASE_URL}/external-api-logs?${searchParams}`, {
            headers: getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '获取调用日志失败');
        }
        return response.json();
    },

    async clearExternalApiLogs(): Promise<{ success: boolean; deletedCount: number }> {
        const response = await fetch(`${API_BASE_URL}/external-api-logs`, {
            method: 'DELETE',
            headers: getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '清空日志失败');
        }
        return response.json();
    },
};
