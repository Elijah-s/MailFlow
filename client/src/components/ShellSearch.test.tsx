// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthorizationProvider, type CurrentUser, type PermissionKey } from '../auth/authorization';
import type { EmailListItem, SearchParams, SearchResult } from '../api/client';
import Shell from './Shell';

const apiMock = vi.hoisted(() => ({
    getAccounts: vi.fn(),
    getAgents: vi.fn(),
    searchEmails: vi.fn(),
}));

vi.mock('../api/client', () => ({ api: apiMock }));

vi.mock('./MailList', () => ({
    default: ({
        searchResults, searchError, retrySearch, searchActive,
        onLoadMoreSearchResults,
        onSelectEmail,
    }: {
        searchResults?: SearchResult | null;
        searchActive?: boolean;
        searchError?: string | null;
        retrySearch?: () => void;
        onLoadMoreSearchResults?: () => void;
        onSelectEmail: (emailId: string) => void;
    }) => (
        <div data-testid="mail-list" data-active={String(searchActive)}>
            {searchError && <button onClick={retrySearch}>{searchError}</button>}
            <span data-testid="search-result-ids">
                {searchResults?.results.map(item => item.id).join(',') || ''}
            </span>
            {searchResults?.results.map(item => (
                <button
                    key={item.id}
                    type="button"
                    onClick={() => onSelectEmail(String(item.id))}
                >
                    {`打开搜索结果 ${item.id}`}
                </button>
            ))}
            <button type="button" onClick={onLoadMoreSearchResults}>加载更多搜索结果</button>
        </div>
    ),
}));

vi.mock('./RichReplyEditor', () => ({
    default: ({ email }: { email: EmailListItem }) => <textarea aria-label={`回复草稿 ${email.id}`} />,
}));
vi.mock('./AnnouncementModal', () => ({ AnnouncementModal: () => null }));
vi.mock('./ProfileSettings', () => ({ default: () => null }));
vi.mock('./MailDetail', () => ({
    default: ({ emailId, onUpdate, onReply }: {
        emailId?: string | null; onUpdate?: () => void; onReply: (email: EmailListItem) => void;
    }) => (<>
        <button type="button" data-testid="mail-detail" data-email-id={emailId || ''} onClick={onUpdate}>
            模拟邮件更新
        </button>
        {emailId && <button onClick={() => onReply(makeItem(Number(emailId)))}>打开回复</button>}
    </>),
}));
vi.mock('./AiReplyConsole', () => ({ default: () => null }));
vi.mock('./Dashboard', () => ({ default: () => null }));
vi.mock('./AIConfig', () => ({ default: () => null }));
vi.mock('./MailConfig', () => ({
    default: ({ onAccountsChange }: { onAccountsChange?: () => Promise<void> | void }) => (
        <button type="button" onClick={() => void onAccountsChange?.()}>
            模拟账号刷新
        </button>
    ),
}));
vi.mock('./ReplyAudit', () => ({ default: () => null }));
vi.mock('./ReplyFaqConfig', () => ({ default: () => null }));
vi.mock('./UserManagement', () => ({ default: () => null }));

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

function makeItem(id: number): EmailListItem {
    return {
        id,
        accountId: 1,
        folder: 'INBOX',
        from: `sender-${id}@example.com`,
        fromName: `Sender ${id}`,
        subject: `Subject ${id}`,
        receivedAt: '2026-07-17T00:00:00.000Z',
        isRead: false,
        hasAttachment: false,
    };
}

function makeResult(params: SearchParams, ids: number[], count = ids.length): SearchResult {
    return {
        results: ids.map(makeItem),
        count,
        limit: params.limit || 100,
        offset: params.offset || 0,
        query: params,
    };
}

function authUser(permissionKeys: PermissionKey[] = ['email:view']): CurrentUser {
    return {
        id: 1,
        username: 'agent',
        displayName: 'Agent',
        role: 'agent',
        department: 'agent',
        avatar: null,
        authorization: {
            state: 'ready',
            isRoot: false,
            group: {
                id: 'customer-service',
                key: 'customer-service',
                kind: 'customer_service',
                name: '客服组',
            },
            position: 'member',
            effectivePermissionKeys: permissionKeys,
            sources: [],
            authorizationVersion: '1',
        },
    };
}

