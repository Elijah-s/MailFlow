export interface SmartPolishStreamEvent {
    error?: unknown;
    code?: unknown;
    reset?: boolean;
    chunk?: unknown;
    done?: boolean;
    polished?: string;
    polishedChinese?: string | null;
    detectedLanguage?: string;
    targetLanguage?: string;
    original?: string;
}
