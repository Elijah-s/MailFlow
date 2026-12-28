// @vitest-environment jsdom
import { createRef } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EmailListItem, EmailsPage } from '../api/types/mail';
import MailList from './MailList';
import { fetchRange, type PatchHandler } from './mailPages';
    it('follows short server pages to restore the visible range on a task read change', async () => {
        const ref = createRef<PatchHandler>();
        const ids = [1, 2, 3, 4, 5];
        const response = (rows: number[], cursor: string | null = null) => ({ ...page(rows, cursor), count: 5, unreadCount: 4 });
        requests.getMyTasksPage.mockResolvedValueOnce(response(ids))
            .mockResolvedValueOnce(response([2, 3, 4], 'next'))
            .mockResolvedValueOnce({ ...response([5, 1]), results: [row(5), { ...row(1), isRead: true }] });
        render(<MailList onSelectEmail={select} isMyTasks listPatchRef={ref} />);
        await screen.findByText('邮件 #5');
        act(() => ref.current?.({ id: 1, isRead: true }));
        await waitFor(() => expect(requests.getMyTasksPage).toHaveBeenCalledTimes(3));
        expect(requests.getMyTasksPage.mock.calls[2][0].cursor).toBe('next');
        expect(screen.getAllByText(/^邮件 #/)).toHaveLength(5);
        expect(screen.getByText('邮件 #1').closest('button')?.classList.contains('unread')).toBe(false);
    });

const requests = vi.hoisted(() => ({ getEmailsPage: vi.fn(), getMyTasksPage: vi.fn(), getMyProcessedPage: vi.fn() }));
vi.mock('../api/client', () => ({ api: requests }));
const row = (id: number): EmailListItem => ({ id, subject: '邮件 #' + id, from: 'sender@example.test',
    receivedAt: '2026-01-01', accountId: 1, folder: 'INBOX', isRead: false, assignedTo: 7, hasAttachment: false });
const page = (ids: number[], nextCursor: string | null = null): EmailsPage => ({
    results: ids.map(row), count: 205, unreadCount: 127, limit: 100, offset: 0, nextCursor,
});
const select = vi.fn();
afterEach(() => { cleanup(); vi.resetAllMocks(); vi.restoreAllMocks(); });

describe('mail list paging and reconciliation', () => {
    it.each(['getMyTasksPage', 'getMyProcessedPage'] as const)('uses cursor, retries and deduplicates %s', async method => {
        const tasks = method === 'getMyTasksPage';
        requests[method].mockResolvedValueOnce(page([1], 'next')).mockRejectedValueOnce(new Error('offline'))
            .mockResolvedValueOnce(page([1, 2]));
        render(<MailList isMyTasks={tasks} isMyProcessed={!tasks} onSelectEmail={select} />);
        expect(await screen.findByText('127 封未读 / 共 205 封')).toBeTruthy();
        expect(screen.getByText(tasks ? '我的任务' : '已处理')).toBeTruthy();
        fireEvent.click(screen.getByText(/加载更多/));
        expect((await screen.findByRole('alert')).textContent).toContain('加载更多失败');
        expect(screen.getByText('邮件 #1')).toBeTruthy();
        fireEvent.click(screen.getByText('重试'));
        await screen.findByText('邮件 #2');
        expect(screen.getAllByText('邮件 #1')).toHaveLength(1);
        expect(requests[method].mock.calls[1][0].cursor).toBe('next');
        expect(requests[method].mock.calls[2][0]).toEqual(requests[method].mock.calls[1][0]);
        expect(screen.queryByText(/加载更多/)).toBeNull();
    });

    it('distinguishes failed initial load from a successful empty result', async () => {
        requests.getEmailsPage.mockRejectedValueOnce(new Error()).mockResolvedValueOnce({ ...page([]), count: 0, unreadCount: 0 });
        render(<MailList folder="INBOX" accountId={2} onSelectEmail={select} />);
        await screen.findByText('邮件加载失败');
        expect(screen.queryByText('暂无邮件')).toBeNull();
        fireEvent.click(screen.getByText('重试'));
        await screen.findByText('暂无邮件');
        expect(requests.getEmailsPage.mock.calls[1][0]).toEqual(requests.getEmailsPage.mock.calls[0][0]);
    });

    it('keeps the second page, scroll anchor and selection across a failed refresh and retry', async () => {
        const ids = Array.from({ length: 100 }, (_, i) => i + 1);
        requests.getEmailsPage.mockResolvedValueOnce(page(ids, 'cursor')).mockResolvedValueOnce(page([101, 102]))
            .mockRejectedValueOnce(new Error()).mockResolvedValueOnce(page([103, ...ids, 101, 102]));
        const view = render(<MailList onSelectEmail={select} lastUpdate={1} />);
        fireEvent.click(await screen.findByText(/加载更多/));
        fireEvent.click(await screen.findByText('邮件 #101'));
        const body = view.container.querySelector<HTMLElement>('.mail-list-body')!;
        body.scrollTop = 5020;
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
            const index = Array.from(body.children).indexOf(this);
            return new DOMRect(0, index < 0 ? 0 : index * 50 - body.scrollTop, 100, 50);
        });
        view.rerender(<MailList onSelectEmail={select} lastUpdate={2} />);
        await screen.findByText('刷新失败');
        expect(screen.getByText('邮件 #101').closest('button')?.classList.contains('active')).toBe(true);
        expect(view.container.querySelector('.mail-list-body')).toBe(body);
        fireEvent.click(screen.getByText('重试'));
        await screen.findByText('邮件 #103');
        expect(requests.getEmailsPage.mock.calls[3][0].limit).toBe(102);
        expect(body.scrollTop).toBe(5070);
        expect(select).toHaveBeenCalledTimes(2);
    });

    it('keeps large refreshes bounded and uses the next cursor for each chunk', async () => {
        const fetchPage = vi.fn().mockResolvedValueOnce(page(Array.from({ length: 1000 }, (_, i) => i), 'second'))
            .mockResolvedValueOnce(page([1000, 1001]));
        const result = await fetchRange(1002, fetchPage, new AbortController().signal);
        expect(fetchPage.mock.calls.map(([params]) => params)).toEqual([{ limit: 1000, offset: 0 }, { limit: 2, cursor: 'second', offset: 0 }]);
        expect(result.results).toHaveLength(1002);
    });

    it('applies read only once, updates assignment and handling tags, removes moved rows', async () => {
        const ref = createRef<PatchHandler>();
        requests.getEmailsPage.mockResolvedValue(page([1, 2]));
        render(<MailList onSelectEmail={select} folder="INBOX" listPatchRef={ref} />);
        await screen.findByText('邮件 #1');
        act(() => {
            ref.current?.({ id: 1, isRead: true });
            ref.current?.({ id: 1, isRead: true });
            ref.current?.({ id: 1, assignedTo: 8, assignee: { displayName: '小王' }, isReplied: true, handlingStatus: 'replied_closed' });
        });
        expect(screen.getByText('126 封未读 / 共 205 封')).toBeTruthy();
        expect(screen.getByText('邮件 #1').closest('button')?.classList.contains('unread')).toBe(false);
        expect(screen.getByText('小王')).toBeTruthy();
        expect(screen.getByText('已回复')).toBeTruthy();
        act(() => ref.current?.({ id: 1, assignedTo: null, assignee: null, handlingStatus: 'open', isReplied: false }));
        expect(screen.queryByText('小王')).toBeNull();
        expect(screen.queryByText('已回复')).toBeNull();
        act(() => ref.current?.({ id: 2, folder: '垃圾邮件' }));
        expect(screen.queryByText('邮件 #2')).toBeNull();
        expect(screen.getByText('125 封未读 / 共 204 封')).toBeTruthy();
        expect(requests.getEmailsPage).toHaveBeenCalledTimes(1);
    });

    it.each([true, false])('removes rows leaving a personal queue and verifies returning rows (pending %s)', async tasks => {
        const ref = createRef<PatchHandler>();
        const request = tasks ? requests.getMyTasksPage : requests.getMyProcessedPage;
        request.mockResolvedValue({ ...page([1, 2]), unreadCount: undefined });
        render(<MailList onSelectEmail={select} currentUserId={7} isMyTasks={tasks} isMyProcessed={!tasks} listPatchRef={ref} />);
        await screen.findByText('已加载中 2 封未读 / 共 205 封');
        act(() => {
            ref.current?.({ id: 1, isReplied: tasks });
            ref.current?.({ id: 2, assignedTo: null });
        });
        expect(screen.queryByText('邮件 #1')).toBeNull();
        expect(screen.queryByText('邮件 #2')).toBeNull();
        act(() => ref.current?.({ id: 1, isReplied: !tasks }));
        await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
        await screen.findByText('邮件 #1');
    });

    it('keeps failed searches in search mode until retry succeeds', () => {
        const retry = vi.fn();
        render(<MailList onSelectEmail={select} searchActive searchError="initial" retrySearch={retry} />);
        expect(screen.queryByText('未找到匹配的邮件')).toBeNull();
        expect(requests.getEmailsPage).not.toHaveBeenCalled();
        fireEvent.click(screen.getByText('重试'));
        expect(retry).toHaveBeenCalledOnce();
    });
});

