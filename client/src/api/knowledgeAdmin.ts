import type { KnowledgeBaseOption } from './knowledgeQa';

const BASE = '/api/knowledge-admin';
export type KnowledgeAdminStatus = 'draft' | 'publishing' | 'published' | 'failed' | 'discarded';
export type KnowledgePublishStage = 'uploading' | 'parsing' | 'verifying' | 'finalizing' | 'completed';
type KnowledgeDiffLine = { type: 'context' | 'add' | 'remove'; text: string } | { type: 'skip'; count: number };
export interface KnowledgeAdminDocument {
    fileName: string; knowledgeId: string; status: 'ready' | 'processing' | 'failed'; updatedAt: string; readOnly: boolean;
}
export interface KnowledgeAdminDraft {
    id: string; knowledgeBaseId: string; fileName: string; source: 'instruction' | 'new_topic' | 'file' | 'rollback' | 'compress';
    instruction: string; status: KnowledgeAdminStatus; summary: string;
    candidates: { fileName: string; score: number }[]; diff: KnowledgeDiffLine[];
    warnings: { code: string; message: string }[];
    verification: { question: string; hitKnowledgeIds: string[]; passed: boolean }[] | null;
    publishStage: KnowledgePublishStage | null; error: string | null; createdAt: string; publishedAt: string | null;
}
export interface KnowledgeAdminRevision {
    id: string; knowledgeBaseId: string; fileName: string; source: KnowledgeAdminDraft['source']; instruction: string;
    status: KnowledgeAdminStatus; summary: string; createdAt: string; publishedAt: string | null;
    createdByName: string | null; publishedByName: string | null; canRollback: boolean;
}
export interface KnowledgeDocumentContent { fileName: string; markdown: string; readOnly: boolean; updatedAt: string | null }
export interface KnowledgeInstructionInput { knowledgeBaseId: string; instruction: string; fileName?: string; images?: string[] }
export type KnowledgeGapStatus = 'open' | 'resolved' | 'ignored';
export interface KnowledgeGapTopic {
    id: string; knowledgeBaseId: string; title: string; sampleQuestions: string[]; signalCount: number; lastSeenAt: string;
    status: KnowledgeGapStatus; suggestedFileName: string | null; resolvedRevisionId: string | null; resolvedAt: string | null;
    updatedBy: number | null; createdAt: string; updatedAt: string;
}
export interface KnowledgeGapGrouping { status: 'idle' | 'running' | 'completed' | 'deferred' | 'failed'; lastRunAt: string | null; error: string | null; processed?: number }
export interface KnowledgeTopicInput { knowledgeBaseId: string; instruction: string; topicName?: string; images?: string[] }
export interface KnowledgeFileInput { knowledgeBaseId: string; file: File; fileName?: string; newFileName?: string }

export class KnowledgeAdminError extends Error {
    status: number;
    code: string | null;
    constructor(message: string, status: number, code: string | null = null) { super(message); this.name = 'KnowledgeAdminError'; this.status = status; this.code = code; }
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
    const response = await fetch(`${BASE}${path}`, {
        ...options, headers: { Authorization: `Bearer ${localStorage.getItem('token')}`, ...options.headers },
    });
    if (!response.ok) {
        let message = '知识库操作失败，请重试';
        let code: string | null = null;
        try {
            const body = await response.json() as { error?: unknown; code?: unknown };
            if (typeof body.error === 'string' && body.error) message = body.error;
            if (typeof body.code === 'string') code = body.code;
        } catch { /* A non-JSON gateway error still needs a visible message. */ }
        throw new KnowledgeAdminError(message, response.status, code);
    }
    return await response.json() as T;
}
function post<T>(path: string, body?: unknown, signal?: AbortSignal) {
    return request<T>(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}), signal });
}

export const knowledgeAdminApi = {
    async knowledgeBases(signal?: AbortSignal): Promise<KnowledgeBaseOption[]> {
        return (await request<{ knowledgeBases: KnowledgeBaseOption[] }>('/knowledge-bases', { signal })).knowledgeBases;
    },
    async documents(knowledgeBaseId: string, signal?: AbortSignal): Promise<KnowledgeAdminDocument[]> {
        return (await request<{ documents: KnowledgeAdminDocument[] }>(`/documents?${new URLSearchParams({ knowledgeBaseId })}`, { signal })).documents;
    },
    documentContent(knowledgeBaseId: string, fileName: string, signal?: AbortSignal) {
        return request<KnowledgeDocumentContent>(`/documents/content?${new URLSearchParams({ knowledgeBaseId, fileName })}`, { signal });
    },
    createDraft(body: KnowledgeInstructionInput, signal?: AbortSignal) { return post<KnowledgeAdminDraft>('/drafts', body, signal); },
    createTopicDraft(body: KnowledgeTopicInput, signal?: AbortSignal) { return post<KnowledgeAdminDraft>('/drafts/new-topic', body, signal); },
    createFileDraft(body: KnowledgeFileInput, signal?: AbortSignal) {
        const data = new FormData();
        data.append('knowledgeBaseId', body.knowledgeBaseId);
        if (body.fileName) data.append('fileName', body.fileName);
        if (body.newFileName) data.append('newFileName', body.newFileName);
        data.append('file', body.file);
        return request<KnowledgeAdminDraft>('/drafts/file', { method: 'POST', body: data, signal });
    },
    draft(id: string, signal?: AbortSignal) { return request<KnowledgeAdminDraft>(`/drafts/${encodeURIComponent(id)}`, { signal }); },
    publish(id: string, signal?: AbortSignal) { return post<KnowledgeAdminDraft>(`/drafts/${encodeURIComponent(id)}/publish`, undefined, signal); },
    discard(id: string, signal?: AbortSignal) { return post<KnowledgeAdminDraft>(`/drafts/${encodeURIComponent(id)}/discard`, undefined, signal); },
    async revisions(knowledgeBaseId: string, fileName: string, signal?: AbortSignal): Promise<KnowledgeAdminRevision[]> {
        return (await request<{ revisions: KnowledgeAdminRevision[] }>(`/revisions?${new URLSearchParams({ knowledgeBaseId, fileName })}`, { signal })).revisions;
    },
    async gaps(status: KnowledgeGapStatus | 'all', signal?: AbortSignal): Promise<{ topics: KnowledgeGapTopic[]; grouping: KnowledgeGapGrouping }> {
        return request(`/gaps?${new URLSearchParams({ status })}`, { signal });
    },
    regroupGaps(signal?: AbortSignal) { return post<{ status: 'running' | 'already_running' }>('/gaps/regroup', undefined, signal); },
    gapAction(id: string, action: 'ignore' | 'resolve' | 'reopen', signal?: AbortSignal) {
        return post<KnowledgeGapTopic>(`/gaps/${encodeURIComponent(id)}/${action}`, undefined, signal);
    },
    linkGapRevision(id: string, revisionId: string) {
        return post<KnowledgeGapTopic>(`/gaps/${encodeURIComponent(id)}/link-revision`, { revisionId });
    },
    rollback(id: string, signal?: AbortSignal) { return post<KnowledgeAdminDraft>(`/revisions/${encodeURIComponent(id)}/rollback`, undefined, signal); },
};
export type KnowledgeAdminApi = typeof knowledgeAdminApi;
