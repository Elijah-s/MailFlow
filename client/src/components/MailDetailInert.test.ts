import { describe, expect, it } from 'vitest';
import mailDetailSource from './MailDetail.tsx?raw';
import bodyAndAttachmentsSource from './mailDetail/useMailBodyAndAttachments.ts?raw';
import attachmentCardSource from './mailDetail/MailDetailAttachmentCard.tsx?raw';
import translationHookSource from './mailDetail/useMailTranslation.ts?raw';

const allMailDetailSources = [
    mailDetailSource,
    bodyAndAttachmentsSource,
    attachmentCardSource,
    translationHookSource,
].join('\n');

describe('MailDetail security and lifecycle invariants', () => {
    it('does not parse untrusted HTML with live-DOM div.innerHTML', () => {
        expect(allMailDetailSources).not.toContain("document.createElement('div')");
        expect(allMailDetailSources).not.toContain('.innerHTML =');
        expect(bodyAndAttachmentsSource).toContain('extractInertTextFromHtml(');
    });

    it('validates attachment URLs and enforces noopener noreferrer', () => {
        expect(attachmentCardSource).toContain('/^(?:\\/(?!\\/)|https?:\\/\\/)/i');
        expect(attachmentCardSource).toContain('rel="noopener noreferrer"');
        expect(allMailDetailSources).not.toContain('rel="noreferrer"');
    });

    it('tracks translation polling with an AbortController instead of a constant cancelled flag', () => {
        expect(allMailDetailSources).not.toContain('const cancelled = false;');
        expect(translationHookSource).toContain('translateAbortRef');
        expect(mailDetailSource).toContain('activeEmailIdRef');
    });
});
