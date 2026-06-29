import { useState, useCallback, useRef } from 'react';

export interface TranslationSegment {
    original: string;
    translated: string;
}

interface UseEmailTranslationOptions {
    emailId: number;
    /** Current plain-text body used for cache validation */
    sourceText?: string;
}

interface UseEmailTranslationResult {
    segments: TranslationSegment[] | null;
    loading: boolean;
    error: string | null;
    statusMessage: string | null;
    showTranslation: boolean;
    translate: (force?: boolean) => Promise<void>;
    setShowTranslation: (v: boolean) => void;
}

function stripHtml(value: string): string {
    return value
        .replace(/<\s*br\s*\/?\s*>/gi, '\n')
        .replace(/<\/p>/gi, '\n')
        .replace(/<[^>]*>/g, '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function buildTranslationSegments(payload: unknown, originalText: string): TranslationSegment[] {
    if (Array.isArray(payload)) {
        return payload
            .map(item => ({
                original: typeof (item as Record<string, unknown>).original === 'string' ? (item as Record<string, unknown>).original as string : '',
                translated: typeof (item as Record<string, unknown>).translated === 'string' ? (item as Record<string, unknown>).translated as string : '',
            }))
            .filter(item => item.original || item.translated);
    }

    if (typeof payload === 'string') {
        return [{ original: originalText, translated: payload }];
    }

    return [{ original: originalText, translated: '' }];
}

export function useEmailTranslation({ emailId, sourceText }: UseEmailTranslationOptions): UseEmailTranslationResult {
    const [segments, setSegments] = useState<TranslationSegment[] | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [statusMessage, setStatusMessage] = useState<string | null>(null);
    const [showTranslation, setShowTranslation] = useState(false);
    const abortRef = useRef<AbortController | null>(null);

    const translate = useCallback(async (force = false) => {
        if (!emailId) return;
        const bodyText = sourceText || '';

        if (segments && !force) {
            setShowTranslation(true);
            return;
        }

        // Cancel any in-flight translation
        abortRef.current?.abort();
        const controller = new AbortController();
        abortRef.current = controller;

        try {
            setLoading(true);
            setError(null);
            setStatusMessage('创建翻译任务...');

            const token = localStorage.getItem('token');
            if (!token) throw new Error('未登录');

            // Try server cache first
            if (!force) {
                try {
                    const cacheResp = await fetch(`/api/translate/cache/${emailId}?t=${Date.now()}`, {
                        headers: { Authorization: `Bearer ${token}` },
                        signal: controller.signal,
                    });
                    if (cacheResp.ok) {
                        const cacheData = await cacheResp.json();
                        if (cacheData.cached && cacheData.translation) {
                            const currentBody = stripHtml(bodyText).trim();
                            const src = typeof cacheData.sourceText === 'string' && cacheData.sourceText.trim()
                                ? cacheData.sourceText
                                : currentBody;
                            const segs = buildTranslationSegments(cacheData.translation, src);
                            setSegments(segs);
                            setShowTranslation(true);
                            setLoading(false);
                            setStatusMessage(null);
                            return;
                        }
                    }
                } catch (e) {
                    if ((e as Error).name === 'AbortError') return;
                }
            }

            // Try localStorage cache
            if (!force) {
                try {
                    const cacheKey = `translation_${emailId}`;
                    const cached = localStorage.getItem(cacheKey);
                    if (cached) {
                        const { segments: cachedSegs, plainBody: cachedBody, timestamp } = JSON.parse(cached);
                        const currentBody = stripHtml(bodyText).trim();
                        const maxAge = 7 * 24 * 60 * 60 * 1000;
                        if ((cachedBody || '').trim() === currentBody && (Date.now() - timestamp < maxAge)) {
                            setSegments(cachedSegs);
                            setShowTranslation(true);
                            setLoading(false);
                            setStatusMessage(null);
                            return;
                        }
                    }
                } catch { /* ignore */ }
            }

            // Find existing job
            let jobId: number | null = null;
            if (!force) {
                try {
                    const byEmailResp = await fetch(`/api/translate/jobs/by-email/${emailId}?type=body&t=${Date.now()}`, {
                        headers: { Authorization: `Bearer ${token}` },
                        signal: controller.signal,
                    });
                    if (byEmailResp.ok) {
                        const data = await byEmailResp.json().catch(() => ({}));
                        const parsed = Number.parseInt(String(data.jobId || ''), 10);
                        if (Number.isFinite(parsed) && parsed > 0) jobId = parsed;
                    }
                } catch { /* ignore */ }
            }

            // Create new job if needed
            if (!jobId) {
                const createResp = await fetch('/api/translate/jobs', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        Authorization: `Bearer ${token}`,
                    },
                    body: JSON.stringify({ emailId, force, type: 'body' }),
                    signal: controller.signal,
                });

                if (!createResp.ok) {
                    const errBody = await createResp.json().catch(() => ({}));
                    throw new Error(errBody.error || '翻译任务创建失败');
                }

                const createData = await createResp.json();
                jobId = createData.jobId;
            }

            // Poll job
            if (jobId) {
                setStatusMessage('翻译中...');
                const maxPolls = 120;
                for (let i = 0; i < maxPolls; i++) {
                    if (controller.signal.aborted) return;

                    const jobResp = await fetch(`/api/translate/jobs/${jobId}?t=${Date.now()}`, {
                        headers: { Authorization: `Bearer ${token}` },
                        signal: controller.signal,
                    });

                    if (!jobResp.ok) {
                        const errText = await jobResp.text().catch(() => '');
                        if (controller.signal.aborted) return;
                        throw new Error(errText || '翻译任务查询失败');
                    }

                    const jobData = await jobResp.json();
                    const jobStatus = String(jobData.status || '');

                    if (jobStatus === 'completed') {
                        const sourceTextForSegments = stripHtml(bodyText).trim();
                        const segs = buildTranslationSegments(jobData.translation, sourceTextForSegments);
                        setSegments(segs);
                        setShowTranslation(true);

                        try {
                            localStorage.setItem(`translation_${emailId}`, JSON.stringify({
                                segments: segs,
                                plainBody: sourceTextForSegments,
                                timestamp: Date.now(),
                            }));
                        } catch { /* ignore */ }

                        setLoading(false);
                        setStatusMessage(null);
                        return;
                    }

                    if (jobStatus === 'failed' || jobStatus === 'error') {
                        throw new Error(jobData.error || '翻译任务失败');
                    }

                    await new Promise(r => setTimeout(r, 1000));
                }
                throw new Error('翻译任务超时');
            }
        } catch (err) {
            if ((err as Error).name === 'AbortError') return;
            const msg = err instanceof Error ? err.message : '翻译失败';
            setError(msg);
        } finally {
            setLoading(false);
            setStatusMessage(null);
        }
    }, [emailId, sourceText, segments]);

    return {
        segments,
        loading,
        error,
        statusMessage,
        showTranslation,
        translate,
        setShowTranslation,
    };
}
