const API_BASE_URL = '/api';
const LEGACY_DRAFT_REPLY_DISABLED_MESSAGE = '旧 AI 草稿回复入口已停用，请使用 AutoReply v3 审批队列。';

function buildQuery(params: object): string {
    const searchParams = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (
            value !== undefined
            && value !== null
            && value !== ''
            && ['string', 'number', 'boolean'].includes(typeof value)
        ) {
            searchParams.set(key, String(value));
        }
    }
    const query = searchParams.toString();
    return query ? `?${query}` : '';
}

export interface Email {
    id: number;
    messageId: string;
    rfcInReplyTo?: string | null;
    rfcReferences?: string | null;
    accountId: number;
    folder: string;
    from: string;
    fromName: string;
    to: string;
    cc?: string | null;
    bcc?: string | null;
    recipientInfoIncomplete?: boolean;
    recipientInfoReason?: string | null;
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
        externalCode?: string | null;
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
    hasDraft?: boolean;
    draftStatus?: DraftReplyStatus | null;
    draftReplyId?: number | null;
    draftSubject?: string | null;
    draftError?: string | null;
    autoReplyV3ApprovalTaskId?: number | null;
    legacyDraftStatus?: DraftReplyStatus | null;
    legacyDraftReplyId?: number | null;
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

export type DraftReplyStatus = 'pending' | 'approved' | 'edited_approved' | 'rejected' | 'sent' | 'error';

export interface DraftReply {
    id: number;
    emailId: number;
    accountId: number;
    subject: string;
    body: string;
    zhReview?: string | null;
    status: DraftReplyStatus;
    triggerType: 'manual' | 'auto' | string;
    providerId?: string | null;
    model?: string | null;
    knowledgeVersion?: string | null;
    knowledgeSnapshotHash?: string | null;
    error?: string | null;
    reviewedBy?: number | null;
    reviewedAt?: string | null;
    sentAt?: string | null;
    smtpMessageId?: string | null;
    createdAt: string;
    updatedAt: string;
    email?: Pick<Email, 'id' | 'subject' | 'from' | 'fromName' | 'receivedAt' | 'preview' | 'category' | 'handlingStatus'>;
    account?: {
        id: number;
        email: string;
    };
    reviewer?: {
        id: number;
        displayName: string;
    };
}

export interface EmailThreadResponse {
    emailId: number;
    count: number;
    results: Email[];
}

export interface SenderNoteResponse {
    emailId: number;
    accountId: number;
    customerEmail: string | null;
    disabledReason: null | 'unresolved_customer_email';
    senderNote: null | {
        id: number;
        accountId: number;
        customerEmail: string;
        note: string;
        source: 'manual' | 'backfill_latest_email_note' | string;
        sourceEmailId: number | null;
        createdAt: string;
        updatedAt: string;
        updatedBy?: { id: number; displayName: string } | null;
    };
    historicalNotes: Array<{
        emailId: number;
        subject: string;
        receivedAt: string;
        direction: 'incoming' | 'outgoing';
        note: string;
        isCurrentEmail: boolean;
    }>;
    hasMoreHistoricalNotes: boolean;
}

export interface SenderNoteMutationResponse {
    success: boolean;
    senderNote: SenderNoteResponse['senderNote'];
    data: SenderNoteResponse;
}

export interface ThreadSummaryResponse {
    emailId: number;
    count: number;
    threadHash: string;
    cacheKey: string;
    cached: boolean;
    version: string;
    overviewZh: string;
    keyFacts: string[];
    previousActions: string[];
    pendingItems: string[];
    emailSummaries: Record<number, string>;
}

export interface MailAccount {
    id: number;
    email: string;
    imapHost: string;
    smtpHost: string;
    externalCode: string;
    externalCodeLocked?: boolean;
    externalCodeLegacy?: boolean;
    folders?: string[]; // Available folders from IMAP server
}

export type QualityReviewSource = 'external_email_check' | 'manual_batch' | 'random_sample' | 'category_filter';
export type QualityReviewStatus = 'pending' | 'reviewing' | 'completed' | 'ignored';
export type QualityReviewResult = 'passed' | 'failed';
export type QualityReviewScope = 'mine_active' | 'mine_all' | 'unassigned' | 'active' | 'all';
export type QualityReviewHandlerGroup = 'agent' | 'support' | 'all';

export interface QualityReviewCase {
    id: number;
    source: QualityReviewSource;
    batchId: number | null;
    externalApiLogId: number | null;
    accountId: number;
    account?: { id: number; email: string; externalCode?: string | null } | null;
    targetType: 'email';
    targetEmailId: number;
    targetTicketId: number | null;
    queryEmail?: string | null;
    contextEmailCount: number;
    latestMatchedEmailAt?: string | null;
    firstMatchedEmailAt?: string | null;
    status: QualityReviewStatus;
    priority: string;
    category?: string | null;
    reviewedHandler?: { id: number; username: string; displayName: string; role?: string; department?: string | null } | null;
    reviewedHandlerDepartmentSnapshot?: string | null;
    assignedReviewer?: { id: number; username: string; displayName: string; role?: string; department?: string | null } | null;
    assignedReviewerAt?: string | null;
    reviewResult?: QualityReviewResult | null;
    legacyReviewResult?: string | null;
    reviewNotes?: string | null;
    reviewer?: { id: number; username: string; displayName: string; role?: string; department?: string | null } | null;
    reviewedAt?: string | null;
    lastMatchedAt?: string | null;
    autoClaimedOnComplete?: boolean;
    sourceMetadata?: Record<string, unknown>;
    createdAt: string;
    updatedAt: string;
}

export interface QualityReviewReviewer {
    id: number;
    username: string;
    displayName: string;
    role?: string;
    department?: string | null;
}

export interface QualityReviewEmailSummary {
    id: number;
    messageId?: string | null;
    rfcInReplyTo?: string | null;
    rfcReferences?: string | null;
    accountId: number;
    folder?: string | null;
    subject: string;
    from: string;
    fromName?: string | null;
    to?: string | null;
    cc?: string | null;
    direction?: 'incoming' | 'outgoing';
    replyTo?: number | null;
    receivedAt: string;
    category?: string | null;
    emailCategory?: string | null;
    ticketCategory?: string | null;
    body?: string | null;
    htmlBody?: string | null;
    handlingStatus?: Email['handlingStatus'];
    status: string;
    isReplied?: boolean;
    isForwarded?: boolean;
    assignedTo?: number | null;
    assignee?: { id: number; username: string; displayName: string } | null;
    preview?: string | null;
    ticket?: {
        id: number;
        emailId: number;
        category?: string | null;
        priority?: string;
        status?: string;
        assignedTo?: number | null;
        assignee?: { id: number; username: string; displayName: string } | null;
        responseTime?: number | null;
        resolutionTime?: number | null;
    } | null;
    processingEvents?: Array<{
        id: number;
        type: string;
        eventAt: string;
        metadata?: Record<string, unknown> | null;
        actor?: { id: number; username: string; displayName: string } | null;
    }>;
}

export interface QualityReviewCaseDetail {
    case: QualityReviewCase;
    primaryEmail: QualityReviewEmailSummary | null;
    contextEmails: QualityReviewEmailSummary[];
    threadEmails: QualityReviewEmailSummary[];
    directReplies: QualityReviewEmailSummary[];
}

export interface QualityReviewListResponse {
    cases: QualityReviewCase[];
    count: number;
    page: number;
    limit: number;
}

export interface QualityReviewOverviewResponse {
    range: { from: string; to: string };
    accountId: number;
    pending: number;
    unassigned: number;
    mineActive: number;
    mineCompletedToday: number;
    completed: number;
    failed: number;
    failedRate: number;
}

export interface QualityReviewClaimResponse {
    claimedCount: number;
    skippedAlreadyClaimed: number;
    skippedInactive: number;
    cases: QualityReviewCase[];
}

export interface QualityReviewStatsResponse {
    range: { from: string | null; to: string | null };
    reviewerWorkload: Array<{
        reviewerId: number;
        reviewerName: string;
        claimedCount: number;
        completedCount: number;
        activeCount: number;
        passedCount: number;
        failedCount: number;
        autoClaimCompletedCount: number;
    }>;
    handlerQuality: Array<{
        handlerId: number | null;
        handlerName: string;
        reviewedCount: number;
        passedCount: number;
        failedCount: number;
        passedRate: number;
        failedRate: number;
        topCategories: Array<{ category: string; count: number }>;
    }>;
}

export interface QualityReviewCandidatesResponse {
    candidates: QualityReviewEmailSummary[];
    count: number;
    page: number;
    limit: number;
}

export interface QualityReviewBatchResponse {
    batch: {
        id: number;
        source: QualityReviewSource;
        candidateCount: number;
        createdCount: number;
        updatedCount: number;
        skippedDuplicateCount: number;
        cooldownSkippedCount: number;
    };
    results: Array<{ outcome: string; targetEmailId: number }>;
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
    offset?: number;
    assignedTo?: string;  // Agent ID or 'unassigned'
    isReplied?: boolean;  // Filter by replied status
    handlingStatus?: string; // Filter by handling status
}

export interface SearchResult {
    results: Email[];
    count: number;
    limit: number;
    offset: number;
    query: SearchParams;
}

export type ReplyAuditSource = 'system' | 'external_client' | 'unknown';
export type ReplyAuditMessageType = 'reply' | 'forward' | 'auto_reply_v3' | 'direct_send' | 'unknown';

export interface ReplyAuditFilters {
    dateFrom?: string;
    dateTo?: string;
    accountCode?: string;
    senderUserId?: number | string;
    source?: ReplyAuditSource | '';
    messageType?: ReplyAuditMessageType | '';
    subjectKeyword?: string;
    recipientKeyword?: string;
    page?: number;
    pageSize?: number;
}

export interface ReplyAuditSenderUser {
    id: number;
    displayName: string;
    username: string;
}

export interface ReplyAuditMessage {
    id: number;
    sentAt: string | null;
    effectiveSentAt: string;
    senderUser: ReplyAuditSenderUser | null;
    source: ReplyAuditSource;
    messageType: ReplyAuditMessageType;
    accountCode: string;
    subject: string;
    to: string;
    replyToEmailId: number | null;
    replyToSubject: string | null;
    detailTargetEmailId: number;
    detailTargetAccountId: number;
}

export interface ReplyAuditMessagesResponse {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
    items: ReplyAuditMessage[];
}

export interface ReplyAuditSummary {
    total: number;
    systemCount: number;
    externalClientCount: number;
    unknownCount: number;
    userRanking: Array<{ senderUserId: string; senderName: string; count: number }>;
    accountRanking: Array<{ accountCode: string; count: number }>;
    messageTypeDistribution: Array<{ messageType: ReplyAuditMessageType; count: number }>;
    sourceDistribution: Array<{ source: ReplyAuditSource; count: number }>;
    dateTrend: Array<{ date: string; count: number }>;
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
    handlingStatus?: Email['handlingStatus'];
}

export interface EmailCategory {
    id: number;
    name: string;
    displayName: string;
    color?: string | null;
    icon?: string | null;
    sortOrder?: number | null;
    isActive?: boolean;
}

export interface ReplyFaqActor {
    id: number;
    displayName: string;
}

export interface ReplyFaqAccountSummary {
    id: number;
    email: string;
    externalCode: string | null;
}

export interface ReplyFaqItem {
    id: number;
    accountId: number;
    category: string | null;
    title: string;
    body: string;
    bodyZh: string | null;
    keywords: string[];
    sortOrder: number;
    enabled: boolean;
    metadata: Record<string, unknown>;
    createdAt: string;
    updatedAt: string;
    account: ReplyFaqAccountSummary | null;
    creator: ReplyFaqActor | null;
    updater: ReplyFaqActor | null;
}

export interface ReplyFaqRevision {
    id: number;
    faqId: number;
    revision: number;
    changeType: 'create' | 'update' | 'enable' | 'disable' | 'reorder' | 'rollback' | string;
    changeSummary: string | null;
    snapshot: {
        accountId: number;
        category: string | null;
        title: string;
        body: string;
        bodyZh: string | null;
        keywords: string[];
        sortOrder: number;
        enabled: boolean;
        metadata: Record<string, unknown>;
    };
    createdAt: string;
    actor: ReplyFaqActor | null;
}

export interface ReplyFaqAvailableResponse {
    emailId: number;
    account: ReplyFaqAccountSummary;
    items: ReplyFaqItem[];
    categories: string[];
}

export interface ReplyFaqManageResponse {
    account: ReplyFaqAccountSummary;
    items: ReplyFaqItem[];
}

export interface ReplyFaqRevisionListResponse {
    items: ReplyFaqRevision[];
}

export interface ReplyFaqMutationResponse {
    item: ReplyFaqItem;
}

export interface ReplyFaqManageQuery {
    accountId: number;
    q?: string;
    category?: string;
    enabled?: boolean;
}

export interface ReplyFaqUpsertPayload {
    accountId?: number;
    category?: string | null;
    title: string;
    body: string;
    bodyZh?: string | null;
    keywords?: string[] | string;
    sortOrder?: number;
    enabled?: boolean;
    changeSummary?: string;
}

interface SmartPolishStreamEvent {
    error?: unknown;
    chunk?: unknown;
    done?: boolean;
    polished?: string;
    polishedChinese?: string;
    detectedLanguage?: string;
    targetLanguage?: string;
    original?: string;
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
        if (params.offset !== undefined) searchParams.append('offset', params.offset.toString());
        if (params.assignedTo) searchParams.append('assignedTo', params.assignedTo);
        if (params.isReplied !== undefined) searchParams.append('isReplied', String(params.isReplied));
        if (params.handlingStatus) searchParams.append('handlingStatus', params.handlingStatus);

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

