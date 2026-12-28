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
