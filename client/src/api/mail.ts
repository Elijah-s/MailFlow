import { API_BASE_URL, buildQuery, getAuthHeaders } from './shared';
import type {
    Agent,
    Email,
    EmailThreadResponse,
    ThreadItem,
    EmailsPage,
    HandlerOption,
    MailAccount,
    SearchParams,
    SearchResult,
    SenderNoteMutationResponse,
    SenderNoteResponse,
} from './types/mail';

export interface PageParams {
    limit?: number;
    offset?: number;
    cursor?: string;
    includeCounts?: '0';
}

// Only a cursor continuation can omit statistics. A legacy server may return fresh totals.
function completePage<T extends EmailsPage>(raw: Omit<T,'count'> & { count?: number }, previous?: EmailsPage): T {
    const count = raw.count ?? previous?.count;
    if (count == null) throw new Error('缺少邮件统计');
    return { ...raw, count, unreadCount: raw.unreadCount ?? previous?.unreadCount } as T;
}

type PageOptions = { signal?: AbortSignal; previous?: EmailsPage };

async function fetchPage(path: string, params: PageParams, { signal, previous }: PageOptions): Promise<EmailsPage> {
    const continuation = params.cursor ? previous : undefined;
    if (continuation) params = { ...params, includeCounts: '0' };
    const response = await fetch(`${API_BASE_URL}/emails${path}${buildQuery(params)}`, {
        headers: { 'Authorization': `Bearer ${localStorage.getItem('token')}` },
        ...(signal ? { signal } : {}),
    });
    if (!response.ok) throw new Error('Failed to fetch emails');
    return completePage<EmailsPage>(await response.json(), continuation);
}

