const API_BASE_URL = '/api';

export interface Email {
    id: number;
    messageId: string;
    accountId: number;
    folder: string;
    from: string;
    fromName: string;
    to: string;
    subject: string;
    body: string;
    htmlBody?: string;
    preview: string;
    receivedAt: string;
    isRead: boolean;
    hasAttachment: boolean;
    attachmentsCached?: boolean;
    attachmentsNeedsFetch?: boolean;
    attachmentsPresentCount?: number;
    attachmentsMissingCount?: number;
    attachmentsTotalCount?: number;
    attachments: Array<{
        filename: string;
        path: string;
        size: number;
        contentType: string;
        cached?: boolean;
    }>;
    status: string;
    assignedTo: number | null;
    MailAccount?: {
        email: string;
    };
    assignee?: {
        displayName: string;
    };
    direction?: 'incoming' | 'outgoing';
    category?: string | null;
    handlingStatus?: 'replied_closed' | 'replied_followup' | 'pending_verification' | 'on_hold' | 'open' | null;
    isReplied?: boolean;
    isForwarded?: boolean;
    notes?: string | null;
    // 争议退款用户信息
    disputeInfo?: {
        hasDispute: boolean;
        totalAmount?: string;
        orderCount?: number;
        latestDisputeAt?: string;
        orders?: Array<{
            transaction_id: string;
            description: string;
            created_at: string;
            amount: string;
            source: string;
        }>;
        checkedAt?: string;
    } | null;
}

export interface MailAccount {
    id: number;
    email: string;
    imapHost: string;
    smtpHost: string;
    folders?: string[]; // Available folders from IMAP server
}

export interface Agent {
    id: number;
    displayName: string;
    username: string;
}

export interface SearchParams {
    q?: string;           // General search query
    subject?: string;     // Search in subject
    from?: string;        // Search in sender
    to?: string;          // Search in recipient
    hasAttachment?: boolean;
    isRead?: boolean;
    folder?: string;
    accountId?: number;
    dateFrom?: string;    // ISO date string
    dateTo?: string;      // ISO date string
    limit?: number;
    assignedTo?: string;  // Agent ID or 'unassigned'
    isReplied?: boolean;  // Filter by replied status
}

export interface SearchResult {
    results: Email[];
    count: number;
    query: SearchParams;
}

export interface EmailsPage {
    results: Email[];
    count: number;
    limit: number;
    offset: number;
}

export interface CloseEmailPayload {
    reason: 'duplicate' | 'no_reply';
    canonicalEmailId?: number | null;
    note?: string;
    category?: string;  // Optional: set email category (e.g. 'spam')
}