it('windows 5000 search results, keeps focus across a scroll and navigates by keyboard', async () => {
    const results = { ...page(Array.from({length:5000},(_,i)=>i+1)), query:{}, count:5000 };
    const view = render(<MailList onSelectEmail={select} searchActive searchResults={results} />);
    const body = view.container.querySelector<HTMLElement>('.mail-list-body')!;
    Object.defineProperty(body,'clientHeight',{value:620});
    const button = screen.getByText('邮件 #1').closest('button')!;
    act(()=>button.focus());
    fireEvent.keyDown(button,{key:'ArrowDown'});
    expect(document.activeElement?.getAttribute('data-email-id')).toBe('2');
    body.scrollTop=130000;
    fireEvent.scroll(body);
    await screen.findByText('邮件 #2501');
    expect(document.activeElement?.getAttribute('data-email-id')).toBe('2');
    expect(body.querySelectorAll('[data-email-id]').length).toBeLessThan(100);
});

it('retains keyboard focus when crossing 200 rows in either direction', () => {
    const tree = (n:number) => <MailList onSelectEmail={select} searchActive searchResults={{...page(Array.from({length:n},(_,i)=>i+1)),count:n,query:{}}} />;
    const view = render(tree(200));
    const body = view.container.querySelector<HTMLElement>('.mail-list-body')!;
    expect(body.querySelectorAll('[data-email-id]')).toHaveLength(200);
    act(()=>screen.getByText('邮件 #199').closest('button')!.focus());
    view.rerender(tree(201));
    expect(document.activeElement?.getAttribute('data-email-id')).toBe('199');
    expect(view.container.querySelector('.mail-list-body')).toBe(body);
    view.rerender(tree(200));
    expect(document.activeElement?.getAttribute('data-email-id')).toBe('199');
    expect(body.querySelectorAll('[data-email-id]')).toHaveLength(200);
});