export const mailApi = {
    async searchEmails(params: SearchParams, options: PageOptions = {}): Promise<SearchResult> {
        const searchParams = new URLSearchParams();

        if (params.mode) searchParams.append('mode', params.mode);
        if (params.q) searchParams.append('q', params.q);
        if (params.subject) searchParams.append('subject', params.subject);
        if (params.from) searchParams.append('from', params.from);
        if (params.to) searchParams.append('to', params.to);
        if (params.hasAttachment !== undefined) searchParams.append('hasAttachment', String(params.hasAttachment));
        if (params.isRead !== undefined) searchParams.append('isRead', String(params.isRead));
        if (params.folder) searchParams.append('folder', params.folder);
        if (params.accountId) searchParams.append('accountId', params.accountId.toString());
        if (params.dateFrom) searchParams.append('dateFrom', params.dateFrom);
        if (params.dateTo) searchParams.append('dateTo', params.dateTo);
        if (params.limit) searchParams.append('limit', params.limit.toString());
        if (params.offset !== undefined) searchParams.append('offset', params.offset.toString());
        if (params.cursor) searchParams.append('cursor', params.cursor);
        if (params.cursor && options.previous) searchParams.append('includeCounts', '0');
        if (params.assignedTo) searchParams.append('assignedTo', params.assignedTo);
        if (params.isReplied !== undefined) searchParams.append('isReplied', String(params.isReplied));
        if (params.handlingStatus) searchParams.append('handlingStatus', params.handlingStatus);

        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/emails/search?${searchParams}`, {
            headers: { 'Authorization': `Bearer ${token}` },
            ...(options.signal ? { signal: options.signal } : {}),
        });
        if (!response.ok) throw new Error('Search failed');
        return completePage<SearchResult>(await response.json(), params.cursor ? options.previous : undefined);
    },

    getEmailsPage(params: PageParams & { accountId?: number; folder?: string } = {}, options: PageOptions = {}) {
        return fetchPage('', params, options);
    },

    getMyTasksPage(params: PageParams = {}, options: PageOptions = {}) {
        return fetchPage('/my-tasks', { ...params, limit: params.limit ?? 100 }, options);
    },

    getMyProcessedPage(params: PageParams = {}, options: PageOptions = {}) {
        return fetchPage('/my-processed', { ...params, limit: params.limit ?? 100 }, options);
    },
    async getMyTasks(options: { signal?: AbortSignal } = {}): Promise<Email[]> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/emails/my-tasks`, {
            headers: {
                'Authorization': `Bearer ${token}`
            },
            ...(options.signal ? { signal: options.signal } : {}),
        });
        if (!response.ok) throw new Error('Failed to fetch my tasks');
        return response.json();
    },

    async getMyProcessed(options: { signal?: AbortSignal } = {}): Promise<Email[]> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/emails/my-processed`, {
            headers: {
                'Authorization': `Bearer ${token}`
            },
            ...(options.signal ? { signal: options.signal } : {}),
        });
        if (!response.ok) throw new Error('Failed to fetch processed emails');
        return response.json();
    },

    async getEmail(id: number, options: { signal?: AbortSignal } = {}): Promise<Email> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/emails/${id}`, {
            headers: { 'Authorization': `Bearer ${token}` },
            ...(options.signal ? { signal: options.signal } : {}),
        });
        if (!response.ok) throw new Error('Failed to fetch email');
        return response.json();
    },

    async getEmailThread(id: number, options: { signal?: AbortSignal; view?: 'summary' } = {}): Promise<Omit<EmailThreadResponse,'results'> & {results:ThreadItem[]}> {
        const url = API_BASE_URL + '/emails/' + id + '/thread' + (options.view === 'summary' ? '?view=summary' : '');
        const response = await fetch(url, { headers:getAuthHeaders(), signal:options.signal });
        if (!response.ok) throw new Error('Failed to fetch email thread');
        return response.json();
    },
    async getThreadItem(seedId: number, itemId: number, signal: AbortSignal): Promise<Email> {
        const response = await fetch(API_BASE_URL + '/emails/' + seedId + '/thread?view=item&itemId=' + itemId,
            { headers:getAuthHeaders(), signal, cache:'no-store' });
        if (!response.ok) throw new Error('历史邮件加载失败');
        const result: Email = await response.json();
        if (result.id !== itemId) throw new Error('历史邮件已变更');
        return result;
    },

    async getSenderNote(id: number, options: { signal?: AbortSignal } = {}): Promise<SenderNoteResponse> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/emails/${id}/sender-note`, {
            headers: { 'Authorization': `Bearer ${token}` },
            ...(options.signal ? { signal: options.signal } : {}),
        });
        if (!response.ok) throw new Error('Failed to fetch sender note');
        return response.json();
    },

    async saveSenderNote(id: number, note: string): Promise<SenderNoteMutationResponse> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/emails/${id}/sender-note`, {
            method: 'PUT',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({ note }),
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.error || 'Failed to save sender note');
        }
        return response.json();
    },

    async getRemoteImageToken(id: number, options: { signal?: AbortSignal } = {}): Promise<string> {
        const response = await fetch(`${API_BASE_URL}/emails/${id}/remote-image-token`, {
            method: 'POST',
            headers: getAuthHeaders(),
            ...(options.signal ? { signal: options.signal } : {}),
        });
        if (!response.ok) throw new Error('Failed to get remote image token');
        const data = await response.json() as { token: string };
        return data.token;
    },

    async getInlineImageToken(id: number, options: { signal?: AbortSignal } = {}): Promise<string> {
        const response = await fetch(`${API_BASE_URL}/emails/${id}/inline-image-token`, {
            method: 'POST',
            headers: getAuthHeaders(),
            ...(options.signal ? { signal: options.signal } : {}),
        });
        if (!response.ok) throw new Error('Failed to get inline image token');
        const data = await response.json() as { token: string };
        return data.token;
    },

    async getSameSenderEmails(id: number, options: { signal?: AbortSignal } = {}): Promise<{ count: number; emails: Array<{ id: number; subject: string; receivedAt: string; handlingStatus: string | null; isReplied: boolean }> }> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/emails/${id}/same-sender`, {
            headers: { 'Authorization': `Bearer ${token}` },
            ...(options.signal ? { signal: options.signal } : {}),
        });
        if (!response.ok) throw new Error('Failed to fetch same-sender emails');
        return response.json();
    },

    async getAgents(options: { signal?: AbortSignal } = {}): Promise<Agent[]> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/agents`, {
            headers: { 'Authorization': `Bearer ${token}` },
            ...(options.signal ? { signal: options.signal } : {}),
        });
        if (!response.ok) throw new Error('Failed to fetch agents');
        return response.json();
    },

    async getHandlers(options: { signal?: AbortSignal } = {}): Promise<HandlerOption[]> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/handlers`, {
            headers: { 'Authorization': `Bearer ${token}` },
            ...(options.signal ? { signal: options.signal } : {}),
        });
        if (!response.ok) throw new Error('Failed to fetch handlers');
        return response.json();
    },

    async assignEmail(emailId: number, agentId: number | null): Promise<Email> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/emails/${emailId}/assign`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({ agentId }),
        });
        if (!response.ok) {
            const payload = await response.json().catch(() => ({}));
            const fallback = agentId === null ? '取消指派失败，请稍后重试' : '指派失败，请稍后重试';
            throw Object.assign(new Error(payload.error || fallback), {
                status: response.status,
                code: payload.code,
            });
        }
        return (await response.json()).email;
    },

    async updateEmail(emailId: number, updates: Partial<Email>): Promise<Email> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/emails/${emailId}`, {
            method: 'PATCH',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify(updates),
        });
        if (!response.ok) throw new Error('Failed to update email');
        return (await response.json()).email;
    },

    async markAllAsRead(folder: string, accountId?: number): Promise<void> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/emails/mark-all-read`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({ folder, accountId }),
        });
        if (!response.ok) throw new Error('Failed to mark all as read');
    },

    async getAccounts(): Promise<MailAccount[]> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/accounts`, {
            headers: { 'Authorization': `Bearer ${token}` }
        });
        if (!response.ok) throw new Error('Failed to fetch accounts');
        return response.json();
    },
};
