import { API_BASE_URL, buildQuery, getAuthHeaders } from './shared';
import type { DisputeConfigMetadata, DisputeLogsResponse, DisputeStats } from './types/dispute';
import type { Email } from './types/mail';

export const disputeApi = {
    async getDisputeLogs(params: {
        page?: number;
        limit?: number;
        hasDispute?: boolean | null;
        senderEmail?: string;
        accountId?: number;
    } = {}): Promise<DisputeLogsResponse> {
        const searchParams = new URLSearchParams();
        if (params.page) searchParams.set('page', String(params.page));
        if (params.limit) searchParams.set('limit', String(params.limit));
        if (params.hasDispute !== undefined && params.hasDispute !== null) {
            searchParams.set('hasDispute', String(params.hasDispute));
        }
        if (params.senderEmail) searchParams.set('senderEmail', params.senderEmail);
        if (params.accountId) searchParams.set('accountId', String(params.accountId));

        const response = await fetch(`${API_BASE_URL}/dispute-logs?${searchParams}`, {
            headers: getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '获取争议查询日志失败');
        }
        return response.json();
    },

    async getDisputeStats(params: { accountId?: number } = {}): Promise<DisputeStats> {
        const response = await fetch(`${API_BASE_URL}/dispute-logs/stats${buildQuery(params)}`, {
            headers: getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '获取争议统计失败');
        }
        return response.json();
    },

    async checkDispute(email: string, params: { accountId?: number } = {}): Promise<{
        hasDispute: boolean;
        totalAmount?: string;
        orderCount?: number;
        latestDisputeAt?: string;
        orders?: NonNullable<Email['disputeInfo']>['orders'];
        error?: string;
        disputeConfig?: DisputeConfigMetadata;
    }> {
        const response = await fetch(`${API_BASE_URL}/dispute-check`, {
            method: 'POST',
            headers: getAuthHeaders(),
            body: JSON.stringify({ email, ...params })
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '手动查询失败');
        }
        return response.json();
    },
};
