interface ReplyFaqActor {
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

export type ReplyFaqCopyDuplicateMode = 'skip' | 'keep';
export type ReplyFaqCopyEnabledMode = 'enable' | 'disable' | 'preserve';

export interface ReplyFaqCopyReplacementRule {
    from: string;
    to: string;
}

export interface ReplyFaqCopyPayload {
    sourceAccountId: number;
    targetAccountId: number;
    faqIds: number[];
    replacements?: ReplyFaqCopyReplacementRule[];
    duplicateMode?: ReplyFaqCopyDuplicateMode;
    targetEnabledMode?: ReplyFaqCopyEnabledMode;
}

interface ReplyFaqCopySkippedItem {
    sourceFaqId: number;
    title: string;
    reason: string;
}

export interface ReplyFaqCopyResponse {
    sourceAccount: ReplyFaqAccountSummary;
    targetAccount: ReplyFaqAccountSummary;
    createdCount: number;
    skippedCount: number;
    items: ReplyFaqItem[];
    skipped: ReplyFaqCopySkippedItem[];
}
