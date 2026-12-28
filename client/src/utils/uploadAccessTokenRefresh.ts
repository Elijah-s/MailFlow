export const UPLOAD_ACCESS_TOKEN_REFRESH_MS = 4 * 60 * 1000;
const UPLOAD_ACCESS_TOKEN_REQUEST_TIMEOUT_MS = 30 * 1000;

type TokenMap = Record<string, string>;

interface RefreshOptions {
    filenames: string[];
    requestToken: (filename: string, signal: AbortSignal) => Promise<string>;
    onTokens: (tokens: TokenMap) => void;
    onError?: (filename: string, error: unknown) => void;
    refreshMs?: number;
    requestTimeoutMs?: number;
}

export function startUploadAccessTokenRefresh({
    filenames,
    requestToken,
    onTokens,
    onError = () => {},
    refreshMs = UPLOAD_ACCESS_TOKEN_REFRESH_MS,
    requestTimeoutMs = UPLOAD_ACCESS_TOKEN_REQUEST_TIMEOUT_MS,
}: RefreshOptions): () => void {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const activeRequests = new Set<AbortController>();

    const requestWithTimeout = async (filename: string): Promise<string> => {
        const controller = new AbortController();
        activeRequests.add(controller);
        const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);

        try {
            return await requestToken(filename, controller.signal);
        } finally {
            clearTimeout(timeout);
            activeRequests.delete(controller);
        }
    };

    const refresh = async () => {
        if (stopped) return;
        timer = setTimeout(() => void refresh(), refreshMs);

        const results = await Promise.allSettled(filenames.map(async filename => [
            filename,
            await requestWithTimeout(filename),
        ] as const));
        if (stopped) return;

        const tokens: TokenMap = {};
        for (const result of results) {
            if (result.status === 'fulfilled') {
                tokens[result.value[0]] = result.value[1];
            } else {
                const index = results.indexOf(result);
                onError(filenames[index], result.reason);
            }
        }
        onTokens(tokens);
    };

    void refresh();
    return () => {
        stopped = true;
        if (timer) clearTimeout(timer);
        for (const controller of activeRequests) controller.abort();
        activeRequests.clear();
    };
}
