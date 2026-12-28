// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { EmailPatch } from '../api/types/mail';
import type { Agent, Email } from '../api/client';
import { replySuggestionsApi } from '../api/replySuggestions';
import type { CurrentUser } from '../auth/authorization';
import { useMailDetailActions, waitForPendingSenderNoteSaves } from './mailDetail/useMailDetailActions';
import MailDetail from './MailDetail';

const api = vi.hoisted(() => ({ updateEmail: vi.fn(), assignEmail: vi.fn(), getAgents: vi.fn(async (): Promise<Agent[]> => []),
    getEmail: vi.fn(), closeEmail: vi.fn(), markAllAsRead: vi.fn(), getSenderNote: vi.fn(), saveSenderNote: vi.fn(),
    getEmailThread: vi.fn(async () => ({ results: [] })), getSameSenderEmails: vi.fn(async () => ({ emails: [] })) }));
vi.mock('../api/client', () => ({ api }));
const agent = { id: 4, displayName: '客服' } as Agent;
function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: Error) => void;
    const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
}
function setup(handlingStatus: Email['handlingStatus'] = 'replied_closed', category: Email['category'] = 'support') {
    const setEmail = vi.fn();
    const patch = vi.fn();
    const refresh = vi.fn();
    const hook = renderHook((id: number) => useMailDetailActions({
        email: { id, folder: 'INBOX', accountId: 2, category, handlingStatus } as Email,
        emailId: String(id), setEmail, onUpdate: refresh, onEmailPatched: patch, categories: [],
    }), { initialProps: 1 });
    return { ...hook, setEmail, patch, refresh };
}
afterEach(() => { cleanup(); vi.resetAllMocks(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it('updates only the original list row after switching and leaves the new assignment modal alone', async () => {
    const { result, rerender, setEmail, patch } = setup();
    const first = deferred<Partial<Email>>();
    api.assignEmail.mockReturnValueOnce(first.promise);
    await act(async () => result.current.setShowAssignModal(true));
    let request!: Promise<void>;
    act(() => { request = result.current.handleAssign(agent); });
    rerender(2);
    expect(result.current.showAssignModal).toBe(false);
    expect(result.current.assignmentAction).toBeNull();
    await act(async () => result.current.setShowAssignModal(true));
    const server = { id: 1, assignedTo: 4, status: 'assigned', assignee: { displayName: '服务端姓名' } };
    await act(async () => { first.resolve(server); await request; });
    expect(result.current.showAssignModal).toBe(true);
    expect(setEmail).not.toHaveBeenCalled();
    expect(patch).toHaveBeenCalledWith(server);
});

it('applies committed data but no old feedback or loading state after A → B → A', async () => {
    const { result, rerender, setEmail, patch } = setup();
    const move = deferred<Partial<Email>>();
    api.updateEmail.mockReturnValueOnce(move.promise);
    let request!: Promise<void>;
    act(() => { request = result.current.handleMoveFolder(); });
    rerender(2);
    expect(setEmail).not.toHaveBeenCalled();
    rerender(1);
    expect(result.current.actionLoading).toBeNull();
    await act(async () => { move.resolve({ id: 1, folder: 'Junk' }); await request; });
    expect(setEmail).toHaveBeenCalledTimes(1);
    expect(setEmail.mock.calls[0][0]({ id: 1, folder: 'INBOX' })).toEqual({ id: 1, folder: 'Junk' });
    expect(setEmail.mock.calls[0][0]({ id: 2, folder: 'INBOX' })).toEqual({ id: 2, folder: 'INBOX' });
    expect(result.current.actionLoading).toBeNull();
    expect(result.current.actionFeedback).toBeNull();
    expect(patch).toHaveBeenCalledWith({ id: 1, folder: 'Junk' });
});

it('publishes each committed status in order and ignores unrelated fields', async () => {
    const { result, setEmail, patch } = setup();
    const older = deferred<Partial<Email>>();
    const held = { id: 1, handlingStatus: 'on_hold', isReplied: true, status: 'resolved' } as const;
    const reopened = { id: 1, handlingStatus: 'open', isReplied: false, status: 'pending' };
    api.updateEmail.mockReturnValueOnce(older.promise).mockResolvedValueOnce({ ...reopened, category: 'old' });
    await act(async () => {
        const first = result.current.handleStatusChange('on_hold');
        const second = result.current.handleStatusChange('open');
        older.resolve(held);
        await Promise.all([first, second]);
    });
    expect(patch.mock.calls).toEqual([[held], [reopened]]);
    expect(setEmail.mock.calls[1][0]({ id: 1, category: 'new' })).toEqual({ ...reopened, category: 'new' });
});

function workflowFixture() {
    const hook = setup();
    const server: EmailPatch = { id: 1, folder: 'INBOX', category: 'support', isRead: true,
        status: 'pending', handlingStatus: 'replied_closed', isReplied: true };
    const row = { ...server };
    const detail = { ...server };
    const pending = deferred<void>();
    const events: string[] = [];
    hook.patch.mockImplementation((patch: EmailPatch) => {
        Object.assign(row, patch);
        events.push('list:' + (patch.handlingStatus ?? patch.isRead));
    });
    hook.setEmail.mockImplementation((update: (value: EmailPatch) => EmailPatch) => Object.assign(detail, update(detail)));
    api.getEmail.mockImplementation(async () => {
        server.isRead = true; // The real detail GET marks the message read.
        return { ...server };
    });
    api.updateEmail.mockImplementation(async (_id: number, updates: Partial<Email>) => {
        events.push('patch:' + (updates.handlingStatus ?? updates.isRead));
        if (updates.handlingStatus === 'pending_verification') {
            await pending.promise;
            server.isReplied = false;
            server.status = 'pending';
        }
        if (updates.handlingStatus === 'on_hold') throw new Error('status rejected');
        Object.assign(server, updates);
        return { ...server };
    });
    api.closeEmail.mockImplementation(async () => {
        events.push('close');
        Object.assign(server, { folder: 'Junk', category: 'spam', handlingStatus: 'on_hold', status: 'resolved', isReplied: true });
        return { email: { ...server } };
    });
    return { ...hook, pending, server, row, detail, events };
}

it('sends quick-close only after the pending status has committed and reached the list', async () => {
    const { result, server, row, detail, pending, events } = workflowFixture();
    let writes!: Promise<void>[];
    await act(async () => {
        writes = [result.current.handleStatusChange('pending_verification'), result.current.handleQuickClose('spam')];
    });
    expect(api.updateEmail).toHaveBeenCalledExactlyOnceWith(1, { handlingStatus: 'pending_verification' });
    expect(api.closeEmail).not.toHaveBeenCalled();
    expect(result.current.actionLoading).toBe('spam');
    await act(async () => { pending.resolve(); await Promise.all(writes); });
    expect(events).toEqual(['patch:pending_verification', 'list:pending_verification', 'close', 'list:on_hold']);
    expect(api.closeEmail).toHaveBeenCalledExactlyOnceWith(1, { reason: 'no_reply', category: 'spam' });
    expect(server).toMatchObject({ status: 'resolved', folder: 'Junk', category: 'spam', handlingStatus: 'on_hold', isReplied: true });
    expect(row).toEqual(server);
    expect(detail).toEqual(server);
    expect(result.current.actionLoading).toBeNull();
});

it('serializes spam close across unmount and remount of the same email', async () => {
    const first = workflowFixture();
    let status!: Promise<void>;
    act(() => { status = first.result.current.handleStatusChange('pending_verification'); });
    first.unmount();
    const second = setup();
    const detail = { ...first.server };
    second.setEmail.mockImplementation((update: (value: EmailPatch) => EmailPatch) => Object.assign(detail, update(detail)));
    second.patch.mockImplementation((patch: EmailPatch) => Object.assign(first.row, patch));
    let close!: Promise<void>;
    act(() => { close = second.result.current.handleQuickClose('spam'); });
    const earlyCalls = api.closeEmail.mock.calls.length;
    await act(async () => { first.pending.resolve(); await Promise.all([status, close]); });
    expect(earlyCalls).toBe(0);
    expect(first.setEmail).not.toHaveBeenCalled();
    expect(first.events).toEqual(['patch:pending_verification', 'list:pending_verification', 'close']);
    expect(first.server).toMatchObject({ status: 'resolved', category: 'spam', handlingStatus: 'on_hold', isReplied: true });
    expect(detail).toEqual(first.server);
    expect(first.row).toEqual(first.server);
});

it('waits for all writes before reloading detail and skips a cancelled selection', async () => {
    vi.stubGlobal('fetch', async () => Response.json([]));
    api.getSenderNote.mockResolvedValue(null);
    const first = workflowFixture();
    const reads: string[] = [];
    api.getEmail.mockImplementation(async () => {
        reads.push(String(first.server.handlingStatus));
        return new Promise<Email>(() => {});
    });
    let status!: Promise<void>;
    act(() => { status = first.result.current.handleStatusChange('pending_verification'); });
    first.unmount();
    const cancelled = render(<MailDetail emailId="1" onClose={vi.fn()} />);
    cancelled.unmount();
    render(<MailDetail emailId="1" onClose={vi.fn()} />);
    const second = setup();
    await act(async () => {
        const close = second.result.current.handleQuickClose('spam');
        first.pending.resolve();
        await Promise.all([status, close]);
    });
    expect(reads).toEqual(['on_hold']);
    expect(api.getSenderNote).toHaveBeenCalledTimes(1);
    render(<MailDetail emailId="1" onClose={vi.fn()} />);
    expect(api.getEmail).toHaveBeenCalledTimes(2);
    expect(api.getSenderNote).toHaveBeenCalledTimes(2);
});

function sharedNotesFixture() {
    const save = deferred<void>();
    const refresh = vi.fn();
    const customerEmail = 'user@example.com';
    const accountId = 1;
    const key = accountId + ':' + customerEmail;
    const notes = new Map([[key, '原备注']]);
    const events: string[] = [];
    const noteData = (id: number) => ({ emailId: id, accountId, customerEmail,
        senderNote: { note: notes.get(key) }, historicalNotes: [] });
    vi.stubGlobal('fetch', async () => Response.json([]));
    api.getEmail.mockImplementation(async (id: number) => ({
        id, accountId, folder: id === 1 ? 'INBOX' : 'Sent', subject: '测试邮件 ' + id,
        direction: id === 1 ? 'incoming' : 'outgoing', from: id === 1 ? customerEmail : 'support@example.test',
        to: id === 1 ? 'support@example.test' : customerEmail, body: '正文',
        receivedAt: '2026-12-14T00:00:00Z', attachments: [], isRead: true, status: 'pending',
    }));
    api.getSenderNote.mockImplementation(async (id: number) => {
        events.push('read:' + id + ':' + notes.get(key));
        return noteData(id);
    });
    api.saveSenderNote.mockImplementation(async (id: number, text: string) => {
        events.push('start:' + id);
        if (id === 1) await save.promise;
        notes.set(key, text);
        events.push('saved:' + id);
        return { success: true, data: noteData(id) };
    });
    const detail = (id: string) => <MailDetail emailId={id} onClose={vi.fn()} onUpdate={refresh} />;
    return { save, refresh, events, detail, storedNote: () => notes.get(key) };
}

function editNote(container: HTMLElement, text: string) {
    const view = within(container);
    fireEvent.click(view.getByText('备注'));
    fireEvent.change(view.getByPlaceholderText('填写发件人通用备注...'), { target: { value: text } });
}

it.each(['switch back', 'remount', 'stay on B'])('reads the shared customer note after a pending save on %s', async scenario => {
    const { save, refresh, events, detail, storedNote } = sharedNotesFixture();
    const view = render(detail('1'));
    await screen.findByTitle('原备注');
    editNote(view.container, 'A 新备注');
    fireEvent.click(screen.getByText('保存'));
    view.rerender(detail('2'));
    await screen.findByText('测试邮件 2');
    const beforeSave = [...events];
    if (scenario === 'remount') {
        view.unmount();
        render(detail('1'));
    } else if (scenario === 'switch back') {
        view.rerender(detail('1'));
    }
    await act(async () => { save.resolve(); await save.promise; });
    expect(beforeSave).toEqual(['read:1:原备注', 'start:1']);
    expect(refresh).toHaveBeenCalledTimes(1);
    const id = scenario === 'stay on B' ? 2 : 1;
    expect(events).toEqual(['read:1:原备注', 'start:1', 'saved:1', 'read:' + id + ':A 新备注']);
    expect(screen.getByTitle('A 新备注')).toBeTruthy();
    expect(screen.queryByPlaceholderText('填写发件人通用备注...')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    if (scenario === 'stay on B') {
        editNote(view.container, 'B 新备注');
        fireEvent.click(screen.getByText('保存'));
        await screen.findByTitle('B 新备注');
        expect(storedNote()).toBe('B 新备注');
        expect(refresh).toHaveBeenCalledTimes(2);
        editNote(view.container, 'B 未保存草稿');
        view.rerender(detail('1'));
        await screen.findByTitle('B 新备注');
        expect(screen.queryByDisplayValue('B 未保存草稿')).toBeNull();
    }
});

it.each([true, false])('serializes two open editors for one customer (first save succeeds=%s)', async succeeds => {
    const { save, events, detail, storedNote, refresh } = sharedNotesFixture();
    const a = render(detail('1'));
    const b = render(detail('2'));
    await within(a.container).findByTitle('原备注');
    await within(b.container).findByTitle('原备注');
    editNote(a.container, 'A 新备注');
    editNote(b.container, 'B 新备注');
    fireEvent.click(within(a.container).getByText('保存'));
    fireEvent.click(within(b.container).getByText('保存'));
    const earlyCalls = api.saveSenderNote.mock.calls.length;
    a.unmount();
    await act(async () => {
        if (succeeds) save.resolve();
        else save.reject(new Error('保存 A 失败'));
    });
    expect(earlyCalls).toBe(1);
    expect(events.slice(2)).toEqual(succeeds ? ['start:1', 'saved:1', 'start:2', 'saved:2'] : ['start:1', 'start:2', 'saved:2']);
    expect(storedNote()).toBe('B 新备注');
    expect(refresh).toHaveBeenCalledTimes(succeeds ? 2 : 1);
    expect(screen.getByTitle('B 新备注')).toBeTruthy();
    expect(screen.queryByText('保存 A 失败')).toBeNull();
    expect(waitForPendingSenderNoteSaves()).toBeNull();
});

it('waits for a second save queued after a shared note read started waiting', async () => {
    const { save, events, detail } = sharedNotesFixture();
    const a = render(detail('1'));
    const b = render(detail('2'));
    await within(a.container).findByTitle('原备注');
    await within(b.container).findByTitle('原备注');
    editNote(a.container, 'A 新备注');
    editNote(b.container, 'B 新备注');
    fireEvent.click(within(a.container).getByText('保存'));
    a.rerender(detail('2'));
    fireEvent.click(within(b.container).getByText('保存'));
    await act(async () => { save.resolve(); });
    expect(events.slice(2)).toEqual(['start:1', 'saved:1', 'start:2', 'saved:2', 'read:2:B 新备注']);
    expect(within(a.container).getByTitle('B 新备注')).toBeTruthy();
});

it('does not serialize status and assignment changes with sender note saves', async () => {
    const { save, detail, events } = sharedNotesFixture();
    const a = render(detail('1'));
    await screen.findByTitle('原备注');
    const { result } = setup();
    const status = deferred<EmailPatch>();
    api.updateEmail.mockReturnValueOnce(status.promise);
    api.assignEmail.mockResolvedValueOnce({ id: 1, assignedTo: 4 });
    let change!: Promise<void>;
    act(() => { change = result.current.handleStatusChange('open'); });
    editNote(a.container, '新备注');
    fireEvent.click(screen.getByText('保存'));
    const started = [...events];
    await act(async () => {
        status.resolve({ id: 1, handlingStatus: 'open' });
        await change;
        await result.current.handleAssign(agent);
    });
    expect(started).toEqual(['read:1:原备注', 'start:1']);
    expect(api.assignEmail).toHaveBeenCalledExactlyOnceWith(1, 4);
    await act(async () => { save.resolve(); });
    expect(screen.getByTitle('新备注')).toBeTruthy();
});

it('publishes the committed first status for A after switching to B even if the queued status fails', async () => {
    const { result, rerender, patch, setEmail, row, server, pending } = workflowFixture();
    let writes!: Promise<void>[];
    await act(async () => {
        writes = [result.current.handleStatusChange('pending_verification'), result.current.handleStatusChange('on_hold')];
    });
    rerender(2);
    await act(async () => { pending.resolve(); await Promise.all(writes); });
    expect(api.updateEmail).toHaveBeenNthCalledWith(2, 1, { handlingStatus: 'on_hold' });
    expect(server.handlingStatus).toBe('pending_verification');
    expect(patch).toHaveBeenCalledExactlyOnceWith({ id: 1, handlingStatus: 'pending_verification', status: 'pending', isReplied: false });
    expect(row).toEqual(server);
    expect(setEmail).not.toHaveBeenCalled();
    expect(result.current.actionFeedback).toBeNull();
    expect(api.getEmail).not.toHaveBeenCalled();
});

it('preserves unread and the first status after a rejected second status without a detail GET', async () => {
    const { result, server, row, detail, pending, events } = workflowFixture();
    let writes!: Promise<void>[];
    await act(async () => {
        writes = [result.current.handleMarkRead(false), result.current.handleStatusChange('pending_verification'),
            result.current.handleStatusChange('on_hold')];
    });
    await act(async () => { pending.resolve(); await Promise.all(writes); });
    expect(api.getEmail).not.toHaveBeenCalled();
    expect(events).toEqual(['patch:false', 'list:false', 'patch:pending_verification', 'list:pending_verification', 'patch:on_hold']);
    expect(server).toMatchObject({ isRead: false, handlingStatus: 'pending_verification', isReplied: false });
    expect(row).toEqual(server);
    expect(detail).toEqual(server);
    expect(result.current.actionFeedback?.message).toContain('处理状态保存失败');
});

it('keeps other messages independent and still publishes the original move after A → B → A', async () => {
    const { result, rerender, setEmail, patch } = setup();
    const move = deferred<Partial<Email>>();
    api.updateEmail.mockReturnValueOnce(move.promise).mockResolvedValueOnce({ id: 2, category: 'billing' })
        .mockRejectedValueOnce(new Error('late failure'));
    let writes!: Promise<void>[];
    await act(async () => { writes = [result.current.handleMoveFolder(), result.current.handleCategoryChange('other')]; });
    rerender(2);
    await act(async () => { writes.push(result.current.handleCategoryChange('billing')); });
    expect(api.updateEmail).toHaveBeenNthCalledWith(2, 2, { category: 'billing' });
    expect(patch).toHaveBeenCalledExactlyOnceWith({ id: 2, category: 'billing' });
    rerender(1);
    await act(async () => { move.resolve({ id: 1, folder: 'Junk' }); await Promise.all(writes); });
    expect(setEmail).toHaveBeenCalledTimes(2);
    expect(patch).toHaveBeenLastCalledWith({ id: 1, folder: 'Junk' });
    expect(result.current.actionLoading).toBeNull();
    expect(result.current.actionFeedback).toBeNull();
    expect(api.getEmail).not.toHaveBeenCalled();
});

it('validates duplicate immediately when no write is pending', () => {
    const { result } = setup('pending_verification');
    act(() => { void result.current.handleQuickClose('duplicate'); });
    expect(result.current.actionFeedback?.message).toContain('回复-完结');
    expect(result.current.actionLoading).toBeNull();
    expect(api.closeEmail).not.toHaveBeenCalled();
});

it.each(['submit', 'duplicate'])('uses both committed fields for queued %s', async kind => {
    const { result } = setup('pending_verification');
    const category = deferred<EmailPatch>();
    api.updateEmail.mockReturnValueOnce(category.promise).mockResolvedValueOnce({ id: 1, handlingStatus: 'replied_closed' });
    const submit = vi.fn(async () => new Response());
    vi.stubGlobal('fetch', submit);
    api.closeEmail.mockResolvedValueOnce({ email: { id: 1, status: 'resolved' } });
    await act(async () => {
        const change = result.current.handleCategoryChange('billing');
        const status = result.current.handleStatusChange('replied_closed');
        const send = kind === 'submit' ? result.current.handleSubmitToTicket() : result.current.handleQuickClose('duplicate');
        expect(api.closeEmail).not.toHaveBeenCalled();
        expect(submit).not.toHaveBeenCalled();
        category.resolve({ id: 1, category: 'billing' });
        await Promise.all([change, status, send]);
    });
    if (kind === 'submit') {
        expect(submit).toHaveBeenCalledExactlyOnceWith('/api/emails/1/sync-to-tickets', expect.objectContaining({
            method: 'POST', body: JSON.stringify({ category: 'billing', status: 'replied_closed' }),
        }));
    } else {
        expect(api.closeEmail).toHaveBeenCalledExactlyOnceWith(1, { reason: 'duplicate', category: 'billing', handlingStatus: 'replied_closed' });
    }
});

it.each([
    ['submit', 'category', '请先选择问题类型'],
    ['submit', 'status', '请先选择处理状态'],
    ['duplicate', 'category', '重复邮件请先选择真实问题类型'],
    ['duplicate', 'status', '重复邮件请先选择处理状态“回复-完结”'],
])('blocks %s after rejected %s instead of using the old value', async (kind, field, message) => {
    const { result } = setup();
    const submit = vi.fn(async () => new Response());
    vi.stubGlobal('fetch', submit);
    api.updateEmail.mockRejectedValueOnce(new Error('rejected'));
    await act(async () => {
        const change = field === 'category' ? result.current.handleCategoryChange('billing') : result.current.handleStatusChange('open');
        const send = kind === 'submit' ? result.current.handleSubmitToTicket() : result.current.handleQuickClose('duplicate');
        await Promise.all([change, send]);
    });
    expect(api.closeEmail).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(result.current.actionFeedback?.message).toBe(message);
    expect(result.current.submitLoading).toBe(false);
    expect(result.current.actionLoading).toBeNull();
});

it('uses refreshed fields during a pending read and drops the snapshot when the queue drains', async () => {
    const read = deferred<EmailPatch>();
    api.updateEmail.mockReturnValueOnce(read.promise).mockResolvedValueOnce({ id: 1, category: 'billing' });
    api.closeEmail.mockResolvedValue({ email: { id: 1 } });
    const { result, rerender } = renderHook((category: string) => useMailDetailActions({
        email: { id: 1, category, handlingStatus: 'replied_closed' } as Email,
        emailId: '1', setEmail: vi.fn(), onEmailPatched: vi.fn(), categories: [],
    }), { initialProps: 'support' });
    let writes!: Promise<void>[];
    act(() => { writes = [result.current.handleMarkRead(false), result.current.handleQuickClose('duplicate')]; });
    rerender('returns');
    await act(async () => { read.resolve({ id: 1, isRead: false }); await Promise.all(writes); });
    expect(api.closeEmail).toHaveBeenCalledWith(1, expect.objectContaining({ category: 'returns' }));
    await act(async () => result.current.handleCategoryChange('billing'));
    rerender('other');
    await act(async () => result.current.handleQuickClose('duplicate'));
    expect(api.closeEmail).toHaveBeenLastCalledWith(1, expect.objectContaining({ category: 'other' }));
});

it('waits to open the submit confirmation when a missing category is being saved', async () => {
    const { result } = setup('replied_closed', null);
    const category = deferred<EmailPatch>();
    api.updateEmail.mockReturnValueOnce(category.promise);
    await act(async () => {
        const change = result.current.handleCategoryChange('billing');
        const open = result.current.handleOpenSubmitConfirm();
        expect(result.current.showSubmitConfirm).toBe(false);
        category.resolve({ id: 1, category: 'billing' });
        await Promise.all([change, open]);
    });
    expect(result.current.showSubmitConfirm).toBe(true);
    expect(result.current.actionFeedback).toBeNull();
});

it('does not reopen a pending submit confirmation after A → B → A', async () => {
    const { result, rerender } = setup('replied_closed', null);
    const category = deferred<EmailPatch>();
    api.updateEmail.mockReturnValueOnce(category.promise);
    let requests!: Promise<void>[];
    act(() => { requests = [result.current.handleCategoryChange('billing'), result.current.handleOpenSubmitConfirm()]; });
    rerender(2);
    rerender(1);
    await act(async () => { category.resolve({ id: 1, category: 'billing' }); await Promise.all(requests); });
    expect(result.current.showSubmitConfirm).toBe(false);
    expect(result.current.actionFeedback).toBeNull();
});

it.each([true, false])('marks the actual folder read after a queued move (success=%s)', async succeeds => {
    const { result, patch, setEmail, refresh } = setup();
    const move = deferred<void>();
    const server = { id: 1, folder: 'INBOX', isRead: false };
    const row = { ...server };
    const detail = { ...server };
    patch.mockImplementation((change: EmailPatch) => Object.assign(row, change));
    setEmail.mockImplementation((update: (value: EmailPatch) => EmailPatch) => Object.assign(detail, update(detail)));
    api.updateEmail.mockImplementationOnce(async () => {
        await move.promise;
        if (!succeeds) throw new Error('move failed');
        server.folder = '垃圾邮件';
        return { ...server };
    });
    api.markAllAsRead.mockImplementationOnce(async (folder: string) => {
        if (folder === server.folder) server.isRead = true;
    });
    await act(async () => {
        const moving = result.current.handleMoveFolder();
        const reading = result.current.handleMarkAllRead();
        expect(api.markAllAsRead).not.toHaveBeenCalled();
        move.resolve();
        await Promise.all([moving, reading]);
    });
    expect(api.markAllAsRead).toHaveBeenCalledExactlyOnceWith(succeeds ? '垃圾邮件' : 'INBOX', 2);
    expect(server.isRead).toBe(true);
    expect(row).toEqual(server);
    expect(detail).toEqual(server);
    expect(refresh).toHaveBeenCalledTimes(1);
});

it('orders assignment, bulk read, submit and duplicate behind a failed move without blocking copy', async () => {
    const { result, patch, refresh } = setup();
    const move = deferred<Email>();
    const calls: string[] = [];
    const copy = vi.fn(async () => {});
    vi.stubGlobal('navigator', { clipboard: { writeText: copy } });
    api.updateEmail.mockReturnValueOnce(move.promise);
    api.assignEmail.mockImplementationOnce(async () => { calls.push('assign'); return { id: 1, assignedTo: 4 }; });
    api.markAllAsRead.mockImplementationOnce(async () => { calls.push('bulk'); });
    const submit = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => {
        calls.push('submit');
        return new Response();
    });
    vi.stubGlobal('fetch', submit);
    api.closeEmail.mockImplementationOnce(async () => { calls.push('duplicate'); return { email: { id: 1, status: 'resolved' } }; });
    let requests!: Promise<void>[];
    await act(async () => {
        requests = [result.current.handleMoveFolder(), result.current.handleAssign(agent), result.current.handleMarkAllRead(),
            result.current.handleSubmitToTicket(), result.current.handleQuickClose('duplicate')];
        await result.current.copyEmailToClipboard('sender@example.test', '发件人');
    });
    expect(copy).toHaveBeenCalledExactlyOnceWith('sender@example.test');
    expect(calls).toEqual([]);
    expect(result.current.actionLoading).toBe('duplicate');
    await act(async () => { move.reject(new Error('failed')); await Promise.all(requests); });
    expect(calls).toEqual(['assign', 'bulk', 'submit', 'duplicate']);
    expect(api.markAllAsRead).toHaveBeenCalledExactlyOnceWith('INBOX', 2);
    expect(submit.mock.calls[0][0]).toBe('/api/emails/1/sync-to-tickets');
    expect(JSON.parse(String(submit.mock.calls[0][1].body))).toEqual({ category: 'support', status: 'replied_closed' });
    expect(api.closeEmail).toHaveBeenCalledExactlyOnceWith(1, { reason: 'duplicate', category: 'support', handlingStatus: 'replied_closed' });
    expect(patch.mock.calls).toEqual([[{ id: 1, assignedTo: 4 }], [{ id: 1, isRead: true }], [{ id: 1, status: 'resolved' }]]);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(result.current.submitLoading).toBe(false);
    expect(result.current.assignmentAction).toBeNull();
    expect(result.current.actionLoading).toBeNull();
});

it('does not clear the newer unassign spinner or show a stale assignment error', async () => {
    const { result, patch } = setup();
    const older = deferred<Email>();
    const newer = deferred<Partial<Email>>();
    api.assignEmail.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    let second!: Promise<void>;
    await act(async () => {
        const first = result.current.handleAssign(agent);
        second = result.current.handleUnassign();
        expect(api.assignEmail).toHaveBeenCalledExactlyOnceWith(1, 4);
        older.reject(new Error('late'));
        await first;
    });
    expect(result.current.assignmentAction).toBe('unassign');
    expect(api.assignEmail).toHaveBeenNthCalledWith(2, 1, null);
    expect(result.current.actionFeedback).toBeNull();
    expect(result.current.assignError).toBeNull();
    const unassigned = { id: 1, status: 'pending', assignedTo: null, assignee: null };
    await act(async () => { newer.resolve(unassigned); await second; });
    expect(patch).toHaveBeenCalledExactlyOnceWith(unassigned);
});

it('clears submit state on switch and suppresses late failures from all action families', async () => {
    const { result, rerender, setEmail } = setup();
    const pending = deferred<never>();
    vi.stubGlobal('fetch', () => pending.promise);
    api.updateEmail.mockReturnValueOnce(pending.promise).mockReturnValueOnce(pending.promise);
    api.markAllAsRead.mockReturnValueOnce(pending.promise);
    api.closeEmail.mockReturnValueOnce(pending.promise);
    await act(async () => result.current.handleOpenSubmitConfirm());
    let requests!: Promise<void>[];
    act(() => {
        requests = [result.current.handleSubmitToTicket(), result.current.handleMarkRead(false),
            result.current.handleMarkAllRead(), result.current.handleQuickClose('spam'), result.current.handleCategoryChange('x')];
    });
    rerender(2);
    expect(result.current.submitLoading).toBe(false);
    expect(result.current.showSubmitConfirm).toBe(false);
    await act(async () => { pending.reject(new Error('late')); await Promise.all(requests); });
    expect(result.current.actionFeedback).toBeNull();
    expect(setEmail).not.toHaveBeenCalled();
});

it('uses local feedback and does not let an old timer clear new feedback', async () => {
    vi.useFakeTimers();
    const { result, rerender } = setup();
    api.updateEmail.mockRejectedValueOnce(new Error()).mockRejectedValueOnce(new Error());
    await act(async () => result.current.handleMarkRead(false));
    expect(result.current.actionFeedback?.type).toBe('error');
    act(() => vi.advanceTimersByTime(2000));
    rerender(2);
    await act(async () => result.current.handleCategoryChange('test'));
    act(() => vi.advanceTimersByTime(700));
    expect(result.current.actionFeedback?.message).toContain('问题类型');
    act(() => vi.advanceTimersByTime(2000));
    expect(result.current.actionFeedback).toBeNull();
});

it('keeps assignment modal open and refreshes candidate list on INVALID_ASSIGNEE', async () => {
    const { result } = setup();
    const refreshedAgents: Agent[] = [{
        id: 1,
        displayName: '客服甲',
        username: 'cs1',
        group: { id: '10', name: '客服组', kind: 'customer_service' },
        position: 'member',
        todayAssignedCount: 2,
    }];
    api.getAgents
        .mockResolvedValueOnce([{
            id: 27,
            displayName: '支持乙',
            username: 'sup27',
            group: { id: '20', name: '支持组', kind: 'support' },
            position: null,
            todayAssignedCount: 0,
        }, ...refreshedAgents])
        .mockResolvedValueOnce(refreshedAgents);
    api.assignEmail.mockRejectedValueOnce(Object.assign(
        new Error('该人员当前无法接收指派，请重新选择'),
        { status: 400, code: 'INVALID_ASSIGNEE' }
    ));

    await act(async () => result.current.setShowAssignModal(true));
    expect(result.current.agents).toHaveLength(2);

    await act(async () => {
        await result.current.handleAssign({
            id: 27,
            displayName: '支持乙',
            username: 'sup27',
            group: { id: '20', name: '支持组', kind: 'support' },
            position: null,
            todayAssignedCount: 0,
        });
    });

    expect(result.current.showAssignModal).toBe(true);
    expect(result.current.assignError).toBe('该人员当前无法接收指派，请重新选择');
    expect(api.getAgents).toHaveBeenCalledTimes(2);
    expect(result.current.agents).toEqual(refreshedAgents);
});

it('does not fetch or show AI 建议 in MailDetail for non-root users, and hides it when switching from root to non-root', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json([])));
    api.getEmail.mockResolvedValue({
        id: 42,
        messageId: '<msg-42@example.com>',
        accountId: 1,
        folder: 'INBOX',
        from: 'customer@example.com',
        fromName: 'Customer',
        to: 'support@example.com',
        subject: 'Need help',
        body: 'Hello',
        preview: 'Hello',
        receivedAt: '2026-12-23T00:00:00.000Z',
        direction: 'incoming',
        isRead: true,
        hasAttachment: false,
        attachments: [],
        status: 'pending',
        handlingStatus: 'open',
        category: 'support',
        assignedTo: null,
    } satisfies Email);
    api.getSenderNote.mockResolvedValue(null);
    const forEmailSpy = vi.spyOn(replySuggestionsApi, 'forEmail').mockResolvedValue(null);

    const baseUser: CurrentUser = {
        id: 2,
        username: 'cs1',
        displayName: '客服',
        role: 'agent',
        department: 'agent',
        avatar: null,
        authorization: {
            state: 'ready',
            isRoot: false,
            group: { id: 'customer_service', key: 'customer_service', kind: 'customer_service', name: '客服组' },
            position: 'member',
            effectivePermissionKeys: ['email:view', 'knowledge:chat:use'],
            sources: [],
            authorizationVersion: '1',
        },
    };
    const rootUser: CurrentUser = {
        ...baseUser,
        id: 1,
        role: 'superadmin',
        authorization: { ...baseUser.authorization, isRoot: true },
    };

    const { rerender } = render(<MailDetail emailId="42" user={baseUser} onClose={vi.fn()} />);

    expect(await screen.findByTitle('知识库')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /AI 建议/ })).toBeNull();
    expect(forEmailSpy).not.toHaveBeenCalled();

    rerender(<MailDetail emailId="42" user={rootUser} onClose={vi.fn()} />);

    const suggestButton = await screen.findByRole('button', { name: /AI 建议/ });
    expect(forEmailSpy).toHaveBeenCalledTimes(1);
    fireEvent.click(suggestButton);
    expect(await screen.findByRole('region', { name: 'AI 建议回复' })).toBeTruthy();

    rerender(<MailDetail emailId="42" user={baseUser} onClose={vi.fn()} />);

    expect(screen.getByTitle('知识库')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /AI 建议/ })).toBeNull();
    expect(screen.queryByRole('region', { name: 'AI 建议回复' })).toBeNull();
    expect(forEmailSpy).toHaveBeenCalledTimes(1);
});
