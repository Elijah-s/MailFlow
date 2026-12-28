import { pollBodyTranslation } from '../../utils/translationJobPolling';
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { Email } from '../../api/client';
import { extractEmailTranslationSourceText } from '../../utils/htmlText';
import {
    clearLocalTranslationCache,
    computeSourceIdentity,
    getLastKnownTargetLanguage,
    readVerifiedLocalTranslationCache,
    setLastKnownTargetLanguage,
    writeLocalTranslationCache,
    type TranslationCacheFetchResult,
} from '../../utils/translationLocalCache';
import { isAbortError } from './helpers';
import {
    buildPreviewTranslationSegments,
    buildTranslationSegments,
    getTranslationJobStatusText,
    translatePreviewText,
} from './translation';
import type { TranslationSegment } from './types';

interface UseMailTranslationOptions {
    email: Email | null;
    activeEmailIdRef: RefObject<number | null>;
}

const LOCAL_TRANSLATION_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export function useMailTranslation({ email, activeEmailIdRef }: UseMailTranslationOptions) {
    const [translationSegments, setTranslationSegments] = useState<TranslationSegment[] | null>(null);
    const [translatedSubject, setTranslatedSubject] = useState<string | null>(null);
    const [translationLoading, setTranslationLoading] = useState(false);
    const [translationError, setTranslationError] = useState<string | null>(null);
    const [translationStatusMessage, setTranslationStatusMessage] = useState<string | null>(null);
    const [showTranslation, setShowTranslation] = useState(false);
    const translateAbortRef = useRef<AbortController | null>(null);

    useEffect(() => {
        return () => {
            translateAbortRef.current?.abort();
            translateAbortRef.current = null;
        };
    }, []);

    const resetTranslation = useCallback(() => {
        translateAbortRef.current?.abort();
        translateAbortRef.current = null;
        setTranslationSegments(null);
        setTranslatedSubject(null);
        setTranslationLoading(false);
        setTranslationError(null);
        setTranslationStatusMessage(null);
        setShowTranslation(false);
    }, []);

    const applyTranslationCache = useCallback(async (
        data: Email,
        emailId: string,
        cachePromise: Promise<TranslationCacheFetchResult>,
        signal: AbortSignal,
    ) => {
        try {
            const cacheResult = await cachePromise;
            if (signal.aborted || cacheResult.kind === 'aborted') return;

            const numericEmailId = Number(data.id);
            const authoritativeText = extractEmailTranslationSourceText(data);
            const sourceIdentity = computeSourceIdentity(authoritativeText);

            if (cacheResult.kind === 'ok') {
                const cacheData = cacheResult.payload;
                if (cacheData?.targetLanguage) {
                    setLastKnownTargetLanguage(cacheData.targetLanguage);
                }
                if (cacheData?.cached) {
                    let appliedSegments: TranslationSegment[] | null = null;
                    let appliedSubject: string | null = null;

                    if (cacheData.translation) {
                        const sourceText = typeof cacheData.sourceText === 'string' && cacheData.sourceText.trim()
                            ? cacheData.sourceText
                            : authoritativeText;
                        appliedSegments = buildTranslationSegments(cacheData.translation, sourceText);
                        if (!signal.aborted) {
                            setTranslationSegments(appliedSegments);
                            setShowTranslation(true);
                        }
                    }

                    if (cacheData.subjectTranslation && !signal.aborted) {
                        appliedSubject = typeof cacheData.subjectTranslation === 'string'
                            ? cacheData.subjectTranslation
                            : (Array.isArray(cacheData.subjectTranslation) && cacheData.subjectTranslation[0]?.translated)
                                ? cacheData.subjectTranslation[0].translated
                                : null;
                        setTranslatedSubject(appliedSubject);
                    }

                    if (appliedSegments) {
                        writeLocalTranslationCache({
                            emailId: numericEmailId,
                            sourceIdentity,
                            targetLanguage: cacheData.targetLanguage || null,
                            sourceHash: cacheData.sourceHash || null,
                            segments: appliedSegments,
                            translatedSubject: appliedSubject,
                        });
                    }

                    if (cacheData.translation || cacheData.subjectTranslation) {
                        return;
                    }
                }

                // Explicit server cache miss (`200 { cached: false }`): clear stale local cache
                // and NEVER resurrect older localStorage segments.
                clearLocalTranslationCache(emailId);
                return;
            }

            if (cacheResult.kind === 'http_error' && cacheResult.status >= 400 && cacheResult.status < 500) {
                // Auth / not-found / client rejection (401/403/404): clear local cache and never fall back.
                clearLocalTranslationCache(emailId);
                return;
            }

            // Transient network error or 5xx only: allow verified v2 localStorage fallback
            // strictly matching the last known active targetLanguage.
            if (signal.aborted) return;
            const localHit = readVerifiedLocalTranslationCache({
                emailId: numericEmailId,
                sourceIdentity,
                targetLanguage: getLastKnownTargetLanguage(),
                maxAgeMs: LOCAL_TRANSLATION_CACHE_MAX_AGE_MS,
            });
            if (localHit && !signal.aborted) {
                setTranslationSegments(localHit.segments);
                if (typeof localHit.translatedSubject === 'string') {
                    setTranslatedSubject(localHit.translatedSubject);
                }
                setShowTranslation(true);
            }
        } catch (e) {
            if (!signal.aborted && !isAbortError(e)) {
                console.error('Failed to load translation cache:', e);
            }
        }
    }, []);

    const handleTranslate = async (force = false) => {
        if (!email) return;

        // 翻译始终使用与后端一致的权威正文提取（优先 htmlBody，纯文本不走 HTML 解析）
        const rawBody = extractEmailTranslationSourceText(email);
        const sourceIdentity = computeSourceIdentity(rawBody);

        if (!rawBody) {
            setTranslationError('当前邮件没有可翻译的正文内容');
            return;
        }

        const isLocalPreview = ['localhost', '127.0.0.1'].includes(window.location.hostname);
        if (isLocalPreview) {
            const localSegments = buildPreviewTranslationSegments(rawBody);
            const localSubject = translatePreviewText(email.subject || '');
            setTranslationSegments(localSegments);
            setTranslatedSubject(localSubject || null);
            setTranslationError(null);
            setTranslationStatusMessage(null);
            setShowTranslation(true);
            writeLocalTranslationCache({
                emailId: email.id,
                sourceIdentity,
                targetLanguage: 'local-preview',
                segments: localSegments,
                translatedSubject: localSubject,
            });
            return;
        }

        if (translationSegments && !force) {
            setShowTranslation(true);
            return;
        }

        translateAbortRef.current?.abort();
        const controller = new AbortController();
        translateAbortRef.current = controller;
        const { signal } = controller;
        const targetEmailId = email.id;
        const isStale = () => signal.aborted || activeEmailIdRef.current !== targetEmailId;

        let translatedSegments: TranslationSegment[] | null = null;
        let resolvedMeta: { targetLanguage?: string | null; sourceHash?: string | null; sourceText: string } | null = null;
        try {
            setTranslationLoading(true);
            setTranslationError(null);
            setTranslationStatusMessage('创建翻译任务...');

            const token = localStorage.getItem('token');

            const job = await pollBodyTranslation({ emailId: targetEmailId, sourceIdentity, token, force, signal, isStale,
                timeoutMs: 15 * 60 * 1000, onProgress: next => setTranslationStatusMessage(getTranslationJobStatusText(next)) });
            if (isStale() || !job) return;
            const sourceText = job.sourceText?.trim() ? job.sourceText : rawBody;
            translatedSegments = buildTranslationSegments(job.translation, sourceText);
            setTranslationSegments(translatedSegments);
            setTranslationStatusMessage(null);
            resolvedMeta = { sourceText, targetLanguage: job.targetLanguage || null, sourceHash: job.sourceHash || null };
            if (isStale() || !translatedSegments || !resolvedMeta) return;

            // 翻译标题（简单文本，直接发送）
            let subjectTranslation: string | null = null;
            const subjectText = (email.subject || '').trim();
            if (subjectText) {
                try {
                    const subjectResp = await fetch('/api/translate', {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            Authorization: `Bearer ${token}`,
                        },
                        body: JSON.stringify({ text: subjectText, emailId: targetEmailId, force, simple: true }),
                        signal,
                    });
                    if (isStale()) return;
                    if (subjectResp.ok) {
                        const subjectData = await subjectResp.json();
                        if (typeof subjectData.translation === 'string') {
                            subjectTranslation = subjectData.translation;
                        } else if (Array.isArray(subjectData.translation) && subjectData.translation[0]?.translated) {
                            subjectTranslation = subjectData.translation[0].translated;
                        }
                    }
                } catch (subjectErr) {
                    if (isStale() || isAbortError(subjectErr)) return;
                    console.warn('Subject translation failed, using original:', subjectErr);
                }
            }
            if (isStale()) return;
            setTranslatedSubject(subjectTranslation);
            setShowTranslation(true);

            writeLocalTranslationCache({
                emailId: targetEmailId,
                sourceIdentity,
                targetLanguage: resolvedMeta.targetLanguage,
                sourceHash: resolvedMeta.sourceHash,
                segments: translatedSegments,
                translatedSubject: subjectTranslation,
            });
        } catch (err) {
            if (isStale() || isAbortError(err)) return;
            console.error('Translate error:', err);
            setTranslationStatusMessage(null);
            setTranslationError(err instanceof Error ? err.message : '翻译失败');
        } finally {
            if (translateAbortRef.current === controller) {
                translateAbortRef.current = null;
            }
            if (!isStale()) {
                setTranslationLoading(false);
            }
        }
    };

    const handleToggleTranslation = () => {
        if (showTranslation) {
            setShowTranslation(false);
            return;
        }
        handleTranslate();
    };

    const translationButtonLabel = showTranslation
        ? '显示原文'
        : translationSegments
            ? '显示翻译'
            : '开始翻译';

    return {
        translationSegments,
        translatedSubject,
        translationLoading,
        translationError,
        translationStatusMessage,
        showTranslation,
        translationButtonLabel,
        resetTranslation,
        applyTranslationCache,
        handleTranslate,
        handleToggleTranslation,
    };
}
