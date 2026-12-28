// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthorizationProvider, type CurrentUser, type PermissionKey } from '../auth/authorization';
import type { SearchParams, SearchResult } from '../api/client';
import Shell from './Shell';

const apiMock = vi.hoisted(() => ({
    getAccounts: vi.fn(),
    getAgents: vi.fn(),
    getHandlers: vi.fn(),
    searchEmails: vi.fn(),
}));

vi.mock('../api/client', () => ({ api: apiMock }));

vi.mock('./MailList', () => ({
    default: ({
        currentUserId, listPatchRef,
        accountId,
        folder,
        isMyTasks,
        isMyProcessed,
        searchResults,
    }: {
        currentUserId?: number;
        listPatchRef?: { current: unknown };
        accountId?: number;
        folder?: string;
        isMyTasks?: boolean;
        isMyProcessed?: boolean;
        searchResults?: SearchResult | null;
    }) => (
        <div
            data-testid="mail-list"
            data-owner={listPatchRef ? currentUserId : undefined}
            data-account-id={accountId ?? ''}
            data-folder={folder ?? ''}
            data-my-tasks={String(Boolean(isMyTasks))}
            data-my-processed={String(Boolean(isMyProcessed))}
            data-search-count={searchResults ? String(searchResults.count) : ''}
        />
    ),
}));

vi.mock('./DateRangePicker', () => ({
    default: ({
        startDate,
        endDate,
        onChange,
    }: {
        startDate: string;
        endDate: string;
        onChange: (start: string, end: string) => void;
    }) => (
        <div data-testid="date-range-picker" data-start={startDate} data-end={endDate}>
            <button type="button" onClick={() => onChange('2025-11-01', '2026-01-10')}>设置早于切分日期</button>
            <button type="button" onClick={() => onChange('2026-01-01', '2026-01-10')}>设置晚于切分日期</button>
        </div>
    ),
}));

vi.mock('./RichReplyEditor', () => ({ default: () => null }));
vi.mock('./ComposeWorkspace', () => ({ default: () => <div data-testid="compose-workspace" /> }));
vi.mock('./MailDetail', () => ({ default: () => <div data-testid="mail-detail" /> }));
vi.mock('./Dashboard', () => ({ default: () => <div data-testid="dashboard-page" /> }));
vi.mock('./ReplyAudit', () => ({ default: () => <div data-testid="reply-audit-page" /> }));
vi.mock('./ReplyFaqConfig', () => ({ default: () => <div data-testid="faq-page" /> }));
vi.mock('./MailConfig', () => ({ default: () => <div data-testid="config-page" /> }));
vi.mock('./BotNotificationConfig', () => ({ default: () => <div data-testid="bot-page" /> }));
vi.mock('./AIConfig', () => ({ default: () => <div data-testid="ai-config-page" /> }));
vi.mock('./AiReplyConsole', () => ({ default: () => <div data-testid="ai-reply-page" /> }));
vi.mock('./UserManagement', () => ({ default: () => <div data-testid="users-page" /> }));
vi.mock('./KnowledgeAdmin', () => ({ default: () => <div data-testid="knowledge-admin-page" /> }));

vi.mock('./AnnouncementModal', () => ({
    AnnouncementModal: ({ isOpen, forceShow, onClose }: { isOpen: boolean; forceShow?: boolean; onClose: () => void }) => (
        isOpen ? (
            <div data-testid="announcement-modal" data-force={String(Boolean(forceShow))}>
                <button type="button" onClick={onClose}>关闭公告</button>
            </div>
        ) : null
    ),
}));

vi.mock('./ProfileSettings', () => ({
    default: ({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) => (
        isOpen ? (
            <div data-testid="profile-settings-modal">
                <button type="button" onClick={onClose}>关闭个人设置</button>
            </div>
        ) : null
    ),
}));

function makeUser(options: {
    groupKind?: 'customer_service' | 'support' | 'operations';
    isRoot?: boolean;
    permissionKeys?: PermissionKey[];
} = {}): CurrentUser {
    const groupKind = options.groupKind ?? 'customer_service';
    return {
        id: 1,
        username: 'tester',
        displayName: '测试同学',
        role: options.isRoot ? 'superadmin' : 'agent',
        department: groupKind === 'customer_service' ? 'agent' : groupKind,
        avatar: null,
        authorization: {
            state: 'ready',
            isRoot: Boolean(options.isRoot),
            group: {
                id: groupKind,
                key: groupKind,
                kind: groupKind,
                name: groupKind === 'customer_service' ? '客服组' : '支持组',
            },
            position: 'member',
            effectivePermissionKeys: options.permissionKeys ?? ['email:view'],
            sources: [],
            authorizationVersion: '1',
        },
    };
}

function renderShell(user: CurrentUser, onLogout = vi.fn()) {
    return {
        onLogout,
        ...render(
            <AuthorizationProvider initialUser={user}>
                <Shell onLogout={onLogout} />
            </AuthorizationProvider>
        ),
    };
}

async function flushEffects() {
    await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
    });
}

beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('token', 'test-token');
    apiMock.getAccounts.mockReset().mockResolvedValue([
        { id: 1, email: 'alpha@example.com', folders: ['Drafts', 'Junk', 'Trash', 'Archive', 'SENT', 'INBOX'] },
        { id: 2, email: 'beta@example.com', folders: ['INBOX', '已发送'] },
    ]);
    apiMock.getAgents.mockReset().mockResolvedValue([
        { id: 7, displayName: '客服小七' },
    ]);
    apiMock.getHandlers.mockReset().mockResolvedValue([
        { id: 7, username: 'cs7', displayName: '客服小七', role: 'agent' },
        { id: 27, username: 'sup27', displayName: '支持小七', role: 'agent' },
    ]);
    apiMock.searchEmails.mockReset().mockImplementation(async (params: SearchParams): Promise<SearchResult> => ({
        results: [],
        count: 0,
        limit: params.limit || 100,
        offset: params.offset || 0,
        query: params,
    }));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ enabled: false, sections: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
    })));
});

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
});

describe('Shell navigation, folder sorting, and advanced search filters', () => {
    it('handles L1 module navigation, sidebar collapse, announcement modal, and user menu actions', async () => {
        const user = makeUser({
            groupKind: 'support',
            isRoot: true,
            permissionKeys: ['email:view', 'reply-audit:view', 'reply-faq:manage', 'mail-account:manage', 'personnel:view', 'knowledge:config:manage'],
        });
        const { onLogout, container } = renderShell(user);
        await flushEffects();

        // Mail module active by default; sidebar collapse toggle visible
        const sidebarL2 = container.querySelector('.sidebar-l2');
        expect(sidebarL2?.classList.contains('collapsed')).toBe(false);
        fireEvent.click(screen.getByTitle('折叠侧边栏'));
        expect(sidebarL2?.classList.contains('collapsed')).toBe(true);
        fireEvent.click(screen.getByTitle('展开侧边栏'));
        expect(sidebarL2?.classList.contains('collapsed')).toBe(false);

        // Switch module to dashboard -> persists to localStorage and hides L2 sidebar
        fireEvent.click(screen.getByRole('button', { name: '数据' }));
        await flushEffects();
        expect(localStorage.getItem('activeModule')).toBe('dashboard');
        expect(container.querySelector('.sidebar-l2')).toBeNull();
        expect(screen.queryByTitle('折叠侧边栏')).toBeNull();

        // Open announcement manually
        fireEvent.click(screen.getByRole('button', { name: '公告' }));
        expect(screen.getByTestId('announcement-modal').getAttribute('data-force')).toBe('true');
        fireEvent.click(screen.getByRole('button', { name: '关闭公告' }));
        expect(screen.queryByTestId('announcement-modal')).toBeNull();

        // User menu dropdown: outside click closes, ProfileSettings opens, Logout calls onLogout
        fireEvent.click(screen.getByTitle('测试同学'));
        expect(screen.getByText('个人信息设置')).toBeTruthy();
        fireEvent.mouseDown(document.body);
        expect(screen.queryByText('个人信息设置')).toBeNull();

        fireEvent.click(screen.getByTitle('测试同学'));
        fireEvent.click(screen.getByText('个人信息设置'));
        expect(screen.getByTestId('profile-settings-modal')).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: '关闭个人设置' }));

        fireEvent.click(screen.getByTitle('测试同学'));
        fireEvent.click(screen.getByText('退出登录'));
        expect(onLogout).toHaveBeenCalledTimes(1);
    });

    it('sorts mail folders canonically and shows 我的工作 for customer_service and support, but not operations', async () => {
        const { unmount } = renderShell(makeUser({ groupKind: 'customer_service' }));
        await flushEffects();

        const folderStrip = screen.getByLabelText('邮箱文件夹');
        const labels = within(folderStrip).getAllByRole('button').map(btn => btn.textContent?.trim());
        expect(labels).toEqual(['收件', '已发', '归档', '删除', '垃圾', '草稿']);

        // Customer service task chips visible and toggle MailList props
        const taskStrip = screen.getByLabelText('我的工作队列');
        fireEvent.click(within(taskStrip).getByRole('button', { name: '待处理' }));
        expect(screen.getByTestId('mail-list').dataset.owner).toBe('1');
        expect(screen.getByTestId('mail-list').getAttribute('data-my-tasks')).toBe('true');
        expect(screen.getByTestId('mail-list').getAttribute('data-my-processed')).toBe('false');

        fireEvent.click(within(taskStrip).getByRole('button', { name: '已处理' }));
        expect(screen.getByTestId('mail-list').getAttribute('data-my-tasks')).toBe('false');
        expect(screen.getByTestId('mail-list').getAttribute('data-my-processed')).toBe('true');

        // Switching to second account resets folder to account 2's INBOX
        fireEvent.click(screen.getByTitle('beta@example.com'));
        expect(screen.getByTestId('mail-list').getAttribute('data-account-id')).toBe('2');
        expect(screen.getByTestId('mail-list').getAttribute('data-folder')).toBe('INBOX');

        unmount();

        // Support primary group with email:view ALSO sees 我的工作队列
        const supportRender = renderShell(makeUser({ groupKind: 'support', permissionKeys: ['email:view'] }));
        await flushEffects();
        expect(screen.getByLabelText('我的工作队列')).toBeTruthy();
        expect(apiMock.getHandlers).not.toHaveBeenCalled();
        supportRender.unmount();

        // Operations primary group does NOT see 我的工作队列
        renderShell(makeUser({ groupKind: 'operations', permissionKeys: ['email:view'] }));
        await flushEffects();
        expect(screen.queryByLabelText('我的工作队列')).toBeNull();
    });

    it('applies advanced search filters with server-owned workflow cutover and loads handlers via /api/handlers', async () => {
        const { container } = renderShell(makeUser({
            groupKind: 'customer_service',
            permissionKeys: ['email:view', 'personnel:view'],
        }));
        await flushEffects();
        expect(apiMock.getHandlers).toHaveBeenCalledTimes(1);

        // Switch to SENT folder on account 1 first to verify workflow filters force inbox scope
        fireEvent.click(screen.getByTitle('SENT'));
        expect(screen.getByTestId('mail-list').getAttribute('data-folder')).toBe('SENT');

        // Open advanced search dropdown
        fireEvent.click(screen.getByTitle('高级筛选'));
        expect(screen.getByText('高级搜索')).toBeTruthy();

        fireEvent.change(screen.getByPlaceholderText('搜索邮件主题...'), { target: { value: '退款' } });
        fireEvent.click(screen.getByLabelText('仅含附件'));
        fireEvent.click(screen.getByLabelText('仅未读'));
        fireEvent.click(screen.getByRole('button', { name: '设置早于切分日期' }));

        // Select replyStatus = 'unreplied' via FilterDropdown inside the "回复/处理" row
        const filterRows = Array.from(container.querySelectorAll('.search-filter-row'));
        const replyRow = filterRows.find(row => row.textContent?.includes('回复/处理')) as HTMLElement;
        fireEvent.click(within(replyRow).getByRole('button'));
        fireEvent.click(within(replyRow).getByRole('button', { name: '未回复/未处理' }));

        // Select assignedTo = '27' via FilterDropdown inside the "负责人" row (supports historical/support handlers)
        const agentRow = filterRows.find(row => row.textContent?.includes('负责人')) as HTMLElement;
        fireEvent.click(within(agentRow).getByRole('button'));
        fireEvent.click(within(agentRow).getByRole('button', { name: '支持小七' }));

        fireEvent.click(screen.getByRole('button', { name: '应用筛选' }));
        await flushEffects();

        const firstCall = apiMock.searchEmails.mock.calls.at(-1)?.[0] as SearchParams;
        expect(firstCall.subject).toBe('退款');
        expect(firstCall.hasAttachment).toBe(true);
        expect(firstCall.isRead).toBe(false);
        expect(firstCall.isReplied).toBe(false);
        expect(firstCall.assignedTo).toBe('27');
        expect(firstCall.dateFrom).toBe('2025-11-01'); // server applies the absolute cutover
        expect(firstCall.folder).toBe('INBOX'); // workflow filters force inbox scope

        // Later dateFrom is preserved
        fireEvent.click(screen.getByTitle('高级筛选'));
        fireEvent.click(screen.getByRole('button', { name: '设置晚于切分日期' }));
        fireEvent.click(screen.getByRole('button', { name: '应用筛选' }));
        await flushEffects();
        expect((apiMock.searchEmails.mock.calls.at(-1)?.[0] as SearchParams).dateFrom).toBe('2026-01-01');

        // Reset clears inputs
        fireEvent.click(screen.getByTitle('高级筛选'));
        fireEvent.click(screen.getByRole('button', { name: '重置' }));
        expect((screen.getByPlaceholderText('搜索邮件主题...') as HTMLInputElement).value).toBe('');
    });
});
