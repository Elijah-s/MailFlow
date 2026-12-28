// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
    extractMailInlineRefId,
    hasMailInlineImages,
    rewriteMailInlineImagesInHtml,
    startInlineImageTokenRefresh,
} from './inlineImageUrl';
import { getUploadFilename } from './uploadUrl';
import { analyzeVisibleHtmlContent } from './sanitizeHtml';
import { unwrapProxiedRemoteImages } from './forwardContent';

const SAMPLE_REF = '11111111-2222-4333-8444-555555555555';

describe('inlineImageUrl utilities', () => {
    it('isolates /api/uploads/mail-inline/<uuid> from flat getUploadFilename', () => {
        const url = `/api/uploads/mail-inline/${SAMPLE_REF}`;
        expect(extractMailInlineRefId(url)).toBe(SAMPLE_REF);
        expect(getUploadFilename(url)).toBeNull();
        expect(getUploadFilename('/api/uploads/regular-photo.png')).toBe('regular-photo.png');
    });

    it('defers network fetches with data-inline-pending when token is null and attaches token when ready', () => {
        const html = `<p>Screenshot</p><img src="/api/uploads/mail-inline/${SAMPLE_REF}" alt="shot">`;
        expect(hasMailInlineImages(html)).toBe(true);

        const pending = rewriteMailInlineImagesInHtml(html, null);
        expect(pending).not.toContain('src=');
        expect(pending).toContain('data-inline-pending="1"');
        // analyzeVisibleHtmlContent still counts pending inline image so body isn't treated as empty
        expect(analyzeVisibleHtmlContent(pending).visibleImageCount).toBe(1);

        const ready = rewriteMailInlineImagesInHtml(html, 'tok-abc');
        expect(ready).toContain(`src="/api/uploads/mail-inline/${SAMPLE_REF}?access_token=tok-abc"`);
        expect(ready).not.toContain('data-inline-pending');

        // unwrapProxiedRemoteImages strips access_token and data-inline-pending cleanly
        expect(unwrapProxiedRemoteImages(ready)).toContain(`src="/api/uploads/mail-inline/${SAMPLE_REF}"`);
        expect(unwrapProxiedRemoteImages(ready)).not.toContain('tok-abc');
    });

    it('coalesces per-email inline token refresh to a single in-flight request and aborts on cleanup', async () => {
        const deferred: { resolve?: (token: string) => void } = {};
        let aborted = false;
        const requestToken = vi.fn((_emailId: number, signal: AbortSignal) => {
            signal.addEventListener('abort', () => { aborted = true; });
            return new Promise<string>((resolve) => { deferred.resolve = resolve; });
        });
        const onToken = vi.fn();
        const onError = vi.fn();

        const stop = startInlineImageTokenRefresh({
            emailId: 42,
            requestToken,
            onToken,
            onError,
            refreshIntervalMs: 60_000,
        });

        expect(requestToken).toHaveBeenCalledTimes(1);
        deferred.resolve?.('fresh-token-1');
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(onToken).toHaveBeenCalledWith('fresh-token-1');
        expect(onError).not.toHaveBeenCalled();

        stop();
        expect(aborted).toBe(false);

        // Calling stop() while request is still in-flight aborts the AbortController
        let inFlightAborted = false;
        const stopInFlight = startInlineImageTokenRefresh({
            emailId: 43,
            requestToken: (_id, signal) => new Promise<string>(() => {
                signal.addEventListener('abort', () => { inFlightAborted = true; });
            }),
            onToken: vi.fn(),
            onError: vi.fn(),
            refreshIntervalMs: 60_000,
        });
        stopInFlight();
        expect(inFlightAborted).toBe(true);
    });
});