    async getEmailThread(id: number): Promise<EmailThreadResponse> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/emails/${id}/thread`, {
            headers: { 'Authorization': `Bearer ${token}` }
        });
        if (!response.ok) throw new Error('Failed to fetch email thread');
        return response.json();
    }

    async getSenderNote(id: number): Promise<SenderNoteResponse> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/emails/${id}/sender-note`, {
            headers: { 'Authorization': `Bearer ${token}` }
        });
        if (!response.ok) throw new Error('Failed to fetch sender note');
        return response.json();
    }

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
    }

    async getSameSenderEmails(id: number): Promise<{ count: number; emails: Array<{ id: number; subject: string; receivedAt: string; handlingStatus: string | null; isReplied: boolean }> }> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/emails/${id}/same-sender`, {
            headers: { 'Authorization': `Bearer ${token}` }
        });
        if (!response.ok) throw new Error('Failed to fetch same-sender emails');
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
        excludeIgnored?: boolean;
        page?: number;
        limit?: number;
    }): Promise<QualityReviewListResponse> {
        const response = await fetch(`${API_BASE_URL}/quality-review/cases${buildQuery(params)}`, {
            headers: this.getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '获取质检列表失败');
        }
        return response.json();
    }

    async getQualityReviewOverview(params: {
        accountId: number;
        from?: string;
        to?: string;
    }): Promise<QualityReviewOverviewResponse> {
        const response = await fetch(`${API_BASE_URL}/quality-review/overview${buildQuery(params)}`, {
            headers: this.getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '获取质检概览失败');
        }
        return response.json();
    }

    async getQualityReviewReviewers(): Promise<{ reviewers: QualityReviewReviewer[] }> {
        const response = await fetch(`${API_BASE_URL}/quality-review/reviewers`, {
            headers: this.getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '获取质检人列表失败');
        }
        return response.json();
    }

    async getQualityReviewCase(id: number, accountId: number): Promise<QualityReviewCaseDetail> {
        const response = await fetch(`${API_BASE_URL}/quality-review/cases/${id}${buildQuery({ accountId })}`, {
            headers: this.getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '获取质检详情失败');
        }
        return response.json();
    }

    async updateQualityReviewCase(
        id: number,
        payload: { accountId: number; status?: QualityReviewStatus; reviewResult?: QualityReviewResult | null; reviewNotes?: string | null }
    ): Promise<QualityReviewCaseDetail> {
        const response = await fetch(`${API_BASE_URL}/quality-review/cases/${id}`, {
            method: 'PATCH',
            headers: this.getAuthHeaders(),
            body: JSON.stringify(payload)
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '保存质检结果失败');
        }
        return response.json();
    }

    async bulkClaimQualityReviewCases(payload: { accountId: number; caseIds: number[] }): Promise<QualityReviewClaimResponse> {
        const response = await fetch(`${API_BASE_URL}/quality-review/cases/bulk-claim`, {
            method: 'POST',
            headers: this.getAuthHeaders(),
            body: JSON.stringify(payload)
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '批量接单失败');
        }
        return response.json();
    }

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
            headers: this.getAuthHeaders(),
            body: JSON.stringify(payload)
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '领取任务失败');
        }
        return response.json();
    }

    async claimQualityReviewCase(id: number, payload: { accountId: number }): Promise<QualityReviewCaseDetail> {
        const response = await fetch(`${API_BASE_URL}/quality-review/cases/${id}/claim`, {
            method: 'POST',
            headers: this.getAuthHeaders(),
            body: JSON.stringify(payload)
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '接单失败');
        }
        return response.json();
    }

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
            headers: this.getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '获取候选邮件失败');
        }
        return response.json();
    }

    async getQualityReviewStats(params: {
        accountId?: number;
        businessScope?: 'single' | 'all';
        from?: string;
        to?: string;
        handlerGroup?: QualityReviewHandlerGroup;
        reviewerId?: number;
    }): Promise<QualityReviewStatsResponse> {
        const response = await fetch(`${API_BASE_URL}/quality-review/stats${buildQuery(params)}`, {
            headers: this.getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '获取质检统计失败');
        }
        return response.json();
    }

    async exportQualityReviewStats(params: {
        accountId?: number;
        businessScope?: 'single' | 'all';
        from?: string;
        to?: string;
        handlerGroup?: QualityReviewHandlerGroup;
        reviewerId?: number;
    }): Promise<Blob> {
        const response = await fetch(`${API_BASE_URL}/quality-review/stats/export${buildQuery(params)}`, {
            headers: this.getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '导出质检统计失败');
        }
        return response.blob();
    }

    async createQualityReviewManualBatch(payload: { accountId: number; emailIds: number[]; ticketIds?: number[]; reason?: string }): Promise<QualityReviewBatchResponse> {
        const response = await fetch(`${API_BASE_URL}/quality-review/batches/manual`, {
            method: 'POST',
            headers: this.getAuthHeaders(),
            body: JSON.stringify(payload)
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '手工入队失败');
        }
        return response.json();
    }

    async createQualityReviewRandomBatch(payload: { accountId: number; filters: Record<string, string | number | boolean | undefined>; sampleSize: number }): Promise<QualityReviewBatchResponse> {
        const response = await fetch(`${API_BASE_URL}/quality-review/batches/random`, {
            method: 'POST',
            headers: this.getAuthHeaders(),
            body: JSON.stringify(payload)
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '随机抽样入队失败');
        }
        return response.json();
    }

    async createQualityReviewCategoryBatch(payload: { accountId: number; filters: Record<string, string | number | boolean | undefined> }): Promise<QualityReviewBatchResponse> {
        const response = await fetch(`${API_BASE_URL}/quality-review/batches/category`, {
            method: 'POST',
            headers: this.getAuthHeaders(),
            body: JSON.stringify(payload)
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '按问题类型入队失败');
        }
        return response.json();
    }

    async getReplyFaqAvailable(params: { emailId: number; q?: string; category?: string }): Promise<ReplyFaqAvailableResponse> {
        const response = await fetch(`${API_BASE_URL}/reply-faqs/available${buildQuery(params)}`, {
            headers: this.getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '获取 FAQ 列表失败');
        }
        return response.json();
    }

    async getReplyFaqManage(params: ReplyFaqManageQuery): Promise<ReplyFaqManageResponse> {
        const response = await fetch(`${API_BASE_URL}/reply-faqs/manage${buildQuery(params)}`, {
            headers: this.getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '获取 FAQ 管理列表失败');
        }
        return response.json();
    }

    async createReplyFaq(payload: ReplyFaqUpsertPayload & { accountId: number }): Promise<ReplyFaqMutationResponse> {
        const response = await fetch(`${API_BASE_URL}/reply-faqs/manage`, {
            method: 'POST',
            headers: this.getAuthHeaders(),
            body: JSON.stringify(payload),
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '创建 FAQ 失败');
        }
        return response.json();
    }

    async updateReplyFaq(id: number, payload: Partial<ReplyFaqUpsertPayload>): Promise<ReplyFaqMutationResponse> {
        const response = await fetch(`${API_BASE_URL}/reply-faqs/manage/${id}`, {
            method: 'PATCH',
            headers: this.getAuthHeaders(),
            body: JSON.stringify(payload),
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '更新 FAQ 失败');
        }
        return response.json();
    }

    async deleteReplyFaq(id: number, changeSummary?: string): Promise<ReplyFaqMutationResponse> {
        const response = await fetch(`${API_BASE_URL}/reply-faqs/manage/${id}`, {
            method: 'DELETE',
            headers: this.getAuthHeaders(),
            body: JSON.stringify({ changeSummary }),
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '删除 FAQ 失败');
        }
        return response.json();
    }

    async getReplyFaqRevisions(id: number): Promise<ReplyFaqRevisionListResponse> {
        const response = await fetch(`${API_BASE_URL}/reply-faqs/manage/${id}/revisions`, {
            headers: this.getAuthHeaders(),
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '获取 FAQ 历史失败');
        }
        return response.json();
    }

    async rollbackReplyFaq(id: number, revision: number, changeSummary?: string): Promise<ReplyFaqMutationResponse> {
        const response = await fetch(`${API_BASE_URL}/reply-faqs/manage/${id}/revisions/${revision}/rollback`, {
            method: 'POST',
            headers: this.getAuthHeaders(),
            body: JSON.stringify({ changeSummary }),
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '回滚 FAQ 失败');
        }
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

    async generateDraftReply(emailId: number, force: boolean = false): Promise<{ success: boolean; draft: DraftReply }> {
        void emailId;
        void force;
        throw new Error(LEGACY_DRAFT_REPLY_DISABLED_MESSAGE);
    }

    async getPendingDraftReplies(): Promise<DraftReply[]> {
        throw new Error(LEGACY_DRAFT_REPLY_DISABLED_MESSAGE);
    }

    async getDraftReplyCount(): Promise<number> {
        throw new Error(LEGACY_DRAFT_REPLY_DISABLED_MESSAGE);
    }

    async approveDraftReply(draftId: number): Promise<{ success: boolean; messageId: string; draft: DraftReply }> {
        void draftId;
        throw new Error(LEGACY_DRAFT_REPLY_DISABLED_MESSAGE);
    }

    async editApproveDraftReply(draftId: number, payload: { subject: string; body: string }): Promise<{ success: boolean; messageId: string; draft: DraftReply }> {
        void draftId;
        void payload;
        throw new Error(LEGACY_DRAFT_REPLY_DISABLED_MESSAGE);
    }

    async rejectDraftReply(draftId: number, reason?: string): Promise<{ success: boolean; draft: DraftReply }> {
        void draftId;
        void reason;
        throw new Error(LEGACY_DRAFT_REPLY_DISABLED_MESSAGE);
    }

    async regenerateDraftReply(draftId: number): Promise<{ success: boolean; draft: DraftReply }> {
        void draftId;
        throw new Error(LEGACY_DRAFT_REPLY_DISABLED_MESSAGE);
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

    async getThreadSummary(emailId: number, options: { force?: boolean } = {}): Promise<ThreadSummaryResponse> {
        const response = await fetch(`${API_BASE_URL}/thread-summaries`, {
            method: 'POST',
            headers: this.getAuthHeaders(),
            body: JSON.stringify({ emailId, force: options.force === true }),
        });
        if (!response.ok) {
            const err = await response.json().catch(() => ({}));
            throw new Error((err as { error?: string }).error || '获取摘要失败');
        }
        return response.json();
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

                    let parsed: SmartPolishStreamEvent;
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
                            polished: String(parsed.polished || ''),
                            polishedChinese: parsed.polishedChinese,
                            detectedLanguage: String(parsed.detectedLanguage || ''),
                            targetLanguage: String(parsed.targetLanguage || ''),
                            original: String(parsed.original || '')
                        };
                    }
                }
            }
        }

        // Process any remaining buffered line when stream ends (no trailing newline).
        if (buffer.trim().startsWith('data: ')) {
            const data = buffer.trim().slice(6).trim();
            if (data) {
                let parsed: SmartPolishStreamEvent | null;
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
                        polished: String(parsed.polished || ''),
                        polishedChinese: parsed.polishedChinese,
                        detectedLanguage: String(parsed.detectedLanguage || ''),
                        targetLanguage: String(parsed.targetLanguage || ''),
                        original: String(parsed.original || '')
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

    private async parseAutoReplyResponse<T>(response: Response, fallbackMessage: string): Promise<T> {
        const contentType = response.headers.get('content-type') || '';
        const text = await response.text();
        const trimmed = text.trim();
        const looksLikeJson = contentType.includes('application/json') || trimmed.startsWith('{') || trimmed.startsWith('[');
        let payload: unknown = null;

        if (looksLikeJson && trimmed) {
            try {
                payload = JSON.parse(trimmed);
            } catch {
                throw new Error(`${fallbackMessage}：接口返回了无效 JSON`);
            }
        }

        if (!response.ok) {
            if (payload && typeof payload === 'object' && 'error' in payload) {
                throw new Error(String((payload as { error?: unknown }).error || fallbackMessage));
            }
            if (!looksLikeJson && trimmed.startsWith('<')) {
                throw new Error(`${fallbackMessage}：接口返回了页面 HTML，请确认后端服务已加载 /api/auto-reply 路由`);
            }
            throw new Error(fallbackMessage);
        }

        if (!looksLikeJson) {
            throw new Error(`${fallbackMessage}：接口返回非 JSON，请确认后端服务或代理配置`);
        }

        return payload as T;
    }

    async getCategories(): Promise<EmailCategory[]> {
        const response = await fetch(`${API_BASE_URL}/categories`, {
            headers: this.getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '获取问题类型失败');
        }
        return response.json();
    }

    async getReplyAuditSummary(params: ReplyAuditFilters = {}): Promise<ReplyAuditSummary> {
        const response = await fetch(`${API_BASE_URL}/reply-audit/summary${buildQuery(params)}`, {
            headers: this.getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '获取回复审计总览失败');
        }
        return response.json();
    }

    async getReplyAuditMessages(params: ReplyAuditFilters = {}): Promise<ReplyAuditMessagesResponse> {
        const response = await fetch(`${API_BASE_URL}/reply-audit/messages${buildQuery(params)}`, {
            headers: this.getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error((error as { error?: string }).error || '获取回复审计明细失败');
        }
        return response.json();
    }

    async getAutoReplyV3Status(): Promise<AutoReplyV3Status> {
        const response = await fetch(`${API_BASE_URL}/auto-reply/v3/status`, {
            headers: this.getAuthHeaders()
        });
        return this.parseAutoReplyResponse<AutoReplyV3Status>(response, '获取 AutoReply v3 状态失败');
    }

    async getAutoReplyV3ApprovalTasks(params: AutoReplyV3ListParams = { status: 'pending' }): Promise<AutoReplyV3ListResponse<AutoReplyV3ApprovalTask>> {
        const query = buildQuery(params);
        const response = await fetch(`${API_BASE_URL}/auto-reply/v3/approval-tasks${query}`, {
            headers: this.getAuthHeaders()
        });
        return this.parseAutoReplyResponse<AutoReplyV3ListResponse<AutoReplyV3ApprovalTask>>(response, '获取 AutoReply v3 审批任务失败');
    }

    async approveAutoReplyV3ApprovalTask(taskId: AutoReplyV3Id): Promise<AutoReplyV3ApprovalActionResponse> {
        const response = await fetch(`${API_BASE_URL}/auto-reply/v3/approval-tasks/${taskId}/approve`, {
            method: 'POST',
            headers: this.getAuthHeaders()
        });
        return this.parseAutoReplyResponse<AutoReplyV3ApprovalActionResponse>(response, '批准 AutoReply v3 审批任务失败');
    }

    async editApproveAutoReplyV3ApprovalTask(
        taskId: AutoReplyV3Id,
        payload: { subject?: string; body: string; editSummary?: string }
    ): Promise<AutoReplyV3ApprovalActionResponse> {
        const response = await fetch(`${API_BASE_URL}/auto-reply/v3/approval-tasks/${taskId}/edit-approve`, {
            method: 'POST',
            headers: this.getAuthHeaders(),
            body: JSON.stringify(payload)
        });
        return this.parseAutoReplyResponse<AutoReplyV3ApprovalActionResponse>(response, '编辑批准 AutoReply v3 审批任务失败');
    }

    async rejectAutoReplyV3ApprovalTask(
        taskId: AutoReplyV3Id,
        payload: { reason?: string } = {}
    ): Promise<AutoReplyV3ApprovalActionResponse> {
        const response = await fetch(`${API_BASE_URL}/auto-reply/v3/approval-tasks/${taskId}/reject`, {
            method: 'POST',
            headers: this.getAuthHeaders(),
            body: JSON.stringify(payload)
        });
        return this.parseAutoReplyResponse<AutoReplyV3ApprovalActionResponse>(response, '驳回 AutoReply v3 审批任务失败');
    }

    async getAutoReplyV3Templates(params: AutoReplyV3ListParams = {}): Promise<AutoReplyV3ListResponse<AutoReplyV3Template>> {
        const query = buildQuery(params);
        const response = await fetch(`${API_BASE_URL}/auto-reply/v3/templates${query}`, {
            headers: this.getAuthHeaders()
        });
        return this.parseAutoReplyResponse<AutoReplyV3ListResponse<AutoReplyV3Template>>(response, '获取 AutoReply v3 模板库失败');
    }

    async getAutoReplyV3Rules(params: AutoReplyV3ListParams = {}): Promise<AutoReplyV3ListResponse<AutoReplyV3Rule>> {
        const query = buildQuery(params);
        const response = await fetch(`${API_BASE_URL}/auto-reply/v3/rules${query}`, {
            headers: this.getAuthHeaders()
        });
        return this.parseAutoReplyResponse<AutoReplyV3ListResponse<AutoReplyV3Rule>>(response, '获取 AutoReply v3 规则库失败');
    }

    async getAutoReplyV3KnowledgeVersions(params: AutoReplyV3ListParams = {}): Promise<AutoReplyV3ListResponse<AutoReplyV3KnowledgeVersion>> {
        const query = buildQuery(params);
        const response = await fetch(`${API_BASE_URL}/auto-reply/v3/knowledge-versions${query}`, {
            headers: this.getAuthHeaders()
        });
        return this.parseAutoReplyResponse<AutoReplyV3ListResponse<AutoReplyV3KnowledgeVersion>>(response, '获取 AutoReply v3 知识库失败');
    }

    async getAutoReplyV3Candidates(params: AutoReplyV3ListParams = {}): Promise<AutoReplyV3ListResponse<AutoReplyV3Candidate>> {
        const query = buildQuery(params);
        const response = await fetch(`${API_BASE_URL}/auto-reply/v3/candidates${query}`, {
            headers: this.getAuthHeaders()
        });
        return this.parseAutoReplyResponse<AutoReplyV3ListResponse<AutoReplyV3Candidate>>(response, '获取 AutoReply v3 学习候选失败');
    }

    async getAutoReplyV3Runs(params: AutoReplyV3ListParams = {}): Promise<AutoReplyV3ListResponse<AutoReplyV3Run>> {
        const query = buildQuery(params);
        const response = await fetch(`${API_BASE_URL}/auto-reply/v3/runs${query}`, {
            headers: this.getAuthHeaders()
        });
        return this.parseAutoReplyResponse<AutoReplyV3ListResponse<AutoReplyV3Run>>(response, '获取 AutoReply v3 审计失败');
    }

    async triggerAutoReplyV3(emailId: number): Promise<AutoReplyV3TriggerResponse> {
        const response = await fetch(`${API_BASE_URL}/auto-reply/v3/trigger`, {
            method: 'POST',
            headers: this.getAuthHeaders(),
            body: JSON.stringify({ emailId })
        });
        return this.parseAutoReplyResponse<AutoReplyV3TriggerResponse>(response, '手动触发 AutoReply v3 失败');
    }

    async createAutoReplyV3Template(payload: AutoReplyV3CreateTemplatePayload): Promise<AutoReplyV3TemplateMutationResponse> {
        const response = await fetch(`${API_BASE_URL}/auto-reply/v3/templates`, {
            method: 'POST',
            headers: this.getAuthHeaders(),
            body: JSON.stringify(payload)
        });
        return this.parseAutoReplyResponse<AutoReplyV3TemplateMutationResponse>(response, '创建 AutoReply v3 模板草稿失败');
    }

    async approveAutoReplyV3TemplateVersion(versionId: AutoReplyV3Id): Promise<AutoReplyV3TemplateVersionResponse> {
        const response = await fetch(`${API_BASE_URL}/auto-reply/v3/template-versions/${versionId}/approve`, {
            method: 'POST',
            headers: this.getAuthHeaders()
        });
        return this.parseAutoReplyResponse<AutoReplyV3TemplateVersionResponse>(response, '批准 AutoReply v3 模板版本失败');
    }

    async publishAutoReplyV3TemplateVersion(versionId: AutoReplyV3Id): Promise<AutoReplyV3TemplateVersionResponse> {
        const response = await fetch(`${API_BASE_URL}/auto-reply/v3/template-versions/${versionId}/publish`, {
            method: 'POST',
            headers: this.getAuthHeaders(),
            body: JSON.stringify({ acknowledgedBehaviorChange: true })
        });
        return this.parseAutoReplyResponse<AutoReplyV3TemplateVersionResponse>(response, '发布 AutoReply v3 模板版本失败');
    }

    async createAutoReplyV3Rule(payload: AutoReplyV3CreateRulePayload): Promise<AutoReplyV3RuleMutationResponse> {
        const response = await fetch(`${API_BASE_URL}/auto-reply/v3/rules`, {
            method: 'POST',
            headers: this.getAuthHeaders(),
            body: JSON.stringify(payload)
        });
        return this.parseAutoReplyResponse<AutoReplyV3RuleMutationResponse>(response, '创建 AutoReply v3 规则草稿失败');
    }

    async approveAutoReplyV3RuleVersion(versionId: AutoReplyV3Id): Promise<AutoReplyV3RuleVersionResponse> {
        const response = await fetch(`${API_BASE_URL}/auto-reply/v3/rule-versions/${versionId}/approve`, {
            method: 'POST',
            headers: this.getAuthHeaders()
        });
        return this.parseAutoReplyResponse<AutoReplyV3RuleVersionResponse>(response, '批准 AutoReply v3 规则版本失败');
    }

    async publishAutoReplyV3RuleVersion(versionId: AutoReplyV3Id): Promise<AutoReplyV3RuleVersionResponse> {
        const response = await fetch(`${API_BASE_URL}/auto-reply/v3/rule-versions/${versionId}/publish`, {
            method: 'POST',
            headers: this.getAuthHeaders(),
            body: JSON.stringify({ acknowledgedBehaviorChange: true })
        });
        return this.parseAutoReplyResponse<AutoReplyV3RuleVersionResponse>(response, '发布 AutoReply v3 规则版本失败');
    }

    async createAutoReplyV3KnowledgeVersion(payload: AutoReplyV3CreateKnowledgePayload): Promise<AutoReplyV3KnowledgeMutationResponse> {
        const response = await fetch(`${API_BASE_URL}/auto-reply/v3/knowledge-versions`, {
            method: 'POST',
            headers: this.getAuthHeaders(),
            body: JSON.stringify(payload)
        });
        return this.parseAutoReplyResponse<AutoReplyV3KnowledgeMutationResponse>(response, '创建 AutoReply v3 知识版本失败');
    }

    async approveAutoReplyV3KnowledgeVersion(versionId: AutoReplyV3Id): Promise<AutoReplyV3KnowledgeVersionResponse> {
        const response = await fetch(`${API_BASE_URL}/auto-reply/v3/knowledge-versions/${versionId}/approve`, {
            method: 'POST',
            headers: this.getAuthHeaders()
        });
        return this.parseAutoReplyResponse<AutoReplyV3KnowledgeVersionResponse>(response, '批准 AutoReply v3 知识版本失败');
    }

    async publishAutoReplyV3KnowledgeVersion(versionId: AutoReplyV3Id): Promise<AutoReplyV3KnowledgeVersionResponse> {
        const response = await fetch(`${API_BASE_URL}/auto-reply/v3/knowledge-versions/${versionId}/publish`, {
            method: 'POST',
            headers: this.getAuthHeaders(),
            body: JSON.stringify({ acknowledgedBehaviorChange: true })
        });
        return this.parseAutoReplyResponse<AutoReplyV3KnowledgeVersionResponse>(response, '发布 AutoReply v3 知识版本失败');
    }

    async getAutoReplyV3OperatorDashboard(): Promise<AutoReplyV3OperatorDashboard> {
        const response = await fetch(`${API_BASE_URL}/auto-reply/v3/operator/dashboard`, {
            headers: this.getAuthHeaders()
        });
        return this.parseAutoReplyResponse<AutoReplyV3OperatorDashboard>(response, '获取 AI 回复运营工作台失败');
    }

    async getAutoReplyV3OperatorMaterials(params: AutoReplyV3ListParams = {}): Promise<AutoReplyV3ListResponse<AutoReplyV3OperatorMaterial>> {
        const query = buildQuery(params);
        const response = await fetch(`${API_BASE_URL}/auto-reply/v3/operator/materials${query}`, {
            headers: this.getAuthHeaders()
        });
        return this.parseAutoReplyResponse<AutoReplyV3ListResponse<AutoReplyV3OperatorMaterial>>(response, '获取 AI 回复资料失败');
    }

    async submitAutoReplyV3OperatorChange(payload: AutoReplyV3SubmitOperatorChangePayload): Promise<Record<string, unknown>> {
        const response = await fetch(`${API_BASE_URL}/auto-reply/v3/operator/submissions`, {
            method: 'POST',
            headers: this.getAuthHeaders(),
            body: JSON.stringify(payload)
        });
        return this.parseAutoReplyResponse<Record<string, unknown>>(response, '提交 AI 回复资料变更失败');
    }

    async approveAutoReplyV3OperatorMaterial(ref: string): Promise<AutoReplyV3TemplateVersionResponse | AutoReplyV3RuleVersionResponse | AutoReplyV3KnowledgeVersionResponse> {
        const response = await fetch(`${API_BASE_URL}/auto-reply/v3/operator/materials/${encodeURIComponent(ref)}/approve`, {
            method: 'POST',
            headers: this.getAuthHeaders()
        });
        return this.parseAutoReplyResponse<AutoReplyV3TemplateVersionResponse | AutoReplyV3RuleVersionResponse | AutoReplyV3KnowledgeVersionResponse>(response, '确认 AI 回复资料失败');
    }

    async publishAutoReplyV3OperatorMaterial(ref: string): Promise<AutoReplyV3TemplateVersionResponse | AutoReplyV3RuleVersionResponse | AutoReplyV3KnowledgeVersionResponse> {
        const response = await fetch(`${API_BASE_URL}/auto-reply/v3/operator/materials/${encodeURIComponent(ref)}/publish`, {
            method: 'POST',
            headers: this.getAuthHeaders(),
            body: JSON.stringify({ acknowledgedBehaviorChange: true })
        });
        return this.parseAutoReplyResponse<AutoReplyV3TemplateVersionResponse | AutoReplyV3RuleVersionResponse | AutoReplyV3KnowledgeVersionResponse>(response, '发布 AI 回复资料失败');
    }

    async reviewAutoReplyV3Candidate(
        candidateId: AutoReplyV3Id,
        payload: { status: 'reviewed' | 'rejected'; notes?: string } = { status: 'reviewed' }
    ): Promise<AutoReplyV3CandidateResponse> {
        const response = await fetch(`${API_BASE_URL}/auto-reply/v3/candidates/${candidateId}/review`, {
            method: 'POST',
            headers: this.getAuthHeaders(),
            body: JSON.stringify(payload)
        });
        return this.parseAutoReplyResponse<AutoReplyV3CandidateResponse>(response, '审核 AutoReply v3 学习候选失败');
    }

    async buildAutoReplyV3CandidatePublishInput(
        candidateId: AutoReplyV3Id,
        payload: Record<string, unknown> = {}
    ): Promise<{ input: Record<string, unknown> }> {
        const response = await fetch(`${API_BASE_URL}/auto-reply/v3/candidates/${candidateId}/publish-input`, {
            method: 'POST',
            headers: this.getAuthHeaders(),
            body: JSON.stringify(payload)
        });
        return this.parseAutoReplyResponse<{ input: Record<string, unknown> }>(response, '生成 AutoReply v3 学习候选发布输入失败');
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

    // 合并用户账号（将外部身份账号合并到已有账号）
    async mergeUsers(sourceUserId: number, targetUserId: number): Promise<MergeUsersResult> {
        const response = await fetch(`${API_BASE_URL}/users/merge`, {
            method: 'POST',
            headers: this.getAuthHeaders(),
            body: JSON.stringify({ sourceUserId, targetUserId })
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '合并用户失败');
        }
        return response.json();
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
        orders?: NonNullable<Email['disputeInfo']>['orders'];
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
    employeeId?: string;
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

export interface MergeUsersResult {
    success: boolean;
    message: string;
    targetUser: UserInfo;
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
        externalCode: string;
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
        externalCode: string;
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

export interface AutoReplyRun {
    id: number;
    emailId: number;
    accountId: number;
    status: string;
    decision: string;
    riskLevel: string;
    confidence?: number | null;
    intent?: string | null;
    language?: string | null;
    error?: string | null;
    generatedSubject?: string | null;
    generatedBody?: string | null;
    evidence?: Array<{ claim: string; quote: string; status?: string }> | null;
    verificationResult?: {
        evidenceCheck?: { passed: boolean; details: Array<{ claim: string; status: string; quote?: string }> };
        factsCheck?: { passed: boolean; issues: Array<{ type: string; value: string }> };
        guardCheck?: { passed: boolean; issues: Array<{ type: string; phrase?: string }> };
    } | null;
    attachmentsUsed?: { imageCount: number; audioCount: number } | null;
    riskReasons?: string[] | null;
    createdAt: string;
    email?: { id: number; subject: string; from: string };
}

export type AutoReplyV3Id = number | string;

export interface AutoReplyV3ListParams {
    status?: string;
    statuses?: string;
    limit?: number;
    offset?: number;
    accountId?: number;
}

export interface AutoReplyV3ListResponse<T> {
    items: T[];
    count?: number;
    total?: number;
    limit?: number;
    offset?: number;
}

export interface AutoReplyV3Status {
    status?: string;
    mode?: string;
    enabled?: boolean;
    draftOnly?: boolean;
    killSwitch?: boolean;
    autoSendEnabled?: boolean;
    currentKnowledgeVersion?: string | null;
    latestKnowledgeVersion?: string | null;
    updatedAt?: string | null;
    metrics?: {
        pendingApprovals?: number;
        templates?: number;
        rules?: number;
        knowledgeVersions?: number;
        candidates?: number;
        runsToday?: number;
        sentToday?: number;
        rejectedToday?: number;
        failedToday?: number;
    };
    permissions?: {
        canView?: boolean;
        canManage?: boolean;
        canReview?: boolean;
        canPublish?: boolean;
        canUseKillSwitch?: boolean;
    };
}

export interface AutoReplyV3ApprovalTask {
    id: AutoReplyV3Id;
    emailId?: number | null;
    draftReplyId?: number | null;
    accountId?: number | null;
    taskType: string;
    status: string;
    priority: number;
    assignedTo?: number | null;
    resolvedBy?: number | null;
    resolvedAt?: string | null;
    decisionPayload?: Record<string, unknown>;
    ruleVersionId?: AutoReplyV3Id | null;
    templateVersionId?: AutoReplyV3Id | null;
    knowledgeVersionId?: AutoReplyV3Id | null;
    metadata?: Record<string, unknown>;
    classification?: {
        scenario?: string | null;
        riskLevel?: string | null;
        categorySuggestion?: string | null;
        handlingStatusSuggestion?: string | null;
    } | null;
    reasonLabels?: string[];
    hasLastError?: boolean;
    requiresEditBeforeSend?: boolean;
    createdAt: string;
    updatedAt?: string;
    email?: Pick<Email, 'id' | 'subject' | 'from' | 'fromName' | 'receivedAt' | 'preview'>;
    account?: Pick<MailAccount, 'id' | 'email'>;
    assignee?: Pick<Agent, 'id' | 'displayName'>;
    resolver?: Pick<Agent, 'id' | 'displayName'>;
    draftReply?: Pick<DraftReply, 'id' | 'subject' | 'body' | 'status' | 'error' | 'createdAt' | 'updatedAt'> & {
        reviewReference?: string | null;
    };
    templateVersion?: AutoReplyV3TemplateVersion;
    knowledgeVersion?: AutoReplyV3KnowledgeVersion;
}

export interface AutoReplyV3ApprovalActionResponse {
    success?: boolean;
    messageId?: string;
    task?: AutoReplyV3ApprovalTask;
    draft?: DraftReply;
    feedback?: Record<string, unknown>;
}

export interface AutoReplyV3TriggerResponse {
    skipped?: boolean;
    reason?: string | null;
    run?: AutoReplyV3Run;
    draft?: DraftReply | null;
    approvalTask?: AutoReplyV3ApprovalTask | null;
}

export interface AutoReplyV3CreateTemplatePayload {
    key: string;
    name: string;
    product?: string | null;
    scenario?: string | null;
    riskLevel?: string;
    language?: string;
    subject?: string | null;
    body: string;
    bodyZh?: string | null;
    metadata?: Record<string, unknown>;
    versionMetadata?: Record<string, unknown>;
}

export interface AutoReplyV3TemplateMutationResponse {
    template: AutoReplyV3Template;
    version: AutoReplyV3TemplateVersion;
}

export interface AutoReplyV3TemplateVersionResponse {
    version: AutoReplyV3TemplateVersion;
}

export interface AutoReplyV3CreateRulePayload {
    key: string;
    name: string;
    product?: string | null;
    scenario?: string | null;
    riskLevel?: string;
    categoryCondition?: Record<string, unknown> | null;
    handlingStatusCondition?: Record<string, unknown> | null;
    conditions?: Record<string, unknown>;
    actions?: Record<string, unknown>;
    priority?: number;
    metadata?: Record<string, unknown>;
    versionMetadata?: Record<string, unknown>;
}

export interface AutoReplyV3RuleMutationResponse {
    rule: AutoReplyV3Rule;
    version: AutoReplyV3RuleVersion;
}

export interface AutoReplyV3RuleVersionResponse {
    version: AutoReplyV3RuleVersion;
}

export interface AutoReplyV3CreateKnowledgePayload {
    version?: string;
    product?: string | null;
    sourceType?: string;
    title: string;
    content: string;
    contentZh?: string | null;
    categoryCondition?: Record<string, unknown> | null;
    scenario?: string | null;
    riskLevel?: string;
    effectiveFrom?: string | null;
    expiresAt?: string | null;
    sourceRefs?: unknown[];
    metadata?: Record<string, unknown>;
}

export interface AutoReplyV3OperatorDashboard {
    primaryAction: string;
    metrics: {
        pendingApprovals: number;
        draftMaterials: number;
        learningCandidates: number;
    };
    guidance: {
        reviewReplies: string;
        reviewMaterials: string;
        publish: string;
    };
    permissions: {
        canView?: boolean;
        canManage?: boolean;
        canReview?: boolean;
        canPublish?: boolean;
    };
}

export interface AutoReplyV3OperatorMaterial {
    id: AutoReplyV3Id;
    ref: string;
    viewRef?: string;
    materialTypeLabel?: string;
    title: string;
    businessLine?: string | null;
    scenarioLabel: string;
    riskLabel: string;
    status: string;
    statusLabel: string;
    reviewStage: string;
    bodyPreview?: string;
    bodyDetail?: string;
    usageNotes?: string;
    structuredSummary?: string;
    categoryLabels?: string[];
    canApprove?: boolean;
    canPublish?: boolean;
    publishWarning?: string;
    updatedAt?: string | null;
}

export interface AutoReplyV3SubmitOperatorChangePayload {
    title?: string;
    content: string;
    sourceNote?: string;
    product?: string;
}

export interface AutoReplyV3KnowledgeMutationResponse {
    version: AutoReplyV3KnowledgeVersion;
}

export interface AutoReplyV3KnowledgeVersionResponse {
    version: AutoReplyV3KnowledgeVersion;
}

export interface AutoReplyV3CandidateResponse {
    candidate: AutoReplyV3Candidate;
}

export interface AutoReplyV3Template {
    id: AutoReplyV3Id;
    accountId?: number | null;
    key: string;
    name: string;
    product?: string | null;
    scenario?: string | null;
    riskLevel: string;
    status: string;
    currentVersionId?: AutoReplyV3Id | null;
    metadata?: Record<string, unknown>;
    operatorSummary?: {
        categoryNames?: string[];
        round?: string | null;
        usageNotes?: string | null;
    };
    createdAt?: string;
    updatedAt?: string;
    currentVersion?: AutoReplyV3TemplateVersion | null;
    versions?: AutoReplyV3TemplateVersion[];
}

export interface AutoReplyV3TemplateVersion {
    id: AutoReplyV3Id;
    templateId: AutoReplyV3Id;
    version: number;
    language: string;
    subject?: string | null;
    body: string;
    bodyZh?: string | null;
    variables?: unknown[];
    status: string;
    approvedAt?: string | null;
    publishedAt?: string | null;
    metadata?: Record<string, unknown>;
}

export interface AutoReplyV3Rule {
    id: AutoReplyV3Id;
    accountId?: number | null;
    key: string;
    name: string;
    product?: string | null;
    scenario?: string | null;
    riskLevel: string;
    status: string;
    currentVersionId?: AutoReplyV3Id | null;
    metadata?: Record<string, unknown>;
    createdAt?: string;
    updatedAt?: string;
    currentVersion?: AutoReplyV3RuleVersion | null;
    versions?: AutoReplyV3RuleVersion[];
}

export interface AutoReplyV3RuleVersion {
    id: AutoReplyV3Id;
    ruleId: AutoReplyV3Id;
    version: number;
    categoryCondition?: Record<string, unknown> | null;
    handlingStatusCondition?: Record<string, unknown> | null;
    conditions: Record<string, unknown>;
    actions: Record<string, unknown>;
    priority: number;
    status: string;
    approvedAt?: string | null;
    publishedAt?: string | null;
    metadata?: Record<string, unknown>;
}

export interface AutoReplyV3KnowledgeVersion {
    id: AutoReplyV3Id;
    version: string;
    product?: string | null;
    sourceType: string;
    title: string;
    content?: string;
    contentZh?: string | null;
    categoryCondition?: Record<string, unknown> | null;
    scenario?: string | null;
    riskLevel: string;
    status: string;
    effectiveFrom?: string | null;
    expiresAt?: string | null;
    approvedAt?: string | null;
    publishedAt?: string | null;
    sourceRefs?: unknown[];
    metadata?: Record<string, unknown>;
    createdAt?: string;
    updatedAt?: string;
}

export interface AutoReplyV3Candidate {
    id: AutoReplyV3Id;
    sourceType: string;
    sourceEmailIds?: number[];
    candidateType: string;
    product?: string | null;
    categorySuggestion?: string | null;
    handlingStatusSuggestion?: string | null;
    scenario?: string | null;
    riskLevel: string;
    content: string;
    contentZh?: string | null;
    status: string;
    reviewedAt?: string | null;
    publishedAt?: string | null;
    publishedRef?: Record<string, unknown> | null;
    metadata?: Record<string, unknown>;
    createdAt?: string;
    updatedAt?: string;
}

export interface AutoReplyV3Run extends AutoReplyRun {
    knowledgeVersion?: string | null;
    knowledgeRefs?: unknown[];
    replyPlan?: Record<string, unknown> | null;
    zhReview?: string | null;
    metadata?: Record<string, unknown>;
    reasonLabels?: string[];
    hasError?: boolean;
}

export const api = new ApiClient();