class ApiClient {
    async searchEmails(params: SearchParams): Promise<SearchResult> {
        const searchParams = new URLSearchParams();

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
        if (params.assignedTo) searchParams.append('assignedTo', params.assignedTo);
        if (params.isReplied !== undefined) searchParams.append('isReplied', String(params.isReplied));

        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/emails/search?${searchParams}`, {
            headers: { 'Authorization': `Bearer ${token}` }
        });
        if (!response.ok) throw new Error('Search failed');
        return response.json();
    }

    async getEmailsPage(params: { accountId?: number; folder?: string; limit?: number; offset?: number } = {}): Promise<EmailsPage> {
        const searchParams = new URLSearchParams();
        if (params.accountId) searchParams.set('accountId', String(params.accountId));
        if (params.folder) searchParams.set('folder', params.folder);
        if (params.limit) searchParams.set('limit', String(params.limit));
        if (params.offset) searchParams.set('offset', String(params.offset));

        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/emails?${searchParams}`, {
            headers: { 'Authorization': `Bearer ${token}` }
        });
        if (!response.ok) throw new Error('Failed to fetch emails');
        return response.json();
    }

    async getMyTasks(): Promise<Email[]> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/emails/my-tasks`, {
            headers: {
                'Authorization': `Bearer ${token}`
            }
        });
        if (!response.ok) throw new Error('Failed to fetch my tasks');
        return response.json();
    }

    async getMyProcessed(): Promise<Email[]> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/emails/my-processed`, {
            headers: {
                'Authorization': `Bearer ${token}`
            }
        });
        if (!response.ok) throw new Error('Failed to fetch processed emails');
        return response.json();
    }

    async getEmail(id: number): Promise<Email> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/emails/${id}`, {
            headers: { 'Authorization': `Bearer ${token}` }
        });
        if (!response.ok) throw new Error('Failed to fetch email');
        return response.json();
    }

    async getAgents(): Promise<Agent[]> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/agents`, {
            headers: { 'Authorization': `Bearer ${token}` }
        });
        if (!response.ok) throw new Error('Failed to fetch agents');
        return response.json();
    }

    async assignEmail(emailId: number, agentId: number | null): Promise<void> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/emails/${emailId}/assign`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({ agentId }),
        });
        if (!response.ok) throw new Error('Failed to assign email');
    }

    async updateEmail(emailId: number, updates: Partial<Email>): Promise<void> {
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
    }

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
    }

    async getAccounts(): Promise<MailAccount[]> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/accounts`, {
            headers: { 'Authorization': `Bearer ${token}` }
        });
        if (!response.ok) throw new Error('Failed to fetch accounts');
        return response.json();
    }

    async replyToEmail(emailId: number, content: string, isHtml: boolean = false, attachments: Array<{ filename: string; path: string; size?: number; contentType?: string }> = [], bcc: string[] = [], subject?: string): Promise<{ success: boolean; messageId: string }> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/emails/${emailId}/reply`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({ content, isHtml, attachments, bcc, subject }),
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || 'Failed to send reply');
        }
        return response.json();
    }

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
    }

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
    }

    async polishText(text: string, style: 'professional' | 'friendly' | 'concise'): Promise<{ polished: string }> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/ai/polish`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({ text, style }),
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || 'Polishing failed');
        }
        return response.json();
    }

    // Simple text translation - faster than full polish for review purposes
    async translateText(text: string): Promise<string> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/translate`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({ text }),
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '翻译失败');
        }
        const result = await response.json();
        // Handle structured translation response
        if (result.translation && Array.isArray(result.translation)) {
            return result.translation.map((seg: { translated?: string }) => seg.translated || '').join('\n\n');
        }
        return result.translation || '';
    }

    async smartPolishText(text: string, originalEmail: Email): Promise<{ polished: string; polishedChinese?: string; detectedLanguage: string; targetLanguage: string; original: string }> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/ai/smart-polish`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({
                text,
                originalEmail: {
                    from: originalEmail.from,
                    fromName: originalEmail.fromName,
                    subject: originalEmail.subject,
                    body: originalEmail.body
                },
                accountEmail: originalEmail.MailAccount?.email || originalEmail.to
            }),
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '智能润色失败');
        }
        return response.json();
    }

    // Streaming smart polish - real-time text generation
    async smartPolishTextStream(
        text: string,
        originalEmail: Email,
        onChunk: (chunk: string) => void
    ): Promise<{ polished: string; polishedChinese?: string; detectedLanguage: string; targetLanguage: string; original: string }> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/ai/smart-polish-stream`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({
                text,
                originalEmail: {
                    from: originalEmail.from,
                    fromName: originalEmail.fromName,
                    subject: originalEmail.subject,
                    body: originalEmail.body
                },
                accountEmail: originalEmail.MailAccount?.email || originalEmail.to
            }),
        });

        if (!response.ok) {
            throw new Error('智能润色失败');
        }

        const reader = response.body?.getReader();
        if (!reader) {
            throw new Error('无法获取响应流');
        }

        const decoder = new TextDecoder();
        let buffer = '';
        let finalResult: { polished: string; polishedChinese?: string; detectedLanguage: string; targetLanguage: string; original: string } | null = null;

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });

            // Process complete SSE lines
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';

            for (const line of lines) {
                if (line.startsWith('data: ')) {
                    const data = line.slice(6).trim();
                    if (!data) continue;

                    let parsed: any;
                    try {
                        parsed = JSON.parse(data);
                    } catch {
                        continue;
                    }

                    if (parsed?.error) {
                        throw new Error(String(parsed.error));
                    }

                    if (parsed?.chunk) {
                        onChunk(String(parsed.chunk));
                    }

                    if (parsed?.done) {
                        finalResult = {
                            polished: parsed.polished,
                            polishedChinese: parsed.polishedChinese,
                            detectedLanguage: parsed.detectedLanguage,
                            targetLanguage: parsed.targetLanguage,
                            original: parsed.original
                        };
                    }
                }
            }
        }

        // Process any remaining buffered line when stream ends (no trailing newline).
        if (buffer.trim().startsWith('data: ')) {
            const data = buffer.trim().slice(6).trim();
            if (data) {
                let parsed: any;
                try {
                    parsed = JSON.parse(data);
                } catch {
                    parsed = null;
                }

                if (parsed?.error) {
                    throw new Error(String(parsed.error));
                }

                if (parsed?.done) {
                    finalResult = {
                        polished: parsed.polished,
                        polishedChinese: parsed.polishedChinese,
                        detectedLanguage: parsed.detectedLanguage,
                        targetLanguage: parsed.targetLanguage,
                        original: parsed.original
                    };
                }
            }
        }

        if (!finalResult) {
            throw new Error('未收到完整响应');
        }

        return finalResult;
    }

    // Authentication
    async login(username: string, password: string): Promise<{
        token: string;
        user: {
            id: number;
            username: string;
            displayName: string;
            role: 'superadmin' | 'admin' | 'agent';
            department?: 'operations' | 'support' | 'agent';
        };
    }> {
        const response = await fetch(`${API_BASE_URL}/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username, password })
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '登录失败');
        }
        const data = await response.json();
        // 保存 token 到 localStorage
        localStorage.setItem('token', data.token);
        localStorage.setItem('user', JSON.stringify(data.user));
        return data;
    }

    // User Management APIs
    private getAuthHeaders() {
        const token = localStorage.getItem('token');
        return {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${token}`
        };
    }

    async getUsers(): Promise<UsersResponse> {
        const response = await fetch(`${API_BASE_URL}/users`, {
            headers: this.getAuthHeaders()
        });
        if (!response.ok) throw new Error('Failed to fetch users');
        return response.json();
    }

    async createUser(userData: { username: string; password: string; displayName: string; department?: string }): Promise<UserInfo> {
        const response = await fetch(`${API_BASE_URL}/users`, {
            method: 'POST',
            headers: this.getAuthHeaders(),
            body: JSON.stringify(userData)
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '创建用户失败');
        }
        return response.json();
    }

    async updateUser(userId: number, updates: { displayName?: string; department?: string; role?: string }): Promise<UserInfo> {
        const response = await fetch(`${API_BASE_URL}/users/${userId}`, {
            method: 'PUT',
            headers: this.getAuthHeaders(),
            body: JSON.stringify(updates)
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '更新用户失败');
        }
        return response.json();
    }

    async deleteUser(userId: number): Promise<void> {
        const response = await fetch(`${API_BASE_URL}/users/${userId}`, {
            method: 'DELETE',
            headers: this.getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '删除用户失败');
        }
    }

    async resetUserPassword(userId: number, newPassword: string): Promise<void> {
        const response = await fetch(`${API_BASE_URL}/users/${userId}/reset-password`, {
            method: 'POST',
            headers: this.getAuthHeaders(),
            body: JSON.stringify({ newPassword })
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '重置密码失败');
        }
    }

    // 争议查询日志 API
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
            headers: this.getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '获取争议查询日志失败');
        }
        return response.json();
    }

    async getDisputeStats(): Promise<DisputeStats> {
        const response = await fetch(`${API_BASE_URL}/dispute-logs/stats`, {
            headers: this.getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '获取争议统计失败');
        }
        return response.json();
    }

    async checkDispute(email: string): Promise<{
        hasDispute: boolean;
        totalAmount?: string;
        orderCount?: number;
        latestDisputeAt?: string;
        orders?: any[];
        error?: string;
    }> {
        const response = await fetch(`${API_BASE_URL}/dispute-check`, {
            method: 'POST',
            headers: this.getAuthHeaders(),
            body: JSON.stringify({ email })
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '手动查询失败');
        }
        return response.json();
    }

    // ===== 外部 API Key 管理 =====

    async getExternalApiKeys(): Promise<{ keys: ExternalApiKey[] }> {
        const response = await fetch(`${API_BASE_URL}/external-api-keys`, {
            headers: this.getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '获取 API Key 列表失败');
        }
        return response.json();
    }

    async createExternalApiKey(name: string, accountId: number): Promise<{ success: boolean; apiKey: ExternalApiKey; rawKey: string }> {
        const response = await fetch(`${API_BASE_URL}/external-api-keys`, {
            method: 'POST',
            headers: this.getAuthHeaders(),
            body: JSON.stringify({ name, accountId })
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '创建 API Key 失败');
        }
        return response.json();
    }

    async deleteExternalApiKey(keyId: number): Promise<{ success: boolean }> {
        const response = await fetch(`${API_BASE_URL}/external-api-keys/${keyId}`, {
            method: 'DELETE',
            headers: this.getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '删除 API Key 失败');
        }
        return response.json();
    }

    async getExternalApiLogs(params: { page?: number; limit?: number; queryEmail?: string } = {}): Promise<ExternalApiLogsResponse> {
        const searchParams = new URLSearchParams();
        if (params.page) searchParams.set('page', String(params.page));
        if (params.limit) searchParams.set('limit', String(params.limit));
        if (params.queryEmail) searchParams.set('queryEmail', params.queryEmail);

        const response = await fetch(`${API_BASE_URL}/external-api-logs?${searchParams}`, {
            headers: this.getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '获取调用日志失败');
        }
        return response.json();
    }

    async clearExternalApiLogs(): Promise<{ success: boolean; deletedCount: number }> {
        const response = await fetch(`${API_BASE_URL}/external-api-logs`, {
            method: 'DELETE',
            headers: this.getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '清空日志失败');
        }
        return response.json();
    }

    // ===== IMAP IDLE 状态查询 =====

    async getImapIdleStatus(): Promise<ImapIdleStatus> {
        const response = await fetch(`${API_BASE_URL}/imap-idle/status`, {
            headers: this.getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '获取 IMAP IDLE 状态失败');
        }
        return response.json();
    }
}

export interface UserInfo {
    id: number;
    username: string;
    displayName: string;
    role: 'superadmin' | 'admin' | 'agent';
    department?: 'operations' | 'support' | 'agent';
    createdAt?: string;
    updatedAt?: string;
}

export interface UserPermissions {
    canManage: boolean;
    canViewAIConfig?: boolean;
    canManageAIConfig?: boolean;
}

export interface UsersResponse {
    users: UserInfo[];
    permissions: UserPermissions;
}

export interface DisputeQueryLog {
    id: number;
    emailId: number;
    senderEmail: string;
    hasDispute: boolean;
    orderCount: number | null;
    totalAmount: string | null;
    apiResponse: unknown;
    error: string | null;
    queriedAt: string;
    email?: {
        id: number;
        subject: string;
        from: string;
        receivedAt: string;
        accountId: number;
    };
}

export interface DisputeLogsResponse {
    logs: DisputeQueryLog[];
    pagination: {
        page: number;
        limit: number;
        total: number;
        totalPages: number;
    };
}

export interface DisputeStats {
    totalQueries: number;
    disputeQueries: number;
    noDisputeQueries: number;
    errorQueries: number;
    last24hQueries: number;
}

// ===== 外部 API Key 管理类型 =====

export interface ExternalApiKey {
    id: number;
    name: string;
    keyPrefix: string;
    accountId: number | null;
    isActive: boolean;
    lastUsedAt: string | null;
    usageCount: number;
    createdAt: string;
    account?: {
        id: number;
        email: string;
    };
    creator?: {
        id: number;
        displayName: string;
    };
}

export interface ExternalApiLog {
    id: number;
    apiKeyId: number | null;
    endpoint: string;
    queryEmail: string | null;
    accountId: number | null;
    resultFound: boolean | null;
    resultCount: number | null;
    ipAddress: string | null;
    success: boolean;
    errorMessage: string | null;
    createdAt: string;
    apiKey?: {
        id: number;
        name: string;
        keyPrefix: string;
    };
    account?: {
        id: number;
        email: string;
    };
}

export interface ExternalApiLogsResponse {
    logs: ExternalApiLog[];
    pagination: {
        page: number;
        limit: number;
        total: number;
        totalPages: number;
    };
}

// ===== IMAP IDLE 状态类型 =====

export interface ImapIdleConnectionStatus {
    accountId: number;
    email: string;
    connected: boolean;
    isConnecting: boolean;
    reconnectAttempts: number;
    lastActivity: number; // timestamp
}

export interface ImapIdleStatus {
    isRunning: boolean;
    connections: ImapIdleConnectionStatus[];
}

export const api = new ApiClient();
