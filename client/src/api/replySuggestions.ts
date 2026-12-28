import type { KnowledgeQaReference } from './knowledgeQa';

type ReplySuggestionStatus = 'pending' | 'running' | 'ready' | 'failed' | 'skipped' | 'superseded' | 'merged';
type ReplySuggestionRejectReason = '不准确' | '不完整' | '语气不合适' | '不适用' | '其他';
export const REPLY_SUGGESTION_REJECT_REASONS: ReplySuggestionRejectReason[] = ['不准确', '不完整', '语气不合适', '不适用', '其他'];

interface ReplySuggestionBranch { if: string; replyZh: string; mode?: 'append' | 'replace' }
interface ReplySuggestionQuestionResolution {
    id?: string;
    question: string;
    status: 'answered' | 'needs_account_check' | 'needs_customer_info' | 'missing_knowledge' | 'retrieval_failed';
    refIds?: number[];
    note?: string;
}
interface ReplySuggestionCaseDetail {
    version: number;
    caseType: 'knowledge' | 'account' | 'mixed' | 'no_reply';
    replyZh: string;
    mustCheck: string[];
    conditionalReplies: ReplySuggestionBranch[];
    basis: string[];
    notes: string;
    caseIds: number[];
    questionResolutions?: ReplySuggestionQuestionResolution[];
    missingKnowledgeQuestions?: string[];
    insertedBranch?: number | null;
}
export interface ReplySuggestion {
    id: string; emailId: number; accountId: number; status: ReplySuggestionStatus;
    skipReason: 'spam' | 'automated_sender' | 'disabled' | 'cap' | 'empty' | 'duplicate' | 'handled' | null;
    relatedEmailIds: number[]; mergedIntoId: string | null; mergedIntoEmailId: number | null; contactCount: number;
    coverage: 'full' | 'partial' | 'none' | null; riskLevel: 'low' | 'medium' | 'high' | null;
    riskReason: 'repeated_unresolved' | 'previous_auto_reply' | null; confidence: number | null;
    predictedCategory: string | null; chineseAnswer: string | null; caseDetail: ReplySuggestionCaseDetail | null;
    customerDraft: string | null; customerLanguage: string | null;
    intent: 'needs_reply' | 'no_reply_needed' | null; references: KnowledgeQaReference[];
    outcome: 'unchanged' | 'edited' | 'rewritten' | 'used' | 'not_used' | 'rejected' | null; rejectReason: string | null;
    insertedAt: string | null; error: string | null; notBefore: string; createdAt: string; updatedAt: string;
}
export interface ReplySuggestionMailboxSetting { accountId: number; name: string; suggestionsEnabled: boolean; dailyCap: number }
export interface ReplySuggestionOverviewGroup {
    accountId: number; category: string; suggestions: number;
    coverage: { full: number; partial: number; none: number };
    outcomes: { unchanged: number; edited: number; rewritten: number; used: number; not_used: number; rejected: number };
    agreement: { judged: number; sameHandlingYes: number; sameHandlingYesPartial: number; usable: number; invented: number };
    adoptionEligible: number; categoryCompared: number; categoryMatched: number; totalTokens: number;
}

export const REPLY_SUGGESTION_INSERT_ERROR = '未能插入建议，请重试';

async function request<T>(path: string, options: RequestInit = {}, fallback?: string): Promise<T> {
    const transportError = (error: unknown) => { throw fallback ? new Error(fallback) : error; };
    const response = await fetch(`/api${path}`, {
        ...options, headers: { Authorization: `Bearer ${localStorage.getItem('token')}`, ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers },
    }).catch(transportError);
    if (!response.ok) {
        let message = fallback ?? '操作失败，请重试';
        if (!fallback || response.status < 500) {
            try { const body = await response.json() as { error?: unknown }; if (typeof body.error === 'string' && body.error.trim()) message = body.error; }
            catch { /* keep the plain message */ }
        }
        throw new Error(message);
    }
    return await response.json().catch(transportError) as T;
}
const post = <T,>(path: string, body?: unknown, fallback?: string) => request<T>(path, { method: 'POST', body: JSON.stringify(body ?? {}) }, fallback);

export const replySuggestionsApi = {
    forEmail: (emailId: number, signal?: AbortSignal) => request<ReplySuggestion | null>(`/emails/${emailId}/reply-suggestion`, { signal }),
    generate: (emailId: number) => post<ReplySuggestion>(`/emails/${emailId}/reply-suggestion/generate`),
    insert: async (id: string, body?: { branchIndex?: number }) => {
        const data: unknown = await post<unknown>(`/reply-suggestions/${encodeURIComponent(id)}/insert`, body, REPLY_SUGGESTION_INSERT_ERROR);
        const record = data as Record<string, unknown> | null;
        if (!record || typeof record !== 'object' || Array.isArray(record)
            || String(record.id) !== String(id)
            || typeof record.insertedAt !== 'string' || record.insertedAt.trim().length === 0
            || !Array.isArray(record.references)) {
            throw new Error(REPLY_SUGGESTION_INSERT_ERROR);
        }
        return data as ReplySuggestion;
    },
    reject: (id: string, reason: ReplySuggestionRejectReason) => post<ReplySuggestion>(`/reply-suggestions/${encodeURIComponent(id)}/reject`, { reason }),
    regenerate: (id: string) => post<ReplySuggestion>(`/reply-suggestions/${encodeURIComponent(id)}/regenerate`),
    settings: (signal?: AbortSignal) => request<{ enabled: boolean; modelConfigured?: boolean; mailboxes: ReplySuggestionMailboxSetting[] }>('/ai-reply/settings', { signal }),
    updateSettings: (body: { accountId: number; suggestionsEnabled: boolean; dailyCap: number }) =>
        request<{ accountId: number; suggestionsEnabled: boolean; dailyCap: number }>('/ai-reply/settings', { method: 'PUT', body: JSON.stringify(body) }),
    overview: (days: 7 | 30, signal?: AbortSignal) => request<{ days: number; since: string; groups: ReplySuggestionOverviewGroup[] }>(`/ai-reply/overview?days=${days}`, { signal }),
};
export type ReplySuggestionsApi = typeof replySuggestionsApi;
