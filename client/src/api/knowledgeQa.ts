const BASE = '/api/knowledge-qa';

export interface KnowledgeQaReference {
    n: number;
    id: string;
    title: string;
    excerpt: string;
    score?: number | null;
    images?: { kb: string; ref: string }[];
    knowledgeId?: string;
    knowledgeBaseId?: string;
    sectionHeading?: string;
    expanded?: boolean;
    sectionTruncated?: boolean;
    isOfficialSite?: boolean;
    isSupplemental?: boolean;
    matchedQuestionIds?: string[];
}
export interface KnowledgeQaMessage {
    id: number | string; mode: 'analyze' | 'question'; question: string; issues: string[] | null; answer: string;
    references: KnowledgeQaReference[]; noMatch: boolean; status: 'completed' | 'failed'; errorMessage: string | null;
    userId: number | null; createdAt: string;
    feedback?: KnowledgeQaFeedback | null; feedbackReason?: string | null;
}
export type KnowledgeQaFeedback = 'up' | 'down';
export const KNOWLEDGE_FEEDBACK_REASONS = ['答非所问', '手册没有', '信息过时', '其他'] as const;
export type KnowledgeQaStage = 'summarizing' | 'searching' | 'answering';
export type KnowledgeQaEvent =
    | { type: 'status'; stage: KnowledgeQaStage }
    | { type: 'issues'; issues: string[] }
    | { type: 'references'; references: KnowledgeQaReference[] }
    | { type: 'delta'; text: string }
    | { type: 'reset' }
    | { type: 'done'; messageId: number | string; noMatch: boolean; message?: string }
    | { type: 'error'; message: string };
export type KnowledgeQaAskBody = { mode: 'analyze' } | { mode: 'question'; question: string };
export interface KnowledgeMailboxConfig { accountId: number; name: string; externalCode: string | null; knowledgeBaseIds: string[]; enabled: boolean }
export interface KnowledgeBaseOption { id: string; name: string }

class KnowledgeQaError extends Error {
    status: number;
    constructor(message: string, status = 0) { super(message); this.name = 'KnowledgeQaError'; this.status = status; }
}

function headers(json = false): Record<string, string> {
    const result: Record<string, string> = { Authorization: `Bearer ${localStorage.getItem('token')}` };
    if (json) result['Content-Type'] = 'application/json';
    return result;
}

async function failure(response: Response, fallback: string): Promise<KnowledgeQaError> {
    let message = fallback;
    try {
        const body = await response.json() as { error?: unknown };
        if (typeof body?.error === 'string' && body.error) message = body.error;
    } catch { /* keep fallback */ }
    return new KnowledgeQaError(message, response.status);
}

async function getJson<T>(path: string, fallback: string, signal?: AbortSignal): Promise<T> {
    const response = await fetch(`${BASE}${path}`, { headers: headers(), signal });
    if (!response.ok) throw await failure(response, fallback);
    return await response.json() as T;
}

/** Parses one SSE block (lines between blank lines) into an event, or null when unusable. */
export function parseKnowledgeQaBlock(block: string): KnowledgeQaEvent | null {
    let name = 'message';
    const data: string[] = [];
    for (const raw of block.split('\n')) {
        const line = raw.replace(/\r$/, '');
        if (line.startsWith('event:')) name = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    if (!data.length) return null;
    let payload: unknown;
    try { payload = JSON.parse(data.join('\n')); } catch { return null; }
    const body = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    switch (name) {
        case 'status': return typeof body.stage === 'string' ? { type: 'status', stage: body.stage as KnowledgeQaStage } : null;
        case 'issues': return Array.isArray(body.issues) ? { type: 'issues', issues: body.issues.map(String) } : null;
        case 'references': return Array.isArray(payload) ? { type: 'references', references: payload as KnowledgeQaReference[] } : null;
        case 'delta': return typeof body.text === 'string' ? { type: 'delta', text: body.text } : null;
        case 'reset': return { type: 'reset' };
        case 'done': return { type: 'done', messageId: body.messageId as number | string, noMatch: body.noMatch === true,
            message: typeof body.message === 'string' ? body.message : undefined };
        case 'error': return { type: 'error', message: typeof body.message === 'string' && body.message ? body.message : '知识库暂时不可用，请稍后重试' };
        default: return null;
    }
}

export const knowledgeQaApi = {
    async ask(emailId: number | string, body: KnowledgeQaAskBody, onEvent: (event: KnowledgeQaEvent) => void, signal?: AbortSignal): Promise<void> {
        const response = await fetch(`${BASE}/emails/${emailId}/ask`, { method: 'POST', headers: headers(true), body: JSON.stringify(body), signal });
        if (!response.ok) throw await failure(response, '知识库暂时不可用，请稍后重试');
        const reader = response.body?.getReader();
        if (!reader) throw new KnowledgeQaError('知识库暂时不可用，请稍后重试');
        const decoder = new TextDecoder();
        let buffer = '';
        const flush = (text: string) => { const event = parseKnowledgeQaBlock(text); if (event) onEvent(event); };
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const blocks = buffer.split(/\r?\n\r?\n/);
            buffer = blocks.pop() ?? '';
            blocks.forEach(flush);
        }
        buffer += decoder.decode();
        if (buffer.trim()) flush(buffer);
    },
    async messages(emailId: number | string, signal?: AbortSignal): Promise<KnowledgeQaMessage[]> {
        const result = await getJson<{ messages: KnowledgeQaMessage[] }>(`/emails/${emailId}/messages`, '读取历史记录失败', signal);
        return result.messages ?? [];
    },
    async clearMessages(emailId: number | string): Promise<void> {
        const response = await fetch(`${BASE}/emails/${emailId}/messages`, { method: 'DELETE', headers: headers() });
        if (!response.ok) throw await failure(response, '清空记录失败，请重试');
    },
    async feedback(messageId: string, value: KnowledgeQaFeedback, reason?: string | null): Promise<void> {
        const response = await fetch(`${BASE}/messages/${encodeURIComponent(messageId)}/feedback`, { method: 'POST', headers: headers(true),
            body: JSON.stringify({ value, reason: value === 'down' ? reason ?? null : null }) });
        if (!response.ok) throw await failure(response, '反馈提交失败，请重试');
    },
    async fetchImage(kb: string, ref: string, signal?: AbortSignal): Promise<Blob> {
        const response = await fetch(`${BASE}/images?kb=${encodeURIComponent(kb)}&ref=${encodeURIComponent(ref)}`, { headers: headers(), signal });
        if (!response.ok) throw await failure(response, '图片加载失败');
        return await response.blob();
    },
    async mailboxes(signal?: AbortSignal): Promise<KnowledgeMailboxConfig[]> {
        return (await getJson<{ mailboxes: KnowledgeMailboxConfig[] }>('/config/mailboxes', '读取邮箱配置失败', signal)).mailboxes ?? [];
    },
    async knowledgeBases(signal?: AbortSignal): Promise<KnowledgeBaseOption[]> {
        return (await getJson<{ knowledgeBases: KnowledgeBaseOption[] }>('/config/knowledge-bases', '读取知识库列表失败', signal)).knowledgeBases ?? [];
    },
    async saveMailbox(accountId: number, body: { knowledgeBaseIds: string[]; enabled: boolean }): Promise<void> {
        const response = await fetch(`${BASE}/config/mailboxes/${accountId}`, { method: 'PUT', headers: headers(true), body: JSON.stringify(body) });
        if (!response.ok) throw await failure(response, '保存失败，请重试');
    },
};
export type KnowledgeQaApi = typeof knowledgeQaApi;
