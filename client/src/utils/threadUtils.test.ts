// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { Email } from '../api/client';
import { getLatestIncomingEmail, extractLatestVisibleBody } from './threadUtils';

function makeEmail(overrides: Partial<Email> = {}): Email {
    return {
        id: overrides.id ?? 1,
        messageId: overrides.messageId ?? '<test@mail>',
        accountId: overrides.accountId ?? 1,
        folder: overrides.folder ?? 'INBOX',
        from: overrides.from ?? 'user@example.com',
        fromName: overrides.fromName ?? 'Test User',
        to: overrides.to ?? 'support@example.com',
        subject: overrides.subject ?? 'Test Subject',
        body: overrides.body ?? 'Test body',
        htmlBody: overrides.htmlBody,
        preview: overrides.preview ?? 'Test preview',
        receivedAt: overrides.receivedAt ?? '2026-05-01T12:00:00Z',
        isRead: overrides.isRead ?? false,
        hasAttachment: overrides.hasAttachment ?? false,
        attachments: overrides.attachments ?? [],
        status: overrides.status ?? 'open',
        assignedTo: overrides.assignedTo ?? null,
        direction: overrides.direction,
    };
}

// ============================================================
// getLatestIncomingEmail
// ============================================================

describe('getLatestIncomingEmail', () => {
    it('returns null for empty array', () => {
        expect(getLatestIncomingEmail([])).toBeNull();
    });

    it('returns null when no incoming emails exist', () => {
        const emails = [
            makeEmail({ id: 1, direction: 'outgoing', receivedAt: '2026-05-01T12:00:00Z' }),
        ];
        expect(getLatestIncomingEmail(emails)).toBeNull();
    });

    it('returns the only incoming email', () => {
        const incoming = makeEmail({ id: 1, direction: 'incoming', receivedAt: '2026-05-01T12:00:00Z' });
        expect(getLatestIncomingEmail([incoming])).toBe(incoming);
    });

    it('returns the most recent incoming by receivedAt', () => {
        const older = makeEmail({ id: 1, direction: 'incoming', receivedAt: '2026-05-01T10:00:00Z' });
        const newer = makeEmail({ id: 2, direction: 'incoming', receivedAt: '2026-05-02T14:00:00Z' });
        expect(getLatestIncomingEmail([older, newer])).toBe(newer);
    });

    it('prefers currentEmailId when it is incoming', () => {
        const first = makeEmail({ id: 1, direction: 'incoming', receivedAt: '2026-05-01T10:00:00Z' });
        const current = makeEmail({ id: 2, direction: 'incoming', receivedAt: '2026-05-01T09:00:00Z' });
        expect(getLatestIncomingEmail([first, current], 2)).toBe(current);
    });

    it('falls back to latest incoming when currentEmailId is outgoing', () => {
        const incoming = makeEmail({ id: 1, direction: 'incoming', receivedAt: '2026-05-02T12:00:00Z' });
        const outgoing = makeEmail({ id: 2, direction: 'outgoing', receivedAt: '2026-05-03T12:00:00Z' });
        expect(getLatestIncomingEmail([incoming, outgoing], 2)).toBe(incoming);
    });
});

// ============================================================
// extractLatestVisibleBody — plain text
// ============================================================

describe('extractLatestVisibleBody — plain text', () => {
    it('returns the plain body when no quote markers exist', () => {
        const email = makeEmail({ body: 'Hello, please help me.' });
        expect(extractLatestVisibleBody(email)).toBe('Hello, please help me.');
    });

    it('cuts at "On ... wrote:" marker', () => {
        const email = makeEmail({
            body: 'Cancel my subscription please.\n\nOn Wed, May 5, 2026 at 10:00 AM Support <support@example.com> wrote:\n> Sure, let me help you.',
        });
        const result = extractLatestVisibleBody(email);
        expect(result).toContain('Cancel my subscription please');
        expect(result).not.toContain('Sure, let me help you');
    });

    it('cuts at "-----Original Message-----" marker', () => {
        const email = makeEmail({
            body: 'I need a refund.\n\n-----Original Message-----\nFrom: Support\nSent: Monday\n\nPrevious text here.',
        });
        const result = extractLatestVisibleBody(email);
        expect(result).toContain('I need a refund');
        expect(result).not.toContain('Previous text here');
    });

    it('cuts at Chinese "原始邮件" marker', () => {
        const email = makeEmail({
            body: '请退款。\n\n-----原始邮件-----\n发件人: Support\n\n历史内容。',
        });
        const result = extractLatestVisibleBody(email);
        expect(result).toContain('请退款');
        expect(result).not.toContain('历史内容');
    });

    it('cuts at "From:" line after blank line (forward header)', () => {
        const email = makeEmail({
            body: 'Here is the info.\n\nFrom: Other Person <other@example.com>\nSent: Friday\nTo: support@example.com\nSubject: Fwd: Something',
        });
        const result = extractLatestVisibleBody(email);
        expect(result).toContain('Here is the info');
        expect(result).not.toContain('Other Person');
    });
});

// ============================================================
// extractLatestVisibleBody — HTML
// ============================================================

describe('extractLatestVisibleBody — HTML', () => {
    it('strips blockquote and returns visible text', () => {
        const email = makeEmail({
            htmlBody: '<div>Cancel my subscription please.</div><blockquote>Old message here</blockquote>',
            body: 'Cancel my subscription please.\n\nOld message here',
        });
        const result = extractLatestVisibleBody(email);
        expect(result).toContain('Cancel my subscription please');
        expect(result).not.toContain('Old message here');
    });

    it('strips gmail_quote div', () => {
        const email = makeEmail({
            htmlBody: '<div>Hello world</div><div class="gmail_quote">On Mon, ...</div>',
            body: 'Hello world\n\nOn Mon, ...',
        });
        const result = extractLatestVisibleBody(email);
        expect(result).toContain('Hello world');
        expect(result).not.toContain('On Mon');
    });

    it('falls back to plain body when HTML extraction is empty', () => {
        const email = makeEmail({
            htmlBody: '<div></div>',
            body: 'Fallback text',
        });
        const result = extractLatestVisibleBody(email);
        expect(result).toBe('Fallback text');
    });
});
