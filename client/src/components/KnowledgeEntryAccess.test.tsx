// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api/client';
import type { Email } from '../api/client';
import type { CurrentUser, PermissionKey } from '../auth/authorization';
import MailDetail from './MailDetail';

const keys: PermissionKey[] = ['email:view', 'knowledge:chat:use', 'knowledge:config:manage'];
function configurationUser(permissionKeys: PermissionKey[] = [], isRoot = true, features?: CurrentUser['features']): CurrentUser {
    return {
        id: 1,
        username: 'root-fixture',
        displayName: 'Fixture administrator',
        role: 'superadmin',
        authorization: {
            state: 'ready',
            isRoot,
            group: null,
            position: null,
            effectivePermissionKeys: permissionKeys,
            sources: [],
            authorizationVersion: '9007199254740993',
        },
        ...(features ? { features } : {}),
    };
}
const fixtureEmail: Email = {
    id: 101,
    messageId: 'synthetic-101',
    accountId: 21,
    folder: 'INBOX',
    from: 'customer@example.invalid',
    fromName: 'Synthetic customer',
    to: 'support@example.invalid',
    subject: '合成退款问题',
    body: '合成问题',
    preview: '合成问题',
    receivedAt: '2026-09-30T00:00:00.000Z',
    isRead: true,
    hasAttachment: false,
    attachments: [],
    status: 'open',
    assignedTo: null,
    MailAccount: { email: 'support@example.invalid', externalCode: 'SYNTHETIC' },
};
function user(root = true): CurrentUser { return configurationUser(keys, root); }
beforeEach(() => {
    localStorage.clear();
    vi.spyOn(api, 'getEmail').mockResolvedValue(fixtureEmail);
    vi.spyOn(api, 'getEmailThread').mockResolvedValue({ emailId: 101, results: [], count: 0 });
    vi.spyOn(api, 'getSameSenderEmails').mockResolvedValue({ emails: [], count: 0 });
    vi.spyOn(api, 'getSenderNote').mockResolvedValue({
        emailId: 101,
        accountId: 21,
        customerEmail: fixtureEmail.from,
        disabledReason: null,
        senderNote: null,
        historicalNotes: [],
        hasMoreHistoricalNotes: false,
    });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async input => {
        const path = String(input);
        if (path === '/api/categories') return new Response('[]');
        if (path === '/api/translate/cache/101') return new Response('{"cached":false}');
        throw new Error(`Unexpected visibility-test request: ${path}`);
    }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); });

describe('knowledge administrator entries', () => {
    it('shows the mail icon for the chat permission, opens its current mail, and removes it on downgrade', async () => {
        const open = vi.fn();
        const tree = (value: CurrentUser) => <MailDetail emailId="101" onClose={() => {}} user={value} onOpenKnowledge={open} />;
        const rendered = render(tree(user()));
        fireEvent.click(await screen.findByRole('button', { name: '知识库' }));
        expect(open).toHaveBeenCalledWith(fixtureEmail);
        rendered.rerender(tree(configurationUser(['email:view'], false)));
        expect(screen.queryByRole('button', { name: '知识库' })).toBeNull();
        rendered.rerender(tree(user()));
        expect(screen.getByRole('button', { name: '知识库' })).toBeTruthy();
    });
    it('hides the knowledge entry when KNOWLEDGE_ENABLED is false even for root', async () => {
        render(
            <MailDetail
                emailId="101"
                onClose={() => {}}
                user={configurationUser(keys, true, { knowledgeEnabled: false, aiReplySuggestionsEnabled: false, botNotificationEnabled: false })}
            />
        );
        await screen.findByText(fixtureEmail.subject);
        expect(screen.queryByRole('button', { name: '知识库' })).toBeNull();
    });
    it('shows the mail icon for a group leader with the chat permission', async () => {
        const value = user(false);
        value.authorization.group = { id: '31', key: 'customer_service', kind: 'customer_service', name: '客服组' };
        value.authorization.position = 'leader';
        render(<MailDetail emailId="101" onClose={() => {}} user={value} />);
        await screen.findByText(fixtureEmail.subject);
        expect(screen.getByRole('button', { name: '知识库' })).toBeTruthy();
    });
    it('hides the mail icon without the chat permission even for root', async () => {
        render(<MailDetail emailId="101" onClose={() => {}} user={configurationUser([], true)} />);
        await screen.findByText(fixtureEmail.subject);
        expect(screen.queryByRole('button', { name: '知识库' })).toBeNull();
    });
    it('loads the reply editor on demand behind a lightweight placeholder', async () => {
        render(<MailDetail emailId="101" onClose={() => {}} user={user()} />);
        fireEvent.click(await screen.findByRole('button', { name: '回复' }));
        expect(screen.getByText('编辑器加载中…')).toBeTruthy();
        expect(await screen.findByRole('heading', { name: '回复邮件' })).toBeTruthy();
    });
});
