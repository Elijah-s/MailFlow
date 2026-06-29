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
    };
}

describe('getMailRowTags', () => {
    it('shows business-line tag in my tasks', () => {
        const tags = getMailRowTags(
            makeEmail({ MailAccount: { email: 'support@example-c.test', externalCode: 'ACCOUNT_C' } }),
            { isMyTasks: true }
        );

        expect(tags).toContainEqual({ key: 'business-line', label: 'Account C', className: 'tag-business-line' });
    });

    it('does not show business-line tag in search mode even from my tasks', () => {
        const tags = getMailRowTags(
            makeEmail({ MailAccount: { email: 'support@example-c.test', externalCode: 'ACCOUNT_C' } }),
            { isMyTasks: true, isSearchMode: true }
        );

        expect(tags.some(tag => tag.key === 'business-line')).toBe(false);
        expect(tags).toContainEqual({ key: 'folder', label: '收件', className: 'tag-folder' });
    });

    it('does not show business-line tag in normal mailbox lists', () => {
        const tags = getMailRowTags(
            makeEmail({ MailAccount: { email: 'contact@example.com', externalCode: 'ACCOUNT_A' } }),
            {}
        );

        expect(tags.some(tag => tag.key === 'business-line')).toBe(false);
    });
});
