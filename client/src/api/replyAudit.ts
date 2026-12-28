import { API_BASE_URL, buildQuery, getAuthHeaders } from './shared';
import type { ReplyAuditFilters, ReplyAuditMessagesResponse, ReplyAuditSummary } from './types/replyAudit';

export const replyAuditApi = {
    async getReplyAuditSummary(params: ReplyAuditFilters = {}): Promise<ReplyAuditSummary> {
        const response = await fetch(`${API_BASE_URL}/reply-audit/summary${buildQuery(params)}`, {
            headers: getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '获取回复审计总览失败');
        }
        return response.json();
    },

    async getReplyAuditMessages(params: ReplyAuditFilters = {}): Promise<ReplyAuditMessagesResponse> {
        const response = await fetch(`${API_BASE_URL}/reply-audit/messages${buildQuery(params)}`, {
            headers: getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '获取回复审计明细失败');
        }
        return response.json();
    },
};
