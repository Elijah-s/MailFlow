// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Email } from '../api/client';
import { api } from '../api/client';
import ForwardEditor from './ForwardEditor';

const editor = {
    getHTML: vi.fn(() => '<p>Forward body</p>'),
    chain: vi.fn(() => ({
        focus() { return this; },
        run() { return true; },
    })),
};

vi.mock('@tiptap/react', () => ({
    useEditor: () => editor,
    EditorContent: () => <div data-testid="editor-content" />,
}));
vi.mock('@tiptap/starter-kit', () => ({ default: { configure: () => ({}) } }));
vi.mock('@tiptap/extension-image', () => ({ default: {} }));
vi.mock('@tiptap/extension-placeholder', () => ({ default: { configure: () => ({}) } }));
vi.mock('../api/client', async importOriginal => {
    const actual = await importOriginal<typeof import('../api/client')>();
    return {
        ...actual,
        api: {
            ...actual.api,
            forwardEmail: vi.fn().mockResolvedValue({ success: true, messageId: 'forwarded-1' }),
            getInlineImageToken: vi.fn().mockResolvedValue('inline-tok-1'),
        },
    };
});

const email: Email = {
    id: 102,
    messageId: 'msg-102',
    accountId: 3,
    folder: 'INBOX',
    from: 'customer@example.com',
    fromName: 'Customer',
    to: 'support@example.com',
    subject: 'Question',
    body: 'Original',
    preview: 'Original',
    receivedAt: '2026-07-21T00:00:00.000Z',
    isRead: false,
    hasAttachment: false,
    attachments: [],
    status: 'open',
    assignedTo: null,
};

function renderEditor(onSent = vi.fn()) {
    const view = render(<ForwardEditor email={email} onClose={vi.fn()} onSent={onSent} />);
    fireEvent.change(screen.getByPlaceholderText('输入收件人邮箱地址，支持自动完成'), {
        target: { value: 'recipient@example.com' },
    });
    return { ...view, onSent };
}

beforeEach(() => {
    localStorage.setItem('token', 'session-token');
    vi.mocked(api.forwardEmail).mockClear();
});

afterEach(() => {
    cleanup();
    localStorage.clear();
});

