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
    } | null;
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

export interface EmailListItem {
    id: number;
    accountId: number;
    folder: string;
    from: string;
    fromName?: string | null;
    to?: string | null;
    direction?: 'incoming' | 'outgoing';
    subject: string;
    receivedAt: string;
    isRead: boolean;
    hasAttachment: boolean;
    status?: string;
    category?: Email['category'];
    assignedTo?: number | null;
    handlingStatus?: Email['handlingStatus'];
    isReplied?: boolean;
    isForwarded?: boolean;
    hasNotes?: boolean;
    hasDispute?: boolean;
    notes?: string | null;
    disputeInfo?: Email['disputeInfo'];
    MailAccount?: Email['MailAccount'];
    assignee?: Email['assignee'];
}

type ThreadListItem = Pick<Email, 'id'|'accountId'|'direction'|'receivedAt'|'from'|'fromName'|'to'|'subject'|'preview'|'hasAttachment'|'MailAccount'> & {
    summaryOnly: true;
    quoteHint?: string | null;
};
export type ThreadItem = ThreadListItem | Email;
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
    imapPort: number;
    smtpHost: string;
    smtpPort: number;
    username: string;
    isActive: boolean;
    externalCode: string;
    externalCodeLocked?: boolean;
    externalCodeLegacy?: boolean;
    aiReplySignatureName: string | null;
    defaultAiReplySignatureName: string;
    effectiveAiReplySignatureName: string;
    folders?: string[]; // Available folders from IMAP server
}

export interface AgentWorkloadExportDownload {
    blob: Blob;
    filename: string;
}


export interface Agent {
    id: number;
    displayName: string;
    username: string;
    group: {
        id: string;
        name: string;
        kind?: 'customer_service' | 'support';
    };
    position: 'member' | 'leader' | null;
    todayAssignedCount: number;
}

export interface HandlerOption {
    id: number;
    username: string;
    displayName: string;
    role: string;
}

export interface SearchParams {
    mode?: 'keyword' | 'address';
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
    cursor?: string;
    assignedTo?: string;  // Agent ID or 'unassigned'
    isReplied?: boolean;  // Filter by replied status
    handlingStatus?: string; // Filter by handling status
}

export interface SearchResult extends EmailsPage {
    query: SearchParams;
}


export type EmailPatch = Pick<Email, 'id'> & Partial<Pick<Email,
    'isReplied' | 'status' | 'handlingStatus' | 'category' | 'folder' | 'isRead' | 'assignedTo' | 'assignee'>>;

export interface EmailsPage {
    nextCursor?: string | null;
    unreadCount?: number;
    results: EmailListItem[];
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