function renderShell(permissionKeys?: PermissionKey[]) {
    return render(
        <AuthorizationProvider initialUser={authUser(permissionKeys)}>
            <Shell onLogout={async () => undefined} />
        </AuthorizationProvider>
    );
}

async function flushEffects() {
    await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
    });
}

async function runDebounce() {
    await act(async () => {
        vi.advanceTimersByTime(300);
        await Promise.resolve();
    });
}

beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    localStorage.setItem('token', 'test-token');
    apiMock.getAccounts.mockReset().mockResolvedValue([
        { id: 1, email: 'first@example.com', folders: ['INBOX', 'SENT'] },
        { id: 2, email: 'second@example.com', folders: ['INBOX', 'SENT'] },
    ]);
    apiMock.getAgents.mockReset().mockResolvedValue([]);
    apiMock.searchEmails.mockReset().mockImplementation(async (params: SearchParams) => makeResult(params, []));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ enabled: false, sections: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
    })));
});

afterEach(() => {
    cleanup();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    localStorage.clear();
});

describe('Shell email search consistency', () => {
    it('defaults to full search and switches to explicit address mode with cancellation', async () => {
        const first = deferred<SearchResult>();
        const second = deferred<SearchResult>();
        apiMock.searchEmails
            .mockReturnValueOnce(first.promise)
            .mockReturnValueOnce(second.promise);
        renderShell();
        await flushEffects();

        expect(screen.getByRole('button', { name: '全文' }).getAttribute('aria-pressed')).toBe('true');
        fireEvent.change(screen.getByRole('textbox', { name: '搜索邮件' }), {
            target: { value: 'customer@example.com' },
        });
        await runDebounce();

        const [keywordParams, keywordOptions] = apiMock.searchEmails.mock.calls[0];
        expect(keywordParams.mode).toBe('keyword');
        expect(keywordOptions.signal.aborted).toBe(false);

        fireEvent.click(screen.getByRole('button', { name: '邮箱' }));
        const [addressParams] = apiMock.searchEmails.mock.calls[1];
        expect(addressParams.mode).toBe('address');
        expect(keywordOptions.signal.aborted).toBe(true);

        second.resolve(makeResult(addressParams, [2]));
        await flushEffects();
        expect(screen.getByTestId('search-result-ids').textContent).toBe('2');
    });

    it('ignores an older response even when the request mock ignores abort', async () => {
        const first = deferred<SearchResult>();
        const second = deferred<SearchResult>();
        apiMock.searchEmails
            .mockReturnValueOnce(first.promise)
            .mockReturnValueOnce(second.promise);
        renderShell();
        await flushEffects();
        const input = screen.getByRole('textbox', { name: '搜索邮件' });

        fireEvent.change(input, { target: { value: 'first query' } });
        await runDebounce();
        const firstParams = apiMock.searchEmails.mock.calls[0][0] as SearchParams;
        fireEvent.change(input, { target: { value: 'second query' } });
        await runDebounce();
        const secondParams = apiMock.searchEmails.mock.calls[1][0] as SearchParams;

        second.resolve(makeResult(secondParams, [22]));
        await flushEffects();
        first.resolve(makeResult(firstParams, [11]));
        await flushEffects();

        expect(screen.getByTestId('search-result-ids').textContent).toBe('22');
    });

    it('passes a selected search summary id to the detail view', async () => {
        apiMock.searchEmails.mockImplementation(async (params: SearchParams) => makeResult(params, [42]));
        renderShell();
        await flushEffects();

        fireEvent.change(screen.getByRole('textbox', { name: '搜索邮件' }), {
            target: { value: 'detail@example.com' },
        });
        await runDebounce();
        await flushEffects();
        fireEvent.click(screen.getByRole('button', { name: '打开搜索结果 42' }));
        await flushEffects();

        expect(screen.getByTestId('mail-detail').getAttribute('data-email-id')).toBe('42');
    });

    it('invalidates a pending response when search is cleared', async () => {
        const pending = deferred<SearchResult>();
        apiMock.searchEmails.mockReturnValueOnce(pending.promise);
        renderShell();
        await flushEffects();

        fireEvent.change(screen.getByRole('textbox', { name: '搜索邮件' }), {
            target: { value: 'clear-me@example.com' },
        });
        await runDebounce();
        const [params, options] = apiMock.searchEmails.mock.calls[0];
        fireEvent.click(screen.getByTitle('清除搜索'));
        expect(options.signal.aborted).toBe(true);

        pending.resolve(makeResult(params, [7]));
        await flushEffects();
        expect(screen.getByTestId('search-result-ids').textContent).toBe('');
    });

    it('retries the submitted criteria after a scope failure without showing stale results', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        apiMock.searchEmails.mockImplementationOnce(async params => makeResult(params, [11]))
            .mockRejectedValueOnce(new Error('offline')).mockImplementationOnce(async params => makeResult(params, [22]));
        renderShell();
        await flushEffects();
        fireEvent.click(screen.getByRole('button', { name: '邮箱' }));
        fireEvent.change(screen.getByRole('textbox', { name: '搜索邮件' }), { target: { value: 'alice' } });
        await runDebounce();
        fireEvent.click(screen.getByTitle('second@example.com'));
        await flushEffects();
        expect(screen.getByTestId('mail-list').dataset.active).toBe('true');
        expect(screen.getByTestId('search-result-ids').textContent).toBe('');
        fireEvent.click(screen.getByTitle('高级筛选'));
        fireEvent.change(screen.getByPlaceholderText('搜索邮件主题...'), { target: { value: 'pending edit' } });
        fireEvent.click(screen.getByText('initial'));
        await flushEffects();
        expect(apiMock.searchEmails.mock.calls[2][0]).toEqual(apiMock.searchEmails.mock.calls[1][0]);
        expect(apiMock.searchEmails.mock.calls[2][0]).toMatchObject({ mode: 'address', q: 'alice', accountId: 2 });
        expect(screen.getByTestId('search-result-ids').textContent).toBe('22');
    });

    it('uses cursor retry, merges unique rows and refreshes the entire loaded search range', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const ids = Array.from({ length: 100 }, (_, i) => i + 1);
        apiMock.searchEmails.mockImplementationOnce(async params => ({ ...makeResult(params, ids, 101), nextCursor: 'page2' }))
            .mockRejectedValueOnce(new Error('append')).mockImplementationOnce(async params => makeResult(params, [100, 101], 101))
            .mockRejectedValueOnce(new Error('refresh')).mockImplementationOnce(async params => makeResult(params, [102]));
        renderShell();
        await flushEffects();
        fireEvent.change(screen.getByRole('textbox', { name: '搜索邮件' }), { target: { value: 'example' } });
        await runDebounce();
        fireEvent.click(screen.getByText('加载更多搜索结果'));
        await flushEffects();
        fireEvent.click(screen.getByText('append'));
        await flushEffects();
        expect(apiMock.searchEmails.mock.calls[2][0].cursor).toBe('page2');
        expect(apiMock.searchEmails.mock.calls[2][0]).toEqual(apiMock.searchEmails.mock.calls[1][0]);
        fireEvent.click(screen.getByTestId('mail-detail'));
        await flushEffects();
        expect(screen.getByTestId('search-result-ids').textContent).toBe([...ids, 101].join(','));
        fireEvent.click(screen.getByText('refresh'));
        await flushEffects();
        expect(apiMock.searchEmails.mock.calls[4][0].limit).toBe(101);
        expect(screen.getByTestId('search-result-ids').textContent).toBe('102');
    });

    it('clears the old detail on a failed mailbox search while preserving the open reply draft', async () => {
        apiMock.searchEmails.mockImplementationOnce(async (params: SearchParams) => makeResult(params, [11]))
            .mockRejectedValueOnce(new Error('mailbox B unavailable'));
        renderShell(['email:view', 'email:write']);
        await flushEffects();
        fireEvent.change(screen.getByRole('textbox', { name: '搜索邮件' }), { target: { value: 'sender' } });
        await runDebounce();
        fireEvent.click(screen.getByRole('button', { name: '打开搜索结果 11' }));
        expect(screen.getByTestId('mail-detail').dataset.emailId).toBe('11');
        fireEvent.click(screen.getByText('打开回复'));
        await flushEffects();
        fireEvent.change(screen.getByLabelText('回复草稿 11'), { target: { value: '草稿内容' } });
        fireEvent.click(screen.getByTitle('second@example.com'));
        await flushEffects();
        expect(apiMock.searchEmails.mock.calls.at(-1)?.[0].accountId).toBe(2);
        expect(screen.getByText('initial')).toBeTruthy();
        expect(screen.getByTestId('search-result-ids').textContent).toBe('');
        expect(screen.getByTestId('mail-detail').dataset.emailId).toBe('');
        expect(screen.getByDisplayValue('草稿内容')).toBe(screen.getByLabelText('回复草稿 11'));
    });

    it('re-runs an active search when the account scope changes', async () => {
        apiMock.searchEmails.mockImplementation(async (params: SearchParams) => (
            makeResult(params, [params.accountId || 99])
        ));
        renderShell();
        await flushEffects();

        fireEvent.change(screen.getByRole('textbox', { name: '搜索邮件' }), {
            target: { value: 'scoped@example.com' },
        });
        await runDebounce();
        expect(apiMock.searchEmails.mock.calls[0][0].accountId).toBe(1);
        expect(apiMock.searchEmails.mock.calls[0][0].folder).toBe('INBOX');

        fireEvent.click(screen.getByTitle('second@example.com'));
        await flushEffects();

        expect(apiMock.searchEmails.mock.calls.at(-1)?.[0].accountId).toBe(2);
        expect(apiMock.searchEmails.mock.calls.at(-1)?.[0].folder).toBe('INBOX');
        expect(screen.getByTestId('search-result-ids').textContent).toBe('2');

        fireEvent.click(screen.getByRole('button', { name: '全部' }));
        await flushEffects();
        fireEvent.click(screen.getByTitle('SENT'));
        await flushEffects();

        expect(apiMock.searchEmails.mock.calls.at(-1)?.[0].accountId).toBeUndefined();
        expect(apiMock.searchEmails.mock.calls.at(-1)?.[0].folder).toBe('SENT');
    });

    it('does not append results after the base search generation changes', async () => {
        const append = deferred<SearchResult>();
        const replacement = deferred<SearchResult>();
        apiMock.searchEmails
            .mockImplementationOnce(async (params: SearchParams) => makeResult(params, [1], 2))
            .mockReturnValueOnce(append.promise)
            .mockReturnValueOnce(replacement.promise);
        renderShell();
        await flushEffects();

        fireEvent.change(screen.getByRole('textbox', { name: '搜索邮件' }), {
            target: { value: 'page@example.com' },
        });
        await runDebounce();
        await flushEffects();
        fireEvent.click(screen.getByRole('button', { name: '加载更多搜索结果' }));
        const [appendParams, appendOptions] = apiMock.searchEmails.mock.calls[1];
        expect(appendParams.offset).toBe(1);

        fireEvent.click(screen.getByRole('button', { name: '邮箱' }));
        const replacementParams = apiMock.searchEmails.mock.calls[2][0] as SearchParams;
        expect(appendOptions.signal.aborted).toBe(true);
        replacement.resolve(makeResult(replacementParams, [9]));
        await flushEffects();
        append.resolve(makeResult(appendParams, [2], 2));
        await flushEffects();

        expect(screen.getByTestId('search-result-ids').textContent).toBe('9');
    });

    it('keeps base results when loading more fails', async () => {
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        apiMock.searchEmails
            .mockImplementationOnce(async (params: SearchParams) => makeResult(params, [1], 2))
            .mockRejectedValueOnce(new Error('synthetic append failure'));
        renderShell();
        await flushEffects();

        fireEvent.change(screen.getByRole('textbox', { name: '搜索邮件' }), {
            target: { value: 'append-failure@example.com' },
        });
        await runDebounce();
        await flushEffects();
        fireEvent.click(screen.getByRole('button', { name: '加载更多搜索结果' }));
        await flushEffects();

        expect(screen.getByTestId('search-result-ids').textContent).toBe('1');
        expect(consoleError).toHaveBeenCalledWith('Search failed');
    });

    it('starts a new generation when a mail update refreshes active search', async () => {
        apiMock.searchEmails.mockImplementation(async (params: SearchParams) => makeResult(params, [1]));
        renderShell();
        await flushEffects();

        fireEvent.change(screen.getByRole('textbox', { name: '搜索邮件' }), {
            target: { value: 'refresh@example.com' },
        });
        await runDebounce();
        await flushEffects();
        expect(apiMock.searchEmails).toHaveBeenCalledTimes(1);

        fireEvent.click(screen.getByRole('button', { name: '模拟邮件更新' }));
        await flushEffects();

        expect(apiMock.searchEmails).toHaveBeenCalledTimes(2);
        expect(apiMock.searchEmails.mock.calls[1][0].q).toBe('refresh@example.com');
        expect(apiMock.searchEmails.mock.calls[0][1].signal.aborted).toBe(false);
    });

    it('aborts the active request when Shell unmounts', async () => {
        const pending = deferred<SearchResult>();
        apiMock.searchEmails.mockReturnValueOnce(pending.promise);
        const view = renderShell();
        await flushEffects();

        fireEvent.change(screen.getByRole('textbox', { name: '搜索邮件' }), {
            target: { value: 'pending@example.com' },
        });
        await runDebounce();
        const signal = apiMock.searchEmails.mock.calls[0][1].signal as AbortSignal;
        view.unmount();

        expect(signal.aborted).toBe(true);
    });

    it('resets stale account scope, detail, and search after account refresh removes the active account', async () => {
        apiMock.getAccounts
            .mockResolvedValueOnce([
                { id: 1, email: 'first@example.com', folders: ['INBOX', 'SENT'] },
                { id: 2, email: 'second@example.com', folders: ['INBOX', 'SENT'] },
            ])
            .mockResolvedValueOnce([
                { id: 2, email: 'second@example.com', folders: ['INBOX', 'SENT'] },
            ]);
        apiMock.searchEmails.mockImplementation(async (params: SearchParams) => makeResult(params, [42]));

        renderShell(['email:view', 'mail-account:manage']);
        await flushEffects();

        fireEvent.change(screen.getByRole('textbox', { name: '搜索邮件' }), {
            target: { value: 'stale@example.com' },
        });
        await runDebounce();
        await flushEffects();
        fireEvent.click(screen.getByRole('button', { name: '打开搜索结果 42' }));
        await flushEffects();

        expect(apiMock.searchEmails.mock.calls[0][0].accountId).toBe(1);
        expect(screen.getByTestId('mail-detail').getAttribute('data-email-id')).toBe('42');

        fireEvent.click(screen.getByTitle('系统设置'));
        await flushEffects();
        fireEvent.click(screen.getByRole('button', { name: '模拟账号刷新' }));
        await flushEffects();
        fireEvent.click(screen.getByTitle('邮件'));
        await flushEffects();

        expect(screen.getByRole('button', { name: '全部' }).className).toContain('active');
        expect(screen.queryByTitle('first@example.com')).toBeNull();
        expect((screen.getByRole('textbox', { name: '搜索邮件' }) as HTMLInputElement).value).toBe('');
        expect(screen.getByTestId('search-result-ids').textContent).toBe('');
        expect(screen.getByTestId('mail-detail').getAttribute('data-email-id')).toBe('');
    });
});
