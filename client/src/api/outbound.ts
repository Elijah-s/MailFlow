import { API_BASE_URL } from './shared';
import type { CloseEmailPayload, Email } from './types/mail';
import type { OutboundSendResponse } from './types/outbound';

export class OutboundSendApiError extends Error {
    status: number;
    code?: string;
    preserveIntent: boolean;

    constructor(message: string, status: number, code?: string) {
        super(message);
        this.name = 'OutboundSendApiError';
        this.status = status;
        this.code = code;
        this.preserveIntent = status === 202
            || status >= 500
            || code === 'OUTBOUND_SEND_UNKNOWN'
            || code === 'OUTBOUND_SEND_IN_PROGRESS'
            || code === 'OUTBOUND_IDEMPOTENCY_KEY_REUSED';
    }
}

async function readOutboundSendError(response: Response, fallback: string): Promise<OutboundSendApiError> {
    const payload = await response.json().catch(() => ({})) as { error?: unknown; code?: unknown };
    const message = typeof payload.error === 'string' && payload.error.trim()
        ? payload.error
        : response.status === 202
            ? '发送请求正在处理，请稍后使用相同内容重试'
            : fallback;
    const code = typeof payload.code === 'string' ? payload.code : undefined;
    return new OutboundSendApiError(message, response.status, code);
}

export const outboundApi = {
    async replyToEmail(emailId: number, content: string, isHtml: boolean = false, attachments: Array<{ filename: string; path: string; size?: number; contentType?: string }> = [], bcc: string[] = [], subject?: string, idempotencyKey?: string, replySuggestionId?: string): Promise<OutboundSendResponse> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/emails/${emailId}/reply`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`,
                ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
            },
            body: JSON.stringify({ content, isHtml, attachments, bcc, subject, ...(replySuggestionId ? { replySuggestionId } : {}) }),
        });
        if (!response.ok || response.status === 202) {
            throw await readOutboundSendError(response, 'Failed to send reply');
        }
        return response.json();
    },

    async forwardEmail(
        emailId: number,
        to: string,
        message: string,
        idempotencyKey?: string,
        options?: { forwardVersion?: 1 | 2 },
    ): Promise<OutboundSendResponse> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/emails/${emailId}/forward`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`,
                ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
            },
            body: JSON.stringify({
                to,
                message,
                ...(options?.forwardVersion ? { forwardVersion: options.forwardVersion } : {}),
            }),
        });
        if (!response.ok || response.status === 202) {
            throw await readOutboundSendError(response, '转发失败');
        }
        return response.json();
    },

    async composeEmail(payload: {
        accountId: number;
        to: string[];
        cc?: string[];
        bcc?: string[];
        subject: string;
        content: string;
        isHtml?: boolean;
        attachments?: Array<{ filename: string; path: string; size?: number; contentType?: string }>;
    }, idempotencyKey?: string): Promise<OutboundSendResponse> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/emails/compose`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`,
                ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
            },
            body: JSON.stringify({
                accountId: payload.accountId,
                to: payload.to,
                cc: payload.cc || [],
                bcc: payload.bcc || [],
                subject: payload.subject,
                content: payload.content,
                isHtml: payload.isHtml ?? true,
                attachments: payload.attachments || [],
            }),
        });
        if (!response.ok || response.status === 202) {
            throw await readOutboundSendError(response, '发送邮件失败');
        }
        return response.json();
    },

    async searchPresetAddresses(query: string = ''): Promise<string[]> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/addresses/search?q=${encodeURIComponent(query)}`, {
            headers: {
                'Authorization': `Bearer ${token}`,
            },
        });
        if (!response.ok) return [];
        const data = await response.json().catch(() => ({})) as { addresses?: string[] };
        return Array.isArray(data.addresses) ? data.addresses : [];
    },

    async fetchEmailAttachments(emailId: number, force: boolean = false): Promise<{ success: boolean; skipped: boolean; reason?: string; attachments?: Email['attachments']; email?: Email }> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/emails/${emailId}/fetch-attachments`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({ force }),
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.error || '拉取附件失败');
        }
        return response.json();
    },

    async closeEmail(emailId: number, payload: CloseEmailPayload): Promise<{ success: boolean; email: Email; closedTickets: number }> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/emails/${emailId}/close`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify(payload),
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.error || '结案失败');
        }
        return response.json();
    },
};
