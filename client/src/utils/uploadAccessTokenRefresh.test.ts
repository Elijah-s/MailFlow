import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    startUploadAccessTokenRefresh,
    UPLOAD_ACCESS_TOKEN_REFRESH_MS,
} from './uploadAccessTokenRefresh';

afterEach(() => {
    vi.useRealTimers();
});

describe('upload access token refresh', () => {
    it('refreshes before five-minute scoped tokens expire and stops on cleanup', async () => {
        vi.useFakeTimers();
        const requestToken = vi.fn(async (filename: string) => `${filename}-${requestToken.mock.calls.length}`);
        const onTokens = vi.fn();

        const stop = startUploadAccessTokenRefresh({
            filenames: ['inline.png', 'report.pdf'],
            requestToken,
            onTokens,
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(requestToken).toHaveBeenCalledTimes(2);
        expect(onTokens).toHaveBeenLastCalledWith({
            'inline.png': 'inline.png-1',
            'report.pdf': 'report.pdf-2',
        });

        await vi.advanceTimersByTimeAsync(UPLOAD_ACCESS_TOKEN_REFRESH_MS);
        expect(requestToken).toHaveBeenCalledTimes(4);
        expect(onTokens).toHaveBeenLastCalledWith({
            'inline.png': 'inline.png-3',
            'report.pdf': 'report.pdf-4',
        });

        stop();
        await vi.advanceTimersByTimeAsync(UPLOAD_ACCESS_TOKEN_REFRESH_MS);
        expect(requestToken).toHaveBeenCalledTimes(4);
    });

    it('drops a failed resource instead of retaining its old token', async () => {
        const onTokens = vi.fn();
        const onError = vi.fn();
        const stop = startUploadAccessTokenRefresh({
            filenames: ['ok.png', 'denied.png'],
            requestToken: async filename => {
                if (filename === 'denied.png') throw new Error('denied');
                return 'fresh-token';
            },
            onTokens,
            onError,
            refreshMs: 60_000,
        });

        await vi.waitFor(() => expect(onTokens).toHaveBeenCalled());
        expect(onTokens).toHaveBeenCalledWith({ 'ok.png': 'fresh-token' });
        expect(onError).toHaveBeenCalledWith('denied.png', expect.any(Error));
        stop();
    });

    it('keeps the next refresh on the fixed cadence when a request is slow', async () => {
        vi.useFakeTimers();
        const requestToken = vi.fn((filename: string) => new Promise<string>(resolve => {
            setTimeout(() => resolve(`${filename}-${requestToken.mock.calls.length}`), 20);
        }));
        const onTokens = vi.fn();

        const stop = startUploadAccessTokenRefresh({
            filenames: ['slow.png'],
            requestToken,
            onTokens,
            refreshMs: 100,
            requestTimeoutMs: 50,
        });

        await vi.advanceTimersByTimeAsync(20);
        expect(onTokens).toHaveBeenCalledWith({ 'slow.png': 'slow.png-1' });

        await vi.advanceTimersByTimeAsync(80);
        expect(requestToken).toHaveBeenCalledTimes(2);
        stop();
    });

    it('times out a hanging request without blocking later refreshes', async () => {
        vi.useFakeTimers();
        const requestToken = vi.fn((_filename: string, signal: AbortSignal) => new Promise<string>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        }));
        const onTokens = vi.fn();
        const onError = vi.fn();

        const stop = startUploadAccessTokenRefresh({
            filenames: ['hanging.png'],
            requestToken,
            onTokens,
            onError,
            refreshMs: 100,
            requestTimeoutMs: 30,
        });

        await vi.advanceTimersByTimeAsync(30);
        expect(onTokens).toHaveBeenLastCalledWith({});
        expect(onError).toHaveBeenCalledWith('hanging.png', expect.objectContaining({ name: 'AbortError' }));

        await vi.advanceTimersByTimeAsync(70);
        expect(requestToken).toHaveBeenCalledTimes(2);
        stop();
    });

    it('aborts in-flight requests and ignores their results after cleanup', async () => {
        vi.useFakeTimers();
        let requestSignal: AbortSignal | undefined;
        const requestToken = vi.fn((_filename: string, signal: AbortSignal) => {
            requestSignal = signal;
            return new Promise<string>((resolve, reject) => {
                const timeout = setTimeout(() => resolve('late-token'), 50);
                signal.addEventListener('abort', () => {
                    clearTimeout(timeout);
                    reject(new DOMException('Aborted', 'AbortError'));
                }, { once: true });
            });
        });
        const onTokens = vi.fn();
        const onError = vi.fn();

        const stop = startUploadAccessTokenRefresh({
            filenames: ['inline.png'],
            requestToken,
            onTokens,
            onError,
            refreshMs: 100,
            requestTimeoutMs: 80,
        });
        await vi.advanceTimersByTimeAsync(0);

        stop();
        expect(requestSignal?.aborted).toBe(true);
        await vi.advanceTimersByTimeAsync(100);
        expect(onTokens).not.toHaveBeenCalled();
        expect(onError).not.toHaveBeenCalled();
        expect(requestToken).toHaveBeenCalledTimes(1);
    });
});
