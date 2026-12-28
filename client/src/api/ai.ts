import { API_BASE_URL, getAuthHeaders } from './shared';
import type { SmartPolishStreamEvent } from './types/ai';
import type { ThreadSummaryResponse } from './types/mail';

export class SmartPolishApiError extends Error {
    code?: string;

    constructor(message: string, code?: string) {
        super(message);
        this.name = 'SmartPolishApiError';
        this.code = code;
    }
}

async function readSmartPolishError(response: Response, fallback: string): Promise<SmartPolishApiError> {
    const payload = await response.json().catch(() => ({})) as { error?: unknown; code?: unknown };
    const message = typeof payload.error === 'string' && payload.error.trim()
        ? payload.error
        : fallback;
    const code = typeof payload.code === 'string' ? payload.code : undefined;
    return new SmartPolishApiError(message, code);
}

export const aiApi = {
    async polishText(text: string, style: 'professional' | 'friendly' | 'concise'): Promise<{ polished: string }> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/polish`, {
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
    },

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
    },

    async getThreadSummary(emailId: number, options: { force?: boolean; signal?: AbortSignal } = {}): Promise<ThreadSummaryResponse> {
        const response = await fetch(`${API_BASE_URL}/thread-summaries`, {
            method: 'POST',
            headers: getAuthHeaders(),
            body: JSON.stringify({ emailId, force: options.force === true }),
            ...(options.signal ? { signal: options.signal } : {}),
        });
        if (!response.ok) {
            const err = await response.json().catch(() => ({}));
            throw new Error((err as { error?: string }).error || '获取摘要失败');
        }
        return response.json();
    },

    async smartPolishText(text: string, emailId: number): Promise<{ polished: string; polishedChinese?: string | null; detectedLanguage: string; targetLanguage: string; original: string }> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/ai/smart-polish`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({
                text,
                emailId,
            }),
        });
        if (!response.ok) {
            throw await readSmartPolishError(response, '智能润色失败');
        }
        return response.json();
    },

    // Streaming smart polish - real-time text generation
    async smartPolishTextStream(
        text: string,
        emailId: number,
        onChunk: (chunk: string) => void,
        onReset: () => void = () => {},
    ): Promise<{ polished: string; polishedChinese?: string | null; detectedLanguage: string; targetLanguage: string; original: string }> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/ai/smart-polish-stream`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({
                text,
                emailId,
            }),
        });

        if (!response.ok) {
            throw await readSmartPolishError(response, '智能润色失败');
        }

        const reader = response.body?.getReader();
        if (!reader) {
            throw new Error('无法获取响应流');
        }

        const decoder = new TextDecoder();
        let buffer = '';
        let finalResult: { polished: string; polishedChinese?: string | null; detectedLanguage: string; targetLanguage: string; original: string } | null = null;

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
                        throw new SmartPolishApiError(
                            String(parsed.error),
                            typeof parsed.code === 'string' ? parsed.code : undefined,
                        );
                    }

                    if (parsed?.reset) onReset();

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
                    throw new SmartPolishApiError(
                        String(parsed.error),
                        typeof parsed.code === 'string' ? parsed.code : undefined,
                    );
                }

                if (parsed?.reset) onReset();

                if (parsed?.chunk) onChunk(String(parsed.chunk));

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
    },

    async composePolishTextStream(
        params: {
            accountId: number;
            text: string;
            targetLanguage: string;
            recipientEmail?: string;
            recipientName?: string;
            subject?: string;
        },
        onChunk: (chunk: string) => void,
        onReset: () => void = () => {},
        signal?: AbortSignal,
    ): Promise<{ polished: string; polishedChinese?: string | null; detectedLanguage: string; targetLanguage: string; original: string }> {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/ai/compose-polish-stream`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`,
            },
            body: JSON.stringify(params),
            signal,
        });

        if (!response.ok) {
            throw await readSmartPolishError(response, '智能润色失败');
        }

        const reader = response.body?.getReader();
        if (!reader) {
            throw new Error('无法获取响应流');
        }

        const decoder = new TextDecoder();
        let buffer = '';
        let finalResult: { polished: string; polishedChinese?: string | null; detectedLanguage: string; targetLanguage: string; original: string } | null = null;

        const processLine = (line: string) => {
            if (!line.startsWith('data: ')) return;
            const data = line.slice(6).trim();
            if (!data) return;
            let parsed: SmartPolishStreamEvent;
            try {
                parsed = JSON.parse(data);
            } catch {
                return;
            }
            if (parsed?.error) {
                throw new SmartPolishApiError(
                    String(parsed.error),
                    typeof parsed.code === 'string' ? parsed.code : undefined,
                );
            }
            if (parsed?.reset) onReset();
            if (parsed?.chunk) onChunk(String(parsed.chunk));
            if (parsed?.done) {
                finalResult = {
                    polished: String(parsed.polished || ''),
                    polishedChinese: parsed.polishedChinese,
                    detectedLanguage: String(parsed.detectedLanguage || ''),
                    targetLanguage: String(parsed.targetLanguage || ''),
                    original: String(parsed.original || ''),
                };
            }
        };

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';
            for (const line of lines) processLine(line);
        }

        if (buffer.trim()) processLine(buffer.trim());

        if (!finalResult) {
            throw new Error('未收到完整响应');
        }

        return finalResult;
    },
};
