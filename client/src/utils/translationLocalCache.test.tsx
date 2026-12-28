// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { Email } from '../api/client';
import { useMailTranslation } from '../components/mailDetail/useMailTranslation';
import { useEmailTranslation } from '../hooks/useEmailTranslation';
import {
    computeSourceIdentity,
    fetchTranslationCacheResult,
    resetLastKnownTargetLanguageForTests,
    setLastKnownTargetLanguage,
    writeLocalTranslationCache,
    writeStoredTranslationJob,
} from './translationLocalCache';

function makeEmail(id: number, htmlBody: string): Email {
    return {
        id,
        messageId: `<msg-${id}@example.com>`,
        accountId: 1,
        folder: 'INBOX',
        from: 'user@example.com',
        fromName: 'User',
        to: 'support@example.com',
        subject: `Subject ${id}`,
        body: '',
        htmlBody,
        preview: 'preview',
        receivedAt: '2026-12-17T08:00:00Z',
        isRead: true,
        hasAttachment: false,
        attachments: [],
        status: 'open',
        assignedTo: null,
        direction: 'incoming',
    };
}

describe('translation local cache, MailDetail prefetch discrimination, stale job cap & fast email switch', () => {
    beforeEach(() => {
        localStorage.clear();
        resetLastKnownTargetLanguageForTests();
        localStorage.setItem('token', 'test-jwt');
        // Ensure useMailTranslation does NOT enter localhost preview bypass during real-API tests
        vi.stubGlobal('location', { ...window.location, hostname: 'mail.example.com' });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        localStorage.clear();
        resetLastKnownTargetLanguageForTests();
    });

    it('never falls back to localStorage on 200 { cached: false } or 401/403/404, and DOES fall back on 500/network error with verified v2 cache', async () => {
        const email = makeEmail(10, '<p>Hello world</p>');
        const identity = computeSourceIdentity('Hello world');

        // Seed legacy v1 entry (no version) -> must be ignored even on network error
        localStorage.setItem('translation_10', JSON.stringify({
            segments: [{ original: 'OLD', translated: '旧' }],
            plainBody: 'Hello world',
            timestamp: Date.now(),
        }));
        const activeRef = { current: 10 };
        const { result } = renderHook(() => useMailTranslation({ email, activeEmailIdRef: activeRef }));

        // 1. Legacy v1 entry rejected on network error
        vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('Failed to fetch'));
        await act(async () => {
            const p = fetchTranslationCacheResult(10, 'test-jwt');
            await result.current.applyTranslationCache(email, '10', p, new AbortController().signal);
        });
        expect(result.current.translationSegments).toBeNull();
        expect(localStorage.getItem('translation_10')).toBeNull();

        // 2. Seed valid v2 cache; server returns 200 { cached: false } -> MUST clear and NOT resurrect
        writeLocalTranslationCache({
            emailId: 10,
            sourceIdentity: identity,
            targetLanguage: 'zh-CN',
            sourceHash: 'abc',
            segments: [{ original: 'Hello world', translated: '你好世界' }],
        });
        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
            new Response(JSON.stringify({ cached: false }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
        );
        await act(async () => {
            const p = fetchTranslationCacheResult(10, 'test-jwt');
            await result.current.applyTranslationCache(email, '10', p, new AbortController().signal);
        });
        expect(result.current.translationSegments).toBeNull();
        expect(localStorage.getItem('translation_10')).toBeNull();

        // 3. Seed valid v2 cache; server returns 403 -> MUST clear and NOT resurrect
        writeLocalTranslationCache({
            emailId: 10,
            sourceIdentity: identity,
            targetLanguage: 'zh-CN',
            sourceHash: 'abc',
            segments: [{ original: 'Hello world', translated: '你好世界' }],
        });
        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('Forbidden', { status: 403 }));
        await act(async () => {
            const p = fetchTranslationCacheResult(10, 'test-jwt');
            await result.current.applyTranslationCache(email, '10', p, new AbortController().signal);
        });
        expect(result.current.translationSegments).toBeNull();
        expect(localStorage.getItem('translation_10')).toBeNull();

        // 4. Seed valid v2 cache; server returns 500 -> allowed fallback ONLY when targetLanguage matches
        setLastKnownTargetLanguage('zh-CN');
        writeLocalTranslationCache({
            emailId: 10,
            sourceIdentity: identity,
            targetLanguage: 'zh-CN',
            sourceHash: 'abc',
            segments: [{ original: 'Hello world', translated: '你好世界' }],
        });
        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('Server Error', { status: 500 }));
        await act(async () => {
            const p = fetchTranslationCacheResult(10, 'test-jwt');
            await result.current.applyTranslationCache(email, '10', p, new AbortController().signal);
        });
        expect(result.current.translationSegments).toEqual([{ original: 'Hello world', translated: '你好世界' }]);

        // 5. After switching targetLanguage to 'en', a network error MUST NOT reuse the old 'zh-CN' local cache!
        setLastKnownTargetLanguage('en');
        const { result: switchedResult } = renderHook(() => useMailTranslation({ email, activeEmailIdRef: activeRef }));
        vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('Offline'));
        await act(async () => {
            const p = fetchTranslationCacheResult(10, 'test-jwt');
            await switchedResult.current.applyTranslationCache(email, '10', p, new AbortController().signal);
        });
        expect(switchedResult.current.translationSegments).toBeNull();
        expect(localStorage.getItem('translation_10')).toBeNull();
    });

    it('recreates a stale stored job at most once and surfaces error if still stale', async () => {
        const email = makeEmail(20, '<p>Need help</p>');
        const identity = computeSourceIdentity('Need help');
        writeStoredTranslationJob({ emailId: 20, jobId: 77, type: 'body', sourceIdentity: identity });

        let postCalls = 0;
        vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
            const url = String(input);
            if (url.includes('/api/translate/jobs/77')) {
                return new Response(JSON.stringify({ jobId: 77, emailId: 20, type: 'body', status: 'stale' }), { status: 200 });
            }
            if (url === '/api/translate/jobs' && init?.method === 'POST') {
                postCalls += 1;
                return new Response(JSON.stringify({ jobId: 88, status: 'queued' }), { status: 200 });
            }
            if (url.includes('/api/translate/jobs/88')) {
                // Still stale -> must NOT loop endlessly!
                return new Response(JSON.stringify({ jobId: 88, emailId: 20, type: 'body', status: 'stale' }), { status: 200 });
            }
            return new Response('{}', { status: 404 });
        });

        const activeRef = { current: 20 };
        const { result } = renderHook(() => useMailTranslation({ email, activeEmailIdRef: activeRef }));

        await act(async () => {
            await result.current.handleTranslate(false);
        });

        expect(postCalls).toBe(1);
        expect(result.current.translationError).toContain('失效');
        expect(localStorage.getItem('translation_job_20')).toBeNull();
    });

    it('resets segments and loading state cleanly on fast email switch (A -> B) when A resolves late', async () => {
        let resolveEmailA: ((resp: Response) => void) | null = null;
        vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
            const url = String(input);
            if (url.includes('/api/translate/cache/101')) {
                return new Promise<Response>((resolve) => {
                    resolveEmailA = resolve;
                });
            }
            if (url.includes('/api/translate/cache/202')) {
                return Promise.resolve(new Response(JSON.stringify({
                    cached: true,
                    translation: [{ original: 'Email B', translated: '邮件 B' }],
                    sourceText: 'Email B',
                    targetLanguage: 'zh-CN',
                    sourceHash: 'hash-b',
                }), { status: 200 }));
            }
            return Promise.resolve(new Response(JSON.stringify({ cached: false }), { status: 200 }));
        });

        const { result, rerender } = renderHook(
            ({ emailId, sourceText }) => useEmailTranslation({ emailId, sourceText }),
            { initialProps: { emailId: 101, sourceText: 'Email A' } },
        );

        // Start loading Email A (remains pending)
        act(() => {
            void result.current.loadCacheOnly();
        });
        expect(result.current.loading).toBe(true);

        // Immediately switch to Email B before Email A resolves
        rerender({ emailId: 202, sourceText: 'Email B' });
        expect(result.current.loading).toBe(false);
        expect(result.current.segments).toBeNull();

        // Load Email B
        await act(async () => {
            await result.current.loadCacheOnly();
        });
        expect(result.current.segments).toEqual([{ original: 'Email B', translated: '邮件 B' }]);
        expect(result.current.loading).toBe(false);

        // Late resolution of Email A must NOT overwrite Email B or touch loading state
        await act(async () => {
            resolveEmailA?.(new Response(JSON.stringify({
                cached: true,
                translation: [{ original: 'Email A', translated: '邮件 A' }],
                sourceText: 'Email A',
            }), { status: 200 }));
            await Promise.resolve();
        });

        await waitFor(() => {
            expect(result.current.segments).toEqual([{ original: 'Email B', translated: '邮件 B' }]);
            expect(result.current.loading).toBe(false);
        });
    });
});
