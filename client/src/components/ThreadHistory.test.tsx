// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api, type Email } from '../api/client';
import MailDetail from './MailDetail';
import ThreadHistory from './ThreadHistory';

const message: Email = {
    id: 1, messageId: 'test', accountId: 1, folder: 'INBOX', from: 'sender@example.test', fromName: 'Customer',
    to: 'support@example.test', subject: '退款', body: '退款进展', preview: '', receivedAt: '2026-05-02', isRead: true,
    hasAttachment: false, attachments: [], status: 'open', assignedTo: null,
};
const note = { emailId: 1, accountId: 1, customerEmail: message.from, disabledReason: null,
    senderNote: null, historicalNotes: [], hasMoreHistoricalNotes: false };

beforeEach(() => {
    vi.spyOn(api, 'getEmail').mockImplementation(async id => ({ ...message, id, subject: '退款 ' + id }));
    vi.spyOn(api, 'getEmailThread').mockResolvedValue({ emailId: 1, results: [], count: 0 });
    vi.spyOn(api, 'getSenderNote').mockResolvedValue(note);
    vi.spyOn(api, 'getSameSenderEmails').mockResolvedValue({ emails: [], count: 0 });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json([])));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('uses only the parent thread request and keeps the current message readable during retry', async () => {
    vi.mocked(api.getEmailThread).mockRejectedValueOnce(new Error('offline'));
    const patch = vi.fn();
    render(<MailDetail emailId="1" onClose={vi.fn()} onEmailPatched={patch} />);
    await screen.findByText(/往来记录加载失败/);
    expect(screen.getByText('退款进展')).toBeTruthy();
    expect(patch).toHaveBeenCalledExactlyOnceWith({ id: 1, isRead: true });
    expect(api.getEmailThread).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByText('重试'));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(api.getEmailThread).toHaveBeenCalledTimes(2);
    expect(api.getEmail).toHaveBeenCalledOnce();
});

it('supports an independent retry when rendered without prefetch', async () => {
    vi.mocked(api.getEmailThread).mockRejectedValueOnce(new Error('offline'));
    render(<ThreadHistory emailId={1} />);
    fireEvent.click(await screen.findByText('重试'));
    await waitFor(() => expect(screen.queryByText(/往来记录加载失败/)).toBeNull());
    expect(api.getEmailThread).toHaveBeenCalledTimes(2);
});

it('loads the next email immediately but waits for a late save before enabling its note editor', async () => {
    let finish!: () => void;
    vi.spyOn(api, 'saveSenderNote').mockImplementation(() => new Promise(resolve => {
        finish = () => resolve({ success: true, data: note, senderNote: null });
    }));
    const refresh = vi.fn();
    const tree = (id: string) => <MailDetail emailId={id} onClose={vi.fn()} onUpdate={refresh} />;
    const view = render(tree('1'));
    const edit = async (id: number) => {
        await screen.findByText('退款 ' + id);
        fireEvent.click(screen.getByText('备注'));
        const input = await screen.findByPlaceholderText('填写发件人通用备注...');
        fireEvent.change(input, { target: { value: '新备注 ' + id } });
    };
    await edit(1);
    fireEvent.click(screen.getByText('保存'));
    view.rerender(tree('2'));
    await screen.findByText('退款 2');
    expect(screen.getByTitle('备注加载中...').hasAttribute('disabled')).toBe(true);
    expect(api.getSenderNote).toHaveBeenCalledOnce();
    await act(async () => finish());
    await edit(2);
    expect(api.getSenderNote).toHaveBeenCalledTimes(2);
    expect(screen.getByDisplayValue('新备注 2')).toBeTruthy();
    expect(refresh).toHaveBeenCalledOnce();
});

it('loads a collapsed historical member through the read-only thread view', async () => {
    const { default: History } = await import('./ThreadHistory');
    const item = { ...message, id: 9, fromName:'Historical',body:'Full historical content' };
    const get = vi.spyOn(api, 'getThreadItem').mockResolvedValue(item);
    vi.spyOn(api,'getThreadSummary').mockRejectedValue(new Error('not available'));
    const tree=render(<History emailId={message.id} prefetchedThread={{emailId:message.id,loading:false,error:null,
        items:[message,{...item,summaryOnly:true,preview:'short preview'}]}}/>);
    expect(get).not.toHaveBeenCalled();
    fireEvent.click(tree.container.querySelectorAll('.thread-history-item-header')[1]);
    await screen.findByText('Full historical content');
    expect(get).toHaveBeenCalledWith(message.id,9,expect.any(AbortSignal));
    expect(api.getEmail).not.toHaveBeenCalled();
});
