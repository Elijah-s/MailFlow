// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import { AuthorizationProvider, hasKnowledgeChatPermission, hasReplySuggestionPermission, type CurrentUser, type PermissionKey } from '../auth/authorization';
import type { Email } from '../api/client';
import { MailDetailHeader } from './mailDetail/MailDetailHeader';
import Shell from './Shell';

vi.mock('./MailList', () => ({
    default: () => <div data-testid="mail-list" />,
}));

vi.mock('./RichReplyEditor', () => ({
    default: () => <div data-testid="rich-reply-editor" />,
}));

vi.mock('./AnnouncementModal', () => ({
    AnnouncementModal: () => null,
}));

vi.mock('./ProfileSettings', () => ({
    default: () => null,
}));

vi.mock('./MailDetail', () => ({
    default: () => <div data-testid="mail-detail" />,
}));

vi.mock('./AiReplyConsole', () => ({
    default: () => <div data-testid="ai-reply-console">AI 回复控制台</div>,
}));

vi.mock('./Dashboard', () => ({
    default: () => <div data-testid="dashboard" />,
}));

vi.mock('./AIConfig', () => ({
    default: () => <div data-testid="ai-config" />,
}));

vi.mock('./MailConfig', () => ({
    default: () => <div data-testid="mail-config" />,
}));

vi.mock('./BotNotificationConfig', () => ({
    default: () => <div data-testid="bot-notification-config">机器人通知配置</div>,
}));

vi.mock('./ReplyAudit', () => ({
    default: () => <div data-testid="reply-audit" />,
}));

vi.mock('./ReplyFaqConfig', () => ({
    default: () => <div data-testid="reply-faq-config" />,
}));

vi.mock('./UserManagement', () => ({
    default: () => <div data-testid="user-management" />,
}));

function jsonResponse(body: unknown) {
    return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
    });
}

function authUser(
    effectivePermissionKeys: PermissionKey[],
    groupKind: 'customer_service' | 'support' | 'operations' = 'customer_service'
): CurrentUser {
    return {
        id: 1,
        username: 'agent',
        displayName: 'Agent',
        role: 'agent',
        department: groupKind === 'customer_service' ? 'agent' : groupKind,
        avatar: null,
        authorization: {
            state: 'ready',
            isRoot: false,
            group: {
                id: groupKind,
                key: groupKind,
                kind: groupKind,
                name: groupKind === 'customer_service' ? '客服组' : (groupKind === 'support' ? '支持组' : '运营组'),
            },
            position: groupKind === 'customer_service' ? 'member' : null,
            effectivePermissionKeys,
            sources: [],
            authorizationVersion: '1',
        },
    };
}

function renderShell(user: CurrentUser) {
    return render(
        <AuthorizationProvider initialUser={user}>
            <Shell onLogout={async () => undefined} />
        </AuthorizationProvider>
    );
}

beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('token', 'test-token');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith('/api/accounts')) return jsonResponse([]);
        if (url.startsWith('/api/agents')) return jsonResponse([]);
        if (url.startsWith('/api/announcement')) {
            return jsonResponse({ enabled: false, sections: [] });
        }
        return jsonResponse({});
    }));
});

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
});

