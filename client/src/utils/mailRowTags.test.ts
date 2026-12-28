import { describe, expect, it } from 'vitest';
import type { Email } from '../api/client';

import { getMailRowTags } from './mailRowTags';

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
        preview: overrides.preview ?? 'Test preview',
        receivedAt: overrides.receivedAt ?? '2026-06-15T12:00:00Z',
        isRead: overrides.isRead ?? false,
        hasAttachment: overrides.hasAttachment ?? false,
        attachments: overrides.attachments ?? [],
        status: overrides.status ?? 'assigned',
        assignedTo: overrides.assignedTo ?? 1,
        MailAccount: overrides.MailAccount,
        notes: overrides.notes,
        disputeInfo: overrides.disputeInfo,
    };
}

describe('getMailRowTags', () => {
    it('ignores whitespace-only notes', () => {
        expect(getMailRowTags(makeEmail({ notes: '  ' })).some(tag => tag.key === 'notes')).toBe(false);
    });

    it('shows business-line tag in my tasks', () => {
        const tags = getMailRowTags(
            makeEmail({ MailAccount: { email: 'support@beta.example.com', externalCode: 'BETA' } }),
            { isMyTasks: true }
        );

        expect(tags).toContainEqual({ key: 'business-line', label: 'BETA', className: 'tag-business-line' });
    });

    it('does not show business-line tag in search mode even from my tasks', () => {
        const tags = getMailRowTags(
            makeEmail({ MailAccount: { email: 'support@beta.example.com', externalCode: 'BETA' } }),
            { isMyTasks: true, isSearchMode: true }
        );

        expect(tags.some(tag => tag.key === 'business-line')).toBe(false);
        expect(tags).toContainEqual({ key: 'folder', label: '收件', className: 'tag-folder' });
    });

    it('does not show business-line tag in normal mailbox lists', () => {
        const tags = getMailRowTags(
            makeEmail({ MailAccount: { email: 'contact@alpha.example.com', externalCode: 'ALPHA' } }),
            {}
        );

        expect(tags.some(tag => tag.key === 'business-line')).toBe(false);
    });

    it('uses lightweight summary flags for notes and disputes', () => {
        const tags = getMailRowTags({
            id: 1,
            accountId: 1,
            folder: 'INBOX',
            from: 'user@example.com',
            fromName: 'Test User',
            subject: 'Test Subject',
            receivedAt: '2026-06-15T12:00:00Z',
            isRead: false,
            hasAttachment: false,
            hasNotes: true,
            hasDispute: true,
        }, { isSearchMode: true });

        expect(tags).toContainEqual({ key: 'notes', label: '备注', className: 'tag-notes' });
        expect(tags).toContainEqual({ key: 'dispute', label: '争议', className: 'tag-dispute' });
    });

    it('keeps full email note and dispute compatibility', () => {
        const tags = getMailRowTags(makeEmail({
            notes: 'Existing note',
            disputeInfo: { hasDispute: true },
        }));

        expect(tags.some(tag => tag.key === 'notes')).toBe(true);
        expect(tags.some(tag => tag.key === 'dispute')).toBe(true);
    });
});
