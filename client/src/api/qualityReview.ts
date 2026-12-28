import { API_BASE_URL, buildQuery, getAuthHeaders, parseDownloadFilename } from './shared';
import type { AgentWorkloadExportDownload } from './types/mail';
import type {
    QualityReviewBatchResponse,
    QualityReviewCandidatesResponse,
    QualityReviewCaseDetail,
    QualityReviewCaseSummaryResponse,
    QualityReviewClaimResponse,
    QualityReviewDateField,
    QualityReviewHandlerGroup,
    QualityReviewHandlerOption,
    QualityReviewListResponse,
    QualityReviewOverviewResponse,
    QualityReviewResult,
    QualityReviewReviewer,
    QualityReviewScope,
    QualityReviewStatsResponse,
    QualityReviewStatus,
} from './types/qualityReview';

export const qualityReviewApi = {
    async getQualityReviewCases(params: {
        accountId: number;
        scope?: QualityReviewScope;
        status?: string;
        source?: string;
        category?: string;
        reviewedHandlerId?: number;
        assignedReviewerId?: number | 'unassigned';
        handlerGroup?: QualityReviewHandlerGroup;
        queryEmail?: string;
        result?: QualityReviewResult;
        from?: string;
        to?: string;
        dateField?: QualityReviewDateField;
        excludeIgnored?: boolean;
        page?: number;
        limit?: number;
    }): Promise<QualityReviewListResponse> {
        const response = await fetch(`${API_BASE_URL}/quality-review/cases${buildQuery(params)}`, {
            headers: getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '获取质检列表失败');
        }
        return response.json();
    },

    async getQualityReviewHandlers(params: {
        accountId: number;
        handlerGroup?: QualityReviewHandlerGroup;
        status?: QualityReviewStatus;
        source?: string;
        category?: string;
        reviewedHandlerId?: number;
        assignedReviewerId?: number;
        result?: QualityReviewResult;
        from?: string;
        to?: string;
        dateField?: QualityReviewDateField;
    }): Promise<{ handlers: QualityReviewHandlerOption[] }> {
        const response = await fetch(`${API_BASE_URL}/quality-review/handlers${buildQuery(params)}`, {
            headers: getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '获取被质检客服列表失败');
        }
        return response.json();
    },

    async getQualityReviewCaseSummary(params: {
        accountId: number;
        status?: QualityReviewStatus;
        source?: string;
        category?: string;
        reviewedHandlerId?: number;
        assignedReviewerId?: number;
        handlerGroup?: QualityReviewHandlerGroup;
        result?: QualityReviewResult;
        from?: string;
        to?: string;
        dateField?: QualityReviewDateField;
    }): Promise<QualityReviewCaseSummaryResponse> {
        const response = await fetch(`${API_BASE_URL}/quality-review/case-summary${buildQuery(params)}`, {
            headers: getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '获取质检明细汇总失败');
        }
        return response.json();
    },

    async getQualityReviewOverview(params: {
        accountId: number;
        from?: string;
        to?: string;
    }): Promise<QualityReviewOverviewResponse> {
        const response = await fetch(`${API_BASE_URL}/quality-review/overview${buildQuery(params)}`, {
            headers: getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '获取质检概览失败');
        }
        return response.json();
    },

    async getQualityReviewReviewers(): Promise<{ reviewers: QualityReviewReviewer[] }> {
        const response = await fetch(`${API_BASE_URL}/quality-review/reviewers`, {
            headers: getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '获取质检人列表失败');
        }
        return response.json();
    },

    async getQualityReviewCase(id: number, accountId: number): Promise<QualityReviewCaseDetail> {
        const response = await fetch(`${API_BASE_URL}/quality-review/cases/${id}${buildQuery({ accountId })}`, {
            headers: getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '获取质检详情失败');
        }
        return response.json();
    },

    async updateQualityReviewCase(
        id: number,
        payload: { accountId: number; status?: QualityReviewStatus; reviewResult?: QualityReviewResult | null; reviewNotes?: string | null }
    ): Promise<QualityReviewCaseDetail> {
        const response = await fetch(`${API_BASE_URL}/quality-review/cases/${id}`, {
            method: 'PATCH',
            headers: getAuthHeaders(),
            body: JSON.stringify(payload)
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '保存质检结果失败');
        }
        return response.json();
    },

    async bulkClaimQualityReviewCases(payload: { accountId: number; caseIds: number[] }): Promise<QualityReviewClaimResponse> {
        const response = await fetch(`${API_BASE_URL}/quality-review/cases/bulk-claim`, {
            method: 'POST',
            headers: getAuthHeaders(),
            body: JSON.stringify(payload)
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '批量接单失败');
        }
        return response.json();
    },

    async claimNextQualityReviewCases(payload: {
        accountId: number;
        filters?: {
            source?: string;
            category?: string;
            handlerGroup?: QualityReviewHandlerGroup;
            from?: string;
            to?: string;
            reviewedHandlerId?: number;
            result?: QualityReviewResult;
        };
        limit: number;
    }): Promise<QualityReviewClaimResponse> {
        const response = await fetch(`${API_BASE_URL}/quality-review/cases/claim-next`, {
            method: 'POST',
            headers: getAuthHeaders(),
            body: JSON.stringify(payload)
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '领取任务失败');
        }
        return response.json();
    },

    async claimQualityReviewCase(id: number, payload: { accountId: number }): Promise<QualityReviewCaseDetail> {
        const response = await fetch(`${API_BASE_URL}/quality-review/cases/${id}/claim`, {
            method: 'POST',
            headers: getAuthHeaders(),
            body: JSON.stringify(payload)
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '接单失败');
        }
        return response.json();
    },

    async getQualityReviewCandidates(params: {
        accountId: number;
        page?: number;
        limit?: number;
        category?: string;
        handlingStatus?: string;
        reviewedHandlerId?: number;
        handlerGroup?: QualityReviewHandlerGroup;
        receivedFrom?: string;
        receivedTo?: string;
    }): Promise<QualityReviewCandidatesResponse> {
        const response = await fetch(`${API_BASE_URL}/quality-review/candidates${buildQuery(params)}`, {
            headers: getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '获取候选邮件失败');
        }
        return response.json();
    },

    async getQualityReviewStats(params: {
        accountId?: number;
        businessScope?: 'single' | 'all';
        from?: string;
        to?: string;
        handlerGroup?: QualityReviewHandlerGroup;
        reviewerId?: number;
    }): Promise<QualityReviewStatsResponse> {
        const response = await fetch(`${API_BASE_URL}/quality-review/stats${buildQuery(params)}`, {
            headers: getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '获取质检统计失败');
        }
        return response.json();
    },

    async exportQualityReviewStats(params: {
        accountId?: number;
        businessScope?: 'single' | 'all';
        from?: string;
        to?: string;
        handlerGroup?: QualityReviewHandlerGroup;
        reviewerId?: number;
    }): Promise<Blob> {
        const response = await fetch(`${API_BASE_URL}/quality-review/stats/export${buildQuery(params)}`, {
            headers: getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '导出质检统计失败');
        }
        return response.blob();
    },

    async exportAgentWorkload(params: {
        accountId: number;
        startDate?: string;
        endDate?: string;
        period?: '30d';
    }): Promise<AgentWorkloadExportDownload> {
        const response = await fetch(`${API_BASE_URL}/statistics/agents/export${buildQuery(params)}`, {
            headers: getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '导出客服工作量失败');
        }
        return {
            blob: await response.blob(),
            filename: parseDownloadFilename(
                response.headers.get('Content-Disposition'),
                '客服工作量.xlsx'
            ),
        };
    },

    async createQualityReviewManualBatch(payload: { accountId: number; emailIds: number[]; ticketIds?: number[]; reason?: string }): Promise<QualityReviewBatchResponse> {
        const response = await fetch(`${API_BASE_URL}/quality-review/batches/manual`, {
            method: 'POST',
            headers: getAuthHeaders(),
            body: JSON.stringify(payload)
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '手工入队失败');
        }
        return response.json();
    },

    async createQualityReviewRandomBatch(payload: { accountId: number; filters: Record<string, string | number | boolean | undefined>; sampleSize: number }): Promise<QualityReviewBatchResponse> {
        const response = await fetch(`${API_BASE_URL}/quality-review/batches/random`, {
            method: 'POST',
            headers: getAuthHeaders(),
            body: JSON.stringify(payload)
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '随机抽样入队失败');
        }
        return response.json();
    },

    async createQualityReviewCategoryBatch(payload: { accountId: number; filters: Record<string, string | number | boolean | undefined> }): Promise<QualityReviewBatchResponse> {
        const response = await fetch(`${API_BASE_URL}/quality-review/batches/category`, {
            method: 'POST',
            headers: getAuthHeaders(),
            body: JSON.stringify(payload)
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '按问题类型入队失败');
        }
        return response.json();
    },
};
