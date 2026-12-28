import type { Email } from './mail';

export type QualityReviewSource = 'external_email_check' | 'manual_batch' | 'random_sample' | 'category_filter';
export type QualityReviewStatus = 'pending' | 'reviewing' | 'completed' | 'ignored';
export type QualityReviewResult = 'passed' | 'failed';
export type QualityReviewScope = 'mine_active' | 'mine_all' | 'unassigned' | 'active' | 'all';
export type QualityReviewHandlerGroup = 'agent' | 'support' | 'all';
export type QualityReviewDateField = 'createdAt' | 'reviewedAt';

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

export interface QualityReviewHandlerOption extends QualityReviewReviewer {
    reviewedCount: number;
    passedCount: number;
    failedCount: number;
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

export interface QualityReviewCaseSummaryResponse {
    total: number;
    passed: number;
    failed: number;
    failedRate: number;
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
    failedCategories: Array<{ category: string; count: number }>;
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
