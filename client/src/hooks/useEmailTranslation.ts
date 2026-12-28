import { pollBodyTranslation } from '../utils/translationJobPolling';
import { useState, useCallback, useEffect, useRef } from 'react';
import {
    clearLocalTranslationCache,
    computeSourceIdentity,
    fetchTranslationCacheResult,
    getLastKnownTargetLanguage,
    readVerifiedLocalTranslationCache,
    setLastKnownTargetLanguage,
    writeLocalTranslationCache,
} from '../utils/translationLocalCache';

export interface TranslationSegment {
    original: string;
    translated: string;
}

interface UseEmailTranslationOptions {
    emailId: number;
    /** Authoritative plain-text body used for cache identity (must NOT be re-parsed as HTML) */
    sourceText?: string;
}

interface UseEmailTranslationResult {
    segments: TranslationSegment[] | null;
    loading: boolean;
    error: string | null;
    statusMessage: string | null;
    showTranslation: boolean;
    translate: (force?: boolean) => Promise<void>;
    loadCacheOnly: () => Promise<boolean>;
    setShowTranslation: (v: boolean) => void;
}

const LOCAL_TRANSLATION_CACHE_TTL_MS = 14 * 24 * 60 * 60 * 1000;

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
    const activeEmailIdRef = useRef<number>(emailId);

    // Reset state & abort in-flight work immediately whenever emailId changes
    // so late-resolving requests from email A can never overwrite email B or its loading state.
    useEffect(() => {
        activeEmailIdRef.current = emailId;
        abortRef.current?.abort();
        abortRef.current = null;
        setSegments(null);
        setLoading(false);
        setError(null);
        setStatusMessage(null);
        setShowTranslation(false);
    }, [emailId]);

    useEffect(() => {
        return () => {
            abortRef.current?.abort();
            abortRef.current = null;
        };
    }, []);

    const loadCacheOnly = useCallback(async () => {
        if (!emailId) return false;
        const targetEmailId = emailId;
        const bodyText = String(sourceText || '').trim();
        const sourceIdentity = computeSourceIdentity(bodyText);

        if (segments) {
            setShowTranslation(true);
            return true;
        }

        abortRef.current?.abort();
        const controller = new AbortController();
        abortRef.current = controller;
        const isStale = () => controller.signal.aborted || activeEmailIdRef.current !== targetEmailId;

        try {
            setLoading(true);
            setError(null);
            setStatusMessage('读取翻译缓存...');

            const token = localStorage.getItem('token');
            if (!token) throw new Error('未登录');

            const cacheResult = await fetchTranslationCacheResult(targetEmailId, token, controller.signal);
            if (isStale() || cacheResult.kind === 'aborted') return false;

            if (cacheResult.kind === 'ok') {
                const cacheData = cacheResult.payload;
                if (cacheData?.targetLanguage) {
                    setLastKnownTargetLanguage(cacheData.targetLanguage);
                }
                if (cacheData.cached && cacheData.translation) {
                    const src = typeof cacheData.sourceText === 'string' && cacheData.sourceText.trim()
                        ? cacheData.sourceText
                        : bodyText;
                    const segs = buildTranslationSegments(cacheData.translation, src);
                    setSegments(segs);
                    setShowTranslation(true);
                    writeLocalTranslationCache({
                        emailId: targetEmailId,
                        sourceIdentity,
                        targetLanguage: cacheData.targetLanguage || null,
                        sourceHash: cacheData.sourceHash || null,
                        segments: segs,
                    });
                    return true;
                }
                // Explicit server miss -> clear stale localStorage entry and do NOT fall back.
                clearLocalTranslationCache(targetEmailId);
                return false;
            }

            if (cacheResult.kind === 'http_error' && cacheResult.status >= 400 && cacheResult.status < 500) {
                clearLocalTranslationCache(targetEmailId);
                return false;
            }

            // Transient network error or 5xx only -> verified v2 localStorage fallback
            // strictly matching the last known active targetLanguage.
            const localHit = readVerifiedLocalTranslationCache({
                emailId: targetEmailId,
                sourceIdentity,
                targetLanguage: getLastKnownTargetLanguage(),
                maxAgeMs: LOCAL_TRANSLATION_CACHE_TTL_MS,
            });
            if (localHit && !isStale()) {
                setSegments(localHit.segments);
                setShowTranslation(true);
                return true;
            }
            return false;
        } catch (err) {
            if (isStale() || (err as Error).name === 'AbortError') return false;
            const msg = err instanceof Error ? err.message : '翻译缓存读取失败';
            setError(msg);
            return false;
        } finally {
            if (abortRef.current === controller) {
                abortRef.current = null;
            }
            if (!isStale()) {
                setLoading(false);
                setStatusMessage(null);
            }
        }
    }, [emailId, segments, sourceText]);

    const translate = useCallback(async (force = false) => {
        if (!emailId) return;
        const targetEmailId = emailId;
        const bodyText = String(sourceText || '').trim();
        const sourceIdentity = computeSourceIdentity(bodyText);

        if (segments && !force) {
            setShowTranslation(true);
            return;
        }

        abortRef.current?.abort();
        const controller = new AbortController();
        abortRef.current = controller;
        const isStale = () => controller.signal.aborted || activeEmailIdRef.current !== targetEmailId;

        try {
            setLoading(true);
            setError(null);
            setStatusMessage(force ? '创建翻译任务...' : '读取翻译缓存...');

            const token = localStorage.getItem('token');
            if (!token) throw new Error('未登录');

            if (!force) {
                const cacheResult = await fetchTranslationCacheResult(targetEmailId, token, controller.signal);
                if (isStale() || cacheResult.kind === 'aborted') return;

                if (cacheResult.kind === 'ok') {
                    const cacheData = cacheResult.payload;
                    if (cacheData?.targetLanguage) {
                        setLastKnownTargetLanguage(cacheData.targetLanguage);
                    }
                    if (cacheData.cached && cacheData.translation) {
                        const src = typeof cacheData.sourceText === 'string' && cacheData.sourceText.trim()
                            ? cacheData.sourceText
                            : bodyText;
                        const segs = buildTranslationSegments(cacheData.translation, src);
                        setSegments(segs);
                        setShowTranslation(true);
                        writeLocalTranslationCache({
                            emailId: targetEmailId,
                            sourceIdentity,
                            targetLanguage: cacheData.targetLanguage || null,
                            sourceHash: cacheData.sourceHash || null,
                            segments: segs,
                        });
                        return;
                    }
                    clearLocalTranslationCache(targetEmailId);
                } else if (cacheResult.kind === 'http_error' && cacheResult.status >= 400 && cacheResult.status < 500) {
                    clearLocalTranslationCache(targetEmailId);
                    throw new Error('无权读取该邮件的翻译');
                } else {
                    const localHit = readVerifiedLocalTranslationCache({
                        emailId: targetEmailId,
                        sourceIdentity,
                        targetLanguage: getLastKnownTargetLanguage(),
                        maxAgeMs: LOCAL_TRANSLATION_CACHE_TTL_MS,
                    });
                    if (localHit && !isStale()) {
                        setSegments(localHit.segments);
                        setShowTranslation(true);
                        return;
                    }
                }
            }

            setStatusMessage('翻译中...');
            const job = await pollBodyTranslation({ emailId: targetEmailId, sourceIdentity, token, force,
                signal: controller.signal, isStale, timeoutMs: 120000 });
            if (isStale() || !job) return;
            const segs = buildTranslationSegments(job.translation, job.sourceText?.trim() ? job.sourceText : bodyText);
            setSegments(segs);
            setShowTranslation(true);
            writeLocalTranslationCache({ emailId: targetEmailId, sourceIdentity, targetLanguage: job.targetLanguage || null,
                sourceHash: job.sourceHash || null, segments: segs });
        } catch (err) {
            if (isStale() || (err as Error).name === 'AbortError') return;
            const msg = err instanceof Error ? err.message : '翻译失败';
            setError(msg);
        } finally {
            if (abortRef.current === controller) {
                abortRef.current = null;
            }
            if (!isStale()) {
                setLoading(false);
                setStatusMessage(null);
            }
        }
    }, [emailId, sourceText, segments]);

    return {
        segments,
        loading,
        error,
        statusMessage,
        showTranslation,
        translate,
        loadCacheOnly,
        setShowTranslation,
    };
}