describe('ForwardEditor send safety', () => {
    it('blocks duplicate confirmation events synchronously', async () => {
        let completeRequest: ((value: { success: boolean; messageId: string }) => void) | undefined;
        vi.mocked(api.forwardEmail).mockImplementationOnce(() => new Promise(resolve => {
            completeRequest = resolve;
        }));
        const { onSent } = renderEditor();

        fireEvent.click(screen.getByRole('button', { name: '转发' }));
        const confirmButton = await screen.findByRole('button', { name: '确认转发' });
        act(() => {
            confirmButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            confirmButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });

        await waitFor(() => expect(api.forwardEmail).toHaveBeenCalledTimes(1));
        const closeButton = screen.getByTitle('关闭') as HTMLButtonElement;
        expect(closeButton.disabled).toBe(true);
        expect(vi.mocked(api.forwardEmail).mock.calls[0][3]).toMatch(
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
        );
        completeRequest?.({ success: true, messageId: 'forwarded-once' });
        await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
    });

    it('reuses the idempotency key after the editor unmounts during an unconfirmed send', async () => {
        let completeFirstRequest: ((value: { success: boolean; messageId: string }) => void) | undefined;
        vi.mocked(api.forwardEmail)
            .mockImplementationOnce(() => new Promise(resolve => {
                completeFirstRequest = resolve;
            }))
            .mockResolvedValueOnce({ success: true, messageId: 'replayed-forward' });

        const firstEditor = renderEditor();
        fireEvent.click(screen.getByRole('button', { name: '转发' }));
        fireEvent.click(await screen.findByRole('button', { name: '确认转发' }));
        await waitFor(() => expect(api.forwardEmail).toHaveBeenCalledTimes(1));
        const firstKey = vi.mocked(api.forwardEmail).mock.calls[0][3];
        firstEditor.unmount();

        const { onSent } = renderEditor();
        fireEvent.click(screen.getByRole('button', { name: '转发' }));
        fireEvent.click(await screen.findByRole('button', { name: '确认转发' }));

        await waitFor(() => expect(api.forwardEmail).toHaveBeenCalledTimes(2));
        expect(vi.mocked(api.forwardEmail).mock.calls[1][3]).toBe(firstKey);
        completeFirstRequest?.({ success: true, messageId: 'original-forward' });
        await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
    });

    it('reuses the original idempotency key after an ambiguous network failure', async () => {
        vi.mocked(api.forwardEmail)
            .mockRejectedValueOnce(new TypeError('network disconnected'))
            .mockResolvedValueOnce({ success: true, messageId: 'forwarded-after-retry' });
        const { onSent } = renderEditor();

        fireEvent.click(screen.getByRole('button', { name: '转发' }));
        fireEvent.click(await screen.findByRole('button', { name: '确认转发' }));
        await screen.findByText('network disconnected');

        fireEvent.click(screen.getByRole('button', { name: '转发' }));
        fireEvent.click(await screen.findByRole('button', { name: '确认转发' }));

        await waitFor(() => expect(api.forwardEmail).toHaveBeenCalledTimes(2));
        expect(vi.mocked(api.forwardEmail).mock.calls[0][3]).toBe(
            vi.mocked(api.forwardEmail).mock.calls[1][3],
        );
        await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
    });

    it('sends forwardVersion=2 with cover note only and blocks send while migrated inline images fail to load', async () => {
        const refId = '11111111-2222-4333-8444-555555555555';
        const migratedEmail: Email = {
            ...email,
            id: 205,
            htmlBody: `<p>Customer shot</p><img src="/api/uploads/mail-inline/${refId}">`,
        };
        vi.mocked(api.getInlineImageToken).mockRejectedValueOnce(new Error('token failed'));

        render(<ForwardEditor email={migratedEmail} onClose={vi.fn()} onSent={vi.fn()} />);
        fireEvent.change(screen.getByPlaceholderText('输入收件人邮箱地址，支持自动完成'), {
            target: { value: 'recipient@example.com' },
        });

        await screen.findByText('图片加载失败');
        fireEvent.click(screen.getByRole('button', { name: '转发' }));
        expect(await screen.findByText('原邮件内嵌图片校验或加载失败，请点击重试加载后再转发')).toBeTruthy();
        expect(api.forwardEmail).not.toHaveBeenCalled();

        // Retry succeeds -> wait for preview img to receive tokenized src, then simulate <img> 404/decode error (P2-4)
        vi.mocked(api.getInlineImageToken).mockResolvedValueOnce('inline-tok-ok');
        fireEvent.click(screen.getByText('重试'));
        await waitFor(() => {
            const img = document.querySelector('.forward-original-preview-body img') as HTMLImageElement | null;
            expect(img?.getAttribute('src')).toContain('inline-tok-ok');
        });

        const previewImg = document.querySelector('.forward-original-preview-body img') as HTMLImageElement;
        fireEvent.error(previewImg);
        await screen.findByText('图片加载失败');
        fireEvent.click(screen.getByRole('button', { name: '转发' }));
        expect(await screen.findByText('原邮件内嵌图片校验或加载失败，请点击重试加载后再转发')).toBeTruthy();
        expect(api.forwardEmail).not.toHaveBeenCalled();

        // Image loads cleanly -> Forward v2 send succeeds
        fireEvent.load(previewImg);
        await waitFor(() => expect(screen.queryByText('图片加载失败')).toBeNull());

        fireEvent.click(screen.getByRole('button', { name: '转发' }));
        fireEvent.click(await screen.findByRole('button', { name: '确认转发' }));
        await waitFor(() => expect(api.forwardEmail).toHaveBeenCalledTimes(1));
        expect(vi.mocked(api.forwardEmail).mock.calls[0][4]).toEqual({ forwardVersion: 2 });
    });

    it('uses freshly fetched retry token over stale prop token and blocks confirmSend if image fails while dialog is open', async () => {
        const refId = '22222222-3333-4444-8555-666666666666';
        const migratedEmail: Email = {
            ...email,
            id: 206,
            htmlBody: `<p>Shot</p><img src="/api/uploads/mail-inline/${refId}">`,
        };

        render(
            <ForwardEditor
                email={migratedEmail}
                inlineImageToken="stale-prop-token"
                onClose={vi.fn()}
                onSent={vi.fn()}
            />,
        );
        fireEvent.change(screen.getByPlaceholderText('输入收件人邮箱地址，支持自动完成'), {
            target: { value: 'recipient@example.com' },
        });

        const initialImg = document.querySelector('.forward-original-preview-body img') as HTMLImageElement;
        expect(initialImg.getAttribute('src')).toContain('stale-prop-token');

        // Stale prop token fails -> click Retry -> fresh token MUST replace stale prop token in <img src>
        fireEvent.error(initialImg);
        await screen.findByText('图片加载失败');

        vi.mocked(api.getInlineImageToken).mockResolvedValueOnce('fresh-retry-token');
        fireEvent.click(screen.getByText('重试'));

        await waitFor(() => {
            const refreshedImg = document.querySelector('.forward-original-preview-body img') as HTMLImageElement | null;
            expect(refreshedImg?.getAttribute('src')).toContain('fresh-retry-token');
            expect(refreshedImg?.getAttribute('src')).not.toContain('stale-prop-token');
        });

        // Open confirm modal, then image fails while modal is open -> confirmSend MUST block sending
        fireEvent.click(screen.getByRole('button', { name: '转发' }));
        const confirmBtn = await screen.findByRole('button', { name: '确认转发' });

        const refreshedImg = document.querySelector('.forward-original-preview-body img') as HTMLImageElement;
        fireEvent.error(refreshedImg);
        await screen.findByText('图片加载失败');

        fireEvent.click(confirmBtn);
        expect(await screen.findByText('原邮件内嵌图片校验或加载失败，请点击重试加载后再转发')).toBeTruthy();
        expect(api.forwardEmail).not.toHaveBeenCalled();
    });
});