describe('AI reply visibility rules', () => {
    it('shows the AI 回复 entry only to root users with knowledge configuration', async () => {
        const nonRoot = authUser(['email:view', 'knowledge:config:manage']);
        const { rerender } = renderShell(nonRoot);

        expect(screen.queryByTitle('AI 回复')).toBeNull();
        expect(screen.queryByTitle('自动回复')).toBeNull();

        const root = { ...nonRoot, authorization: { ...nonRoot.authorization, isRoot: true } };
        rerender(
            <AuthorizationProvider key="with-ai-reply" initialUser={root}>
                <Shell onLogout={async () => undefined} />
            </AuthorizationProvider>
        );

        expect(screen.getByTitle('AI 回复')).toBeTruthy();
        fireEvent.click(screen.getByTitle('AI 回复'));
        expect(await screen.findByTestId('ai-reply-console')).toBeTruthy();
    });

    it('hides the AI 建议 button from non-root users while keeping the 知识库 icon visible', () => {
        const agent = authUser(['email:view', 'knowledge:chat:use']);
        const root = { ...agent, authorization: { ...agent.authorization, isRoot: true } };
        const rootWithoutKnowledgeChat = { ...authUser(['email:view']), authorization: { ...authUser(['email:view']).authorization, isRoot: true } };
        expect(hasKnowledgeChatPermission(agent)).toBe(true);
        expect(hasReplySuggestionPermission(agent)).toBe(false);
        expect(hasKnowledgeChatPermission(root)).toBe(true);
        expect(hasReplySuggestionPermission(root)).toBe(true);
        expect(hasReplySuggestionPermission(rootWithoutKnowledgeChat)).toBe(false);

        const email: Email = {
            id: 42,
            messageId: '<msg-42@example.com>',
            accountId: 1,
            subject: 'Need help',
            from: 'customer@example.com',
            fromName: 'Customer',
            to: 'support@example.com',
            body: 'Hello',
            preview: 'Hello',
            receivedAt: '2026-12-23T00:00:00.000Z',
            folder: 'INBOX',
            direction: 'incoming',
            isRead: true,
            status: 'pending',
            handlingStatus: 'open',
            category: 'support',
            hasAttachment: false,
            attachments: [],
            assignedTo: null,
        };
        const headerProps = {
            email,
            categories: [],
            translatedSubject: null,
            onClose: () => undefined,
            handleCategoryChange: async () => undefined,
            handleStatusChange: async () => undefined,
            handleOpenSubmitConfirm: () => undefined,
            actionLoading: null,
            handleQuickClose: async () => undefined,
            handleMoveFolder: async () => undefined,
            canAssign: false,
            setShowAssignModal: () => undefined,
            moreMenuRef: { current: null },
            copyEmailToClipboard: () => undefined,
            senderCopyValue: email.from,
            senderDisplay: email.from,
            recipientCopyValue: email.to,
            recipientDisplay: email.to,
            notesBtnRef: { current: null },
            handleStartEditNotes: () => undefined,
            senderNoteLoading: false,
            notesPreview: '',
            notesHasContent: false,
            notesPopover: null,
            visibleSameSenderEmails: [],
            sameSenderBtnRef: { current: null },
            sameSenderPopoverOpen: false,
            setSameSenderPopoverOpen: () => undefined,
            sameSenderPopoverRef: { current: null },
            openLocalReply: () => undefined,
            suggestionShownFor: null,
            suggestionAvailability: null,
            setSuggestionShownFor: () => undefined,
            onShowLocalKnowledge: () => undefined,
            setShowForwardEditor: () => undefined,
            showMoreMenu: false,
            setShowMoreMenu: () => undefined,
            handleMarkRead: async () => undefined,
            handleMarkAllRead: async () => undefined,
        };

        const { rerender } = render(
            <MailDetailHeader
                {...headerProps}
                canUseKnowledge={hasKnowledgeChatPermission(agent)}
                canUseReplySuggestions={hasReplySuggestionPermission(agent)}
            />
        );
        expect(screen.getByTitle('知识库')).toBeTruthy();
        expect(screen.queryByRole('button', { name: /AI 建议/ })).toBeNull();

        rerender(
            <MailDetailHeader
                {...headerProps}
                canUseKnowledge={hasKnowledgeChatPermission(root)}
                canUseReplySuggestions={hasReplySuggestionPermission(root)}
            />
        );
        expect(screen.getByTitle('知识库')).toBeTruthy();
        expect(screen.getByRole('button', { name: /AI 建议/ })).toBeTruthy();
    });
});

describe('Bot notification visibility rules', () => {
    it('shows the bot notification entry only with notification:manage', () => {
        const { rerender } = renderShell(authUser(['email:view', 'mail-account:manage']));

        expect(screen.queryByTitle('机器人通知')).toBeNull();

        rerender(
            <AuthorizationProvider key="with-bot-notification" initialUser={authUser(['email:view', 'mail-account:manage', 'notification:manage'])}>
                <Shell onLogout={async () => undefined} />
            </AuthorizationProvider>
        );

        expect(screen.getByTitle('系统设置')).toBeTruthy();
        expect(screen.getByTitle('机器人通知')).toBeTruthy();
        const navButtons = screen.getAllByRole('button');
        expect(navButtons.indexOf(screen.getByTitle('机器人通知'))).toBeGreaterThan(navButtons.indexOf(screen.getByTitle('系统设置')));
    });

    it('restores the bot notification module from localStorage only when authorized', async () => {
        localStorage.setItem('activeModule', 'botNotification');

        const firstView = renderShell(authUser(['email:view']));
        expect(screen.queryByTestId('bot-notification-config')).toBeNull();
        firstView.unmount();

        localStorage.setItem('activeModule', 'botNotification');
        render(
            <AuthorizationProvider key="with-bot-notification-restore" initialUser={authUser(['email:view', 'notification:manage'])}>
                <Shell onLogout={async () => undefined} />
            </AuthorizationProvider>
        );

        expect(await screen.findByTestId('bot-notification-config')).toBeTruthy();
    });
});

describe('My Work queue visibility rules', () => {
    it('keeps 我的工作 visible when customer-service users receive additional support permissions', () => {
        renderShell(authUser(['email:view', 'email:assign', 'quality-review:manage']));

        expect(screen.getByText('我的工作')).toBeTruthy();
        expect(screen.getByRole('button', { name: '待处理' })).toBeTruthy();
        expect(screen.getByRole('button', { name: '已处理' })).toBeTruthy();
    });

    it('shows 我的工作 for support primary group users with email:view and hides it for operations', () => {
        const supportView = renderShell(authUser(['email:view', 'email:assign'], 'support'));
        expect(screen.getByText('我的工作')).toBeTruthy();
        expect(screen.getByRole('button', { name: '待处理' })).toBeTruthy();
        expect(screen.getByRole('button', { name: '已处理' })).toBeTruthy();
        supportView.unmount();

        renderShell(authUser(['email:view'], 'operations'));
        expect(screen.queryByText('我的工作')).toBeNull();
        expect(screen.queryByRole('button', { name: '待处理' })).toBeNull();
        expect(screen.queryByRole('button', { name: '已处理' })).toBeNull();
    });
});
