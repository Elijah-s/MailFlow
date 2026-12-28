export type ReplyAuditSource = 'system' | 'external_client' | 'unknown';
export type ReplyAuditMessageType = 'reply' | 'forward' | 'direct_send' | 'unknown';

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

interface ReplyAuditSenderUser {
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
