import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { api, type Email } from '../../api/client';
import type { PrefetchedThreadState } from '../ThreadHistory';
import { extractLatestVisibleBody, stripQuoteFromHtmlKeepMarkup } from '../../utils/threadUtils';
import { analyzeVisibleHtmlContent, extractInertTextFromHtml, sanitizeMailHtml } from '../../utils/sanitizeHtml';
import { hasRemoteImages, proxyRemoteImages } from '../../utils/remoteImages';
import {
    hasMailInlineImages,
    rewriteMailInlineImagesInHtml,
    startInlineImageTokenRefresh,
} from '../../utils/inlineImageUrl';
import { startUploadAccessTokenRefresh } from '../../utils/uploadAccessTokenRefresh';
import { getUploadFilename } from '../../utils/uploadUrl';
import { buildBilingualLinkContext, enhanceExternalFileLinks } from './externalFiles';
import { isAbortError } from './helpers';
import { stripHtml } from './translation';
import { collectUploadFilenamesFromHtml, rewriteUploadUrlsInHtml } from './uploadUrls';

interface UseMailBodyAndAttachmentsOptions {
    email: Email | null;
    setEmail: Dispatch<SetStateAction<Email | null>>;
}

async function requestUploadAccessToken(filename: string, signal: AbortSignal): Promise<string> {
    const token = localStorage.getItem('token');
    if (!token) throw new Error('未授权，请先登录');

    const response = await fetch(`/api/uploads/${encodeURIComponent(filename)}/access-token`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${token}`,
        },
        signal,
    });
    if (!response.ok) throw new Error('附件访问令牌生成失败');

    const payload = await response.json();
    if (!payload || typeof payload.token !== 'string' || !payload.token) {
        throw new Error('附件访问令牌响应无效');
    }
    return payload.token;
}

export function useMailBodyAndAttachments({ email, setEmail }: UseMailBodyAndAttachmentsOptions) {
    const [attachmentFetchLoading, setAttachmentFetchLoading] = useState(false);
    const [attachmentFetchError, setAttachmentFetchError] = useState<string | null>(null);
    const [visibleSourceBody, setVisibleSourceBody] = useState<string | null>(null);
    const [visibleHtmlBody, setVisibleHtmlBody] = useState<string | null>(null);
    const [uploadAccessTokens, setUploadAccessTokens] = useState<Record<string, string>>({});
    const [remoteImageToken, setRemoteImageToken] = useState<{ emailId: number; token: string; attempt: number } | null>(null);
    const [remoteImageError, setRemoteImageError] = useState(false);
    const [remoteImageAttempt, setRemoteImageAttempt] = useState(0);
    const [inlineImageToken, setInlineImageToken] = useState<{ emailId: number; token: string; attempt: number } | null>(null);
    const [inlineImageError, setInlineImageError] = useState(false);
    const [inlineImageAttempt, setInlineImageAttempt] = useState(0);
    const [threadCount, setThreadCount] = useState(0);
    const [threadAttempt, setThreadAttempt] = useState(0);
    const [threadState, setThreadState] = useState<PrefetchedThreadState | null>(null);

    const resetBodyAndThread = useCallback(() => {
        setVisibleSourceBody(null);
        setVisibleHtmlBody(null);
        setRemoteImageError(false);
        setRemoteImageAttempt(0);
        setInlineImageError(false);
        setInlineImageAttempt(0);
        setThreadCount(0);
        setThreadState(null);
    }, []);

    // Fetch thread once for both visible body extraction and ThreadHistory (deduplicating /thread requests)
    useEffect(() => {
        if (!email?.id) {
            return;
        }

        const controller = new AbortController();
        const { signal } = controller;
        const targetEmailId = email.id;

        const computeVisibleBody = async () => {
            setThreadState({ emailId: targetEmailId, items: [], loading: true, error: null });
            try {
                const thread = await api.getEmailThread(targetEmailId, { signal, view:'summary' });
                if (signal.aborted) return;

                const threadItems = (thread.results || []).map(item => item.id === targetEmailId ? email : item);
                setThreadState({ emailId: targetEmailId, items: threadItems, loading: false, error: null });

                if (email.direction === 'outgoing' || threadItems.length === 0) {
                    setThreadCount(0);
                    return;
                }
                setThreadCount(threadItems.length);

                // Only use the active email itself from the thread; if the 50-item window
                // omits targetEmailId, keep email's own body so images & links never mix.
                const currentIncoming = threadItems.some(e => e.id === targetEmailId && e.direction === 'incoming') ? email : null;
                if (!currentIncoming) return;

                // Build plain-text bodies from emails that came BEFORE the current one,
                // sorted newest-first. These are used as content fingerprints so we can
                // find exactly where the quoted history starts in the current email body.
                const currentDate = new Date(currentIncoming.receivedAt || 0).getTime();
                const previousTexts = threadItems
                    .filter(e => e.id !== currentIncoming.id)
                    .filter(e => new Date(e.receivedAt || 0).getTime() <= currentDate)
                    .sort((a, b) => {
                        const da = new Date(a.receivedAt || 0).getTime();
                        const db = new Date(b.receivedAt || 0).getTime();
                        return db - da; // newest-first
                    })
                    .map(e => {
                        // Prefer plain text; fall back to stripping the HTML via inert DOMParser
                        if ('summaryOnly' in e) return e.quoteHint || '';
                        if (e.body) return e.body;
                        if (e.htmlBody) return extractInertTextFromHtml(e.htmlBody);
                        return '';
                    })
                    .filter(t => t.trim().length > 20);

                // Strip quotes from HTML body (keeps markup for rendering)
                if (currentIncoming.htmlBody) {
                    const strippedHtml = stripQuoteFromHtmlKeepMarkup(currentIncoming.htmlBody, previousTexts);
                    // Preserve stripped HTML when it has visible text OR visible non-tracking images
                    if (!signal.aborted && strippedHtml) {
                        const analysis = analyzeVisibleHtmlContent(sanitizeMailHtml(strippedHtml));
                        if (analysis.hasText || analysis.visibleImageCount > 0) {
                            setVisibleHtmlBody(strippedHtml);
                        }
                    }
                }

                // Also extract plain text (for visible preview)
                const extracted = extractLatestVisibleBody(currentIncoming, previousTexts);
                if (!signal.aborted && extracted && extracted.trim()) {
                    setVisibleSourceBody(extracted);
                }
            } catch (err) {
                if (signal.aborted || isAbortError(err)) return;
                setThreadState({
                    emailId: targetEmailId,
                    items: [],
                    loading: false,
                    error: err instanceof Error ? err.message : '会话加载失败',
                });
                // Non-critical for body rendering; fall back to raw body
            }
        };

        void computeVisibleBody();
        return () => { controller.abort(); };
    }, [email, threadAttempt]);

    const uploadFilenames = useMemo(() => {
        const filenames = new Set(collectUploadFilenamesFromHtml(visibleHtmlBody || email?.htmlBody || ''));
        for (const attachment of email?.attachments || []) {
            const filename = getUploadFilename(attachment.path || '');
            if (filename) filenames.add(filename);
        }
        return [...filenames].sort();
    }, [email?.attachments, email?.htmlBody, visibleHtmlBody]);

    useEffect(() => {
        if (uploadFilenames.length === 0) {
            queueMicrotask(() => setUploadAccessTokens({}));
            return undefined;
        }
        queueMicrotask(() => setUploadAccessTokens({}));

        return startUploadAccessTokenRefresh({
            filenames: uploadFilenames,
            requestToken: requestUploadAccessToken,
            onTokens: setUploadAccessTokens,
            onError: (filename, error) => {
                console.error(`Failed to get upload access token for ${filename}:`, error);
            },
        });
    }, [uploadFilenames]);

    const bilingualLinkContext = useMemo(() => buildBilingualLinkContext({
        htmlBody: email?.htmlBody,
        visibleHtmlBody,
        plainBody: email?.body,
        visibleSourceBody,
    }), [email?.htmlBody, email?.body, visibleHtmlBody, visibleSourceBody]);

    // Token refreshes only rewrite links. Sanitization belongs to the source HTML.
    const clean = useMemo(() => sanitizeMailHtml(visibleHtmlBody || email?.htmlBody || ''), [visibleHtmlBody,email?.htmlBody]);
    const { sanitizedHtml, inlineImageCount } = useMemo(() => {
        const htmlBody = visibleHtmlBody || email?.htmlBody;
        if (!htmlBody) return { sanitizedHtml: null, inlineImageCount: 0 };

        const withUploads = rewriteUploadUrlsInHtml(clean, uploadAccessTokens);
        const activeInlineToken = email && inlineImageToken?.emailId === email.id ? inlineImageToken.token : null;
        const withInline = rewriteMailInlineImagesInHtml(withUploads, activeInlineToken);
        const token = email && remoteImageToken?.emailId === email.id ? remoteImageToken.token : null;
        const finalHtml = enhanceExternalFileLinks(email ? proxyRemoteImages(withInline, email.id, token) : withInline);
        const analysis = analyzeVisibleHtmlContent(finalHtml);
        if (!analysis.hasText && analysis.visibleImageCount === 0) {
            return { sanitizedHtml: null, inlineImageCount: 0 };
        }
        return {
            sanitizedHtml: finalHtml,
            inlineImageCount: analysis.visibleImageCount,
        };
    }, [email, clean, uploadAccessTokens, visibleHtmlBody, remoteImageToken, inlineImageToken]);

    // Fetch a single per-email scoped token when the email references externalized inline images.
    const needsInlineImageToken = useMemo(
        () => hasMailInlineImages(visibleHtmlBody || email?.htmlBody),
        [visibleHtmlBody, email?.htmlBody],
    );

    useEffect(() => {
        const currentEmailId = email?.id;
        if (!currentEmailId || !needsInlineImageToken) {
            queueMicrotask(() => setInlineImageError(false));
            return undefined;
        }
        queueMicrotask(() => setInlineImageError(false));
        return startInlineImageTokenRefresh({
            emailId: currentEmailId,
            requestToken: (id, signal) => api.getInlineImageToken(id, { signal }),
            onToken: (token) => {
                setInlineImageToken({ emailId: currentEmailId, token, attempt: inlineImageAttempt });
                setInlineImageError(false);
            },
            onError: () => {
                setInlineImageError(true);
            },
        });
    }, [email?.id, needsInlineImageToken, inlineImageAttempt]);

    // Fetch a short-lived image pass only for emails that reference remote images.
    useEffect(() => {
        const currentEmailId = email?.id;
        const htmlBody = visibleHtmlBody || email?.htmlBody;
        if (!currentEmailId || !hasRemoteImages(htmlBody)) {
            queueMicrotask(() => setRemoteImageError(false));
            return;
        }
        if (remoteImageToken?.emailId === currentEmailId && remoteImageToken.attempt === remoteImageAttempt) return;
        const controller = new AbortController();
        queueMicrotask(() => setRemoteImageError(false));
        api.getRemoteImageToken(currentEmailId, { signal: controller.signal })
            .then(token => {
                if (!controller.signal.aborted) {
                    setRemoteImageToken({ emailId: currentEmailId, token, attempt: remoteImageAttempt });
                    setRemoteImageError(false);
                }
            })
            .catch(() => {
                if (!controller.signal.aborted) {
                    setRemoteImageError(true);
                }
            });
        return () => { controller.abort(); };
    }, [email?.id, email?.htmlBody, visibleHtmlBody, remoteImageToken?.emailId, remoteImageToken?.attempt, remoteImageAttempt]);

    const retryRemoteImages = useCallback(() => {
        setRemoteImageToken(null);
        setRemoteImageError(false);
        setRemoteImageAttempt(prev => prev + 1);
        setInlineImageToken(null);
        setInlineImageError(false);
        setInlineImageAttempt(prev => prev + 1);
    }, []);

    const plainBody = useMemo(() => {
        if (visibleSourceBody) return visibleSourceBody;
        let raw = '';
        if (email?.body) raw = email.body;
        else if (email?.htmlBody) raw = stripHtml(email.htmlBody);
        // Return empty string for whitespace-only bodies so the placeholder can kick in
        return raw.trim();
    }, [email, visibleSourceBody]);

    const attachmentList = email?.attachments || [];
    const localMissingAttachments = attachmentList.filter((att) => att?.cached === false).length;
    const attachmentsMissingCount = email?.attachmentsMissingCount ?? localMissingAttachments;
    const attachmentsNeedsFetch = email?.attachmentsNeedsFetch ?? (email?.hasAttachment && attachmentsMissingCount > 0);

    const handleFetchAttachments = useCallback(async (force = false) => {
        if (!email) return;
        const targetEmailId = email.id;
        try {
            setAttachmentFetchLoading(true);
            setAttachmentFetchError(null);
            const result = await api.fetchEmailAttachments(targetEmailId, force);
            const nextEmail = result.email || await api.getEmail(targetEmailId);
            setEmail(prev => (prev && prev.id === targetEmailId ? nextEmail : prev));
        } catch (err) {
            console.error('Failed to fetch attachments:', err);
            setAttachmentFetchError(err instanceof Error ? err.message : '拉取附件失败');
        } finally {
            setAttachmentFetchLoading(false);
        }
    }, [email, setEmail]);

    const autoFetchAttemptedRef = useRef<Set<number>>(new Set());
    useEffect(() => {
        if (!email?.id) return;
        if (!email.hasAttachment) return;
        if (!attachmentsNeedsFetch) return;
        if (attachmentFetchLoading) return;
        if (autoFetchAttemptedRef.current.has(email.id)) return;

        autoFetchAttemptedRef.current.add(email.id);
        queueMicrotask(() => {
            void handleFetchAttachments(false);
        });
    }, [email?.id, email?.hasAttachment, attachmentsNeedsFetch, attachmentFetchLoading, handleFetchAttachments]);

    return {
        visibleSourceBody,
        uploadAccessTokens,
        remoteImageToken,
        remoteImageError,
        inlineImageToken,
        inlineImageError,
        retryRemoteImages,
        inlineImageCount,
        threadCount,
        threadState,
        retryThread: () => setThreadAttempt(value => value + 1),
        bilingualLinkContext,
        sanitizedHtml,
        plainBody,
        attachmentList,
        attachmentsNeedsFetch,
        attachmentFetchLoading,
        attachmentFetchError,
        handleFetchAttachments,
        resetBodyAndThread,
    };
}
