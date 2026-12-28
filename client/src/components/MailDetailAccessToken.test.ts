// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import mailDetailSource from './MailDetail.tsx?raw';
import bodyAndAttachmentsSource from './mailDetail/useMailBodyAndAttachments.ts?raw';
import attachmentCardSource from './mailDetail/MailDetailAttachmentCard.tsx?raw';
import { getUploadFilename, rewriteUploadUrl } from '../utils/uploadUrl';

const allMailDetailSources = [mailDetailSource, bodyAndAttachmentsSource, attachmentCardSource].join('\n');

describe('MailDetail upload access tokens', () => {
    it('requests a resource-scoped token and writes it only as access_token', () => {
        expect(bodyAndAttachmentsSource).toContain('`/api/uploads/${encodeURIComponent(filename)}/access-token`');
        expect(bodyAndAttachmentsSource).toContain('rewriteUploadUrlsInHtml(clean, uploadAccessTokens)');
        expect(attachmentCardSource).toMatch(/rewriteUploadUrl\(\s*urlBase,\s*uploadAccessTokens/);
    });

    it('rewrites absolute same-origin uploads and removes a legacy primary JWT', () => {
        const rawUrl = `${window.location.origin}/api/uploads/inline.png?token=legacy-primary-jwt#preview`;

        expect(getUploadFilename(rawUrl)).toBe('inline.png');
        expect(rewriteUploadUrl(rawUrl, { 'inline.png': 'scoped-token' }, true)).toBe(
            '/api/uploads/inline.png?access_token=scoped-token&disposition=inline#preview'
        );
    });

    it('does not rewrite absolute cross-origin resources', () => {
        const rawUrl = 'https://cdn.example.test/api/uploads/inline.png?token=external-value';

        expect(getUploadFilename(rawUrl)).toBeNull();
        expect(rewriteUploadUrl(rawUrl, { 'inline.png': 'scoped-token' })).toBe(rawUrl);
    });

    it('does not retain the previous main JWT URL injection helper', () => {
        expect(allMailDetailSources).not.toContain('injectTokenIntoUploadUrls');
        expect(allMailDetailSources).not.toContain("searchParams.set('token', token)");
    });
});
