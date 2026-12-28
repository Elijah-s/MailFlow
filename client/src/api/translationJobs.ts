export interface TranslationJobPollResponse {
    jobId?: number;
    emailId?: number;
    type?: string;
    status?: string;
    attempts?: number;
    maxAttempts?: number;
    nextRunAt?: string | null;
    error?: string | null;
    translation?: unknown;
    sourceText?: string | null;
    targetLanguage?: string;
    sourceHash?: string | null;
}
