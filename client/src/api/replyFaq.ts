import { API_BASE_URL, buildQuery, getAuthHeaders } from './shared';
import type {
    ReplyFaqAvailableResponse,
    ReplyFaqCopyPayload,
    ReplyFaqCopyResponse,
    ReplyFaqManageQuery,
    ReplyFaqManageResponse,
    ReplyFaqMutationResponse,
    ReplyFaqRevisionListResponse,
    ReplyFaqUpsertPayload,
} from './types/replyFaq';

export const replyFaqApi = {
    async getReplyFaqAvailable(params: { emailId: number; q?: string; category?: string }): Promise<ReplyFaqAvailableResponse> {
        const response = await fetch(`${API_BASE_URL}/reply-faqs/available${buildQuery(params)}`, {
            headers: getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '获取 FAQ 列表失败');
        }
        return response.json();
    },

    async getReplyFaqManage(params: ReplyFaqManageQuery): Promise<ReplyFaqManageResponse> {
        const response = await fetch(`${API_BASE_URL}/reply-faqs/manage${buildQuery(params)}`, {
            headers: getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '获取 FAQ 管理列表失败');
        }
        return response.json();
    },

    async createReplyFaq(payload: ReplyFaqUpsertPayload & { accountId: number }): Promise<ReplyFaqMutationResponse> {
        const response = await fetch(`${API_BASE_URL}/reply-faqs/manage`, {
            method: 'POST',
            headers: getAuthHeaders(),
            body: JSON.stringify(payload),
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '创建 FAQ 失败');
        }
        return response.json();
    },

    async updateReplyFaq(id: number, payload: Partial<ReplyFaqUpsertPayload>): Promise<ReplyFaqMutationResponse> {
        const response = await fetch(`${API_BASE_URL}/reply-faqs/manage/${id}`, {
            method: 'PATCH',
            headers: getAuthHeaders(),
            body: JSON.stringify(payload),
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '更新 FAQ 失败');
        }
        return response.json();
    },

    async deleteReplyFaq(id: number, changeSummary?: string): Promise<ReplyFaqMutationResponse> {
        const response = await fetch(`${API_BASE_URL}/reply-faqs/manage/${id}`, {
            method: 'DELETE',
            headers: getAuthHeaders(),
            body: JSON.stringify({ changeSummary }),
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '删除 FAQ 失败');
        }
        return response.json();
    },

    async getReplyFaqRevisions(id: number): Promise<ReplyFaqRevisionListResponse> {
        const response = await fetch(`${API_BASE_URL}/reply-faqs/manage/${id}/revisions`, {
            headers: getAuthHeaders(),
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '获取 FAQ 历史失败');
        }
        return response.json();
    },

    async rollbackReplyFaq(id: number, revision: number, changeSummary?: string): Promise<ReplyFaqMutationResponse> {
        const response = await fetch(`${API_BASE_URL}/reply-faqs/manage/${id}/revisions/${revision}/rollback`, {
            method: 'POST',
            headers: getAuthHeaders(),
            body: JSON.stringify({ changeSummary }),
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '回滚 FAQ 失败');
        }
        return response.json();
    },

    async copyReplyFaqs(payload: ReplyFaqCopyPayload): Promise<ReplyFaqCopyResponse> {
        const response = await fetch(`${API_BASE_URL}/reply-faqs/manage/copy`, {
            method: 'POST',
            headers: getAuthHeaders(),
            body: JSON.stringify(payload),
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '搬运 FAQ 失败');
        }
        return response.json();
    },
};
