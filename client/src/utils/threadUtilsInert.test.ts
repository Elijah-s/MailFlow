// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { extractLatestVisibleBody, stripQuoteFromHtmlKeepMarkup } from './threadUtils';
import type { Email } from '../api/client';

function makeEmail(overrides: Partial<Email> = {}): Email {
    return {
        id: 1,
        messageId: '<test@mail>',
        accountId: 1,
        folder: 'INBOX',
        from: 'user@example.com',
        fromName: 'Test User',
        to: 'support@example.com',
        subject: 'Test Subject',
        body: 'Fallback body',
        htmlBody: overrides.htmlBody,
        preview: 'Test preview',
        receivedAt: '2026-05-01T12:00:00Z',
        isRead: false,
        hasAttachment: false,
        attachments: [],
        status: 'open',
        assignedTo: null,
        direction: 'incoming',
        ...overrides,
    };
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe('thread HTML preprocessing is inert', () => {
    it('strips quotes without creating elements in the live document', () => {
        const createElement = vi.spyOn(document, 'createElement');
        const html = '<div>Visible reply</div>'
            + '<div class="gmail_quote"><img src="https://tracker.example/pixel.png">'
            + '<blockquote>Quoted history</blockquote></div>';

        const result = stripQuoteFromHtmlKeepMarkup(html);

        expect(result).toContain('Visible reply');
        expect(result).not.toContain('Quoted history');
        expect(createElement).not.toHaveBeenCalled();
        expect(document.querySelector('img')).toBeNull();
    });

    it('extracts visible text from an image-bearing email without live elements', () => {
        const createElement = vi.spyOn(document, 'createElement');
        const html = '<div>Please help</div><img src="https://tracker.example/pixel.png">'
            + '<blockquote>Old message</blockquote>';

        const result = extractLatestVisibleBody(makeEmail({ htmlBody: html }));

        expect(result).toContain('Please help');
        expect(result).not.toContain('Old message');
        expect(createElement).not.toHaveBeenCalled();
        expect(document.querySelector('img')).toBeNull();
    });
});
