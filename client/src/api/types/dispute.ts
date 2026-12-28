interface DisputeQueryLog {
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
    disputeConfig?: DisputeConfigMetadata;
}

export interface DisputeConfigMetadata {
    accountId: number | null;
    accountExternalCode: string | null;
    configScope: 'account' | 'default' | 'missing';
    configured: boolean;
}

// ===== 外部 API Key 管理类型 =====
