// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import RichReplyEditor from './RichReplyEditor';
import { api, type Email } from '../api/client';
import { getScopedOutboundSendIntent } from '../utils/outboundSendIntent';

const editor = {
    getHTML: vi.fn(() => '<p>Reply body</p>'),
    getText: () => 'Reply body',
    isActive: () => false,
    commands: {
        setContent: vi.fn(),
    },
    chain: () => ({
        focus() { return this; },
        toggleBold() { return this; },
        toggleItalic() { return this; },
        toggleBulletList() { return this; },
        toggleOrderedList() { return this; },
        setImage() { return this; },
        setContent() { return this; },
        run() { return true; },
    }),
};

vi.mock('@tiptap/react', () => ({
    useEditor: () => editor,
    EditorContent: () => <div data-testid="editor-content" />,
}));
vi.mock('@tiptap/starter-kit', () => ({ default: { configure: () => ({}) } }));
vi.mock('@tiptap/extension-image', () => ({ default: {} }));
vi.mock('@tiptap/extension-placeholder', () => ({ default: { configure: () => ({}) } }));
vi.mock('./ReplyFaqSidebar', () => ({ default: () => null }));
vi.mock('../utils/scopedAccessToken', () => ({
    requestScopedAccessToken: vi.fn().mockResolvedValue('upload-token'),
}));
vi.mock('../api/client', async importOriginal => {
    const actual = await importOriginal<typeof import('../api/client')>();
    return {
        ...actual,
        api: {
            ...actual.api,
            replyToEmail: vi.fn().mockResolvedValue({ success: true, messageId: 'sent-1' }),
            smartPolishTextStream: vi.fn().mockResolvedValue({
                polished: 'Polished reply',
                detectedLanguage: 'English',
                targetLanguage: 'English',
                original: 'Reply body',
            }),
        },
    };
});

type UploadMode = 'success' | 'failure' | 'deferred';

class MockUploadWebSocket {
    static OPEN = 1;
    static mode: UploadMode = 'success';
    static deferredCompletions: Array<() => void> = [];

    readyState = MockUploadWebSocket.OPEN;
    bufferedAmount = 0;
    binaryType = '';
    onopen: (() => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;

    constructor() {
        window.setTimeout(() => this.onopen?.(), 0);
    }

    send(data: string | ArrayBuffer) {
        if (typeof data === 'string') {
            const start = JSON.parse(data) as { uploadId: string };
            window.setTimeout(() => this.emit({ type: 'ready', uploadId: start.uploadId }), 0);
            return;
        }

        const complete = () => {
            if (MockUploadWebSocket.mode === 'failure') {
                this.emit({ type: 'error', error: '不支持的文件内容' });
                return;
            }
            this.emit({
                type: 'complete',
                file: {
                    url: '/api/uploads/managed-clip.mp4',
                    accessToken: 'file-token',
                    filename: 'clip.mp4',
                    size: data.byteLength,
                    mimetype: 'video/mp4',
                },
            });
        };
        if (MockUploadWebSocket.mode === 'deferred') {
            MockUploadWebSocket.deferredCompletions.push(complete);
            return;
        }
        window.setTimeout(complete, 0);
    }

    close() {
        this.readyState = 3;
        window.setTimeout(() => this.onclose?.(), 0);
    }

    private emit(payload: unknown) {
        this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
    }
}

const email: Email = {
    id: 101,
    messageId: 'msg-101',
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

function renderEditor(overrides: { onSent?: () => void; onClose?: () => void; canUseAiAssist?: boolean } = {}) {
    return render(
        <RichReplyEditor
            email={email}
            canUseAiAssist={overrides.canUseAiAssist ?? true}
            canUseReplyFaq={false}
            canManageReplyFaq={false}
            onClose={overrides.onClose || vi.fn()}
            onSent={overrides.onSent || vi.fn()}
        />
    );
}

function selectMp4() {
    const picker = screen.getByTitle('添加附件').querySelector('input');
    if (!picker) throw new Error('attachment picker missing');
    const file = new File([new Uint8Array(20)], 'clip.mp4', { type: 'video/mp4' });
    fireEvent.change(picker, { target: { files: [file] } });
}

function selectAttachment(file: File) {
    const picker = screen.getByTitle('添加附件').querySelector('input');
    if (!picker) throw new Error('attachment picker missing');
    fireEvent.change(picker, { target: { files: [file] } });
}

beforeEach(() => {
    localStorage.setItem('token', 'session-token');
    MockUploadWebSocket.mode = 'success';
    MockUploadWebSocket.deferredCompletions = [];
    editor.getHTML.mockReturnValue('<p>Reply body</p>');
    vi.stubGlobal('WebSocket', MockUploadWebSocket);
    vi.mocked(api.replyToEmail).mockClear();
    vi.mocked(api.smartPolishTextStream).mockClear();
});

afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.unstubAllGlobals();
});

describe('RichReplyEditor attachments', () => {
    it('uploads MP4, confirms ready-only count and sends a managed attachment path', async () => {
        const onSent = vi.fn();
        const onClose = vi.fn();
        renderEditor({ onSent, onClose });
        selectMp4();

        expect(screen.getByRole('button', { name: '发送' }).hasAttribute('disabled')).toBe(true);
        await screen.findByText('已上传');
        expect(screen.getByRole('button', { name: '发送' }).hasAttribute('disabled')).toBe(false);

        fireEvent.click(screen.getByRole('button', { name: '发送' }));
        expect(await screen.findByText('1 个文件')).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: '确认发送' }));

        await waitFor(() => expect(api.replyToEmail).toHaveBeenCalledTimes(1));
        expect(api.replyToEmail).toHaveBeenCalledWith(
            email.id,
            '<p>Reply body</p>',
            true,
            [{
                filename: 'clip.mp4',
                path: 'uploads/managed-clip.mp4',
                size: 20,
                contentType: 'video/mp4',
            }],
            [],
            'Re: Question',
            expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i),
            undefined,
        );
        expect(onSent).toHaveBeenCalledTimes(1);
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('keeps upload failures on the file row and blocks send until removal', async () => {
        MockUploadWebSocket.mode = 'failure';
        renderEditor();
        selectMp4();

        await screen.findByText('上传失败');
        expect(screen.getByRole('alert').textContent).toContain('不支持的文件内容');
        expect(screen.queryByText('附件上传失败：不支持的文件内容', { selector: '.reply-error' })).toBeNull();
        expect(screen.getByRole('button', { name: '发送' }).hasAttribute('disabled')).toBe(true);

        fireEvent.click(screen.getByRole('button', { name: '移除附件 clip.mp4' }));
        expect(screen.queryByText('上传失败')).toBeNull();
        expect(screen.getByRole('button', { name: '发送' }).hasAttribute('disabled')).toBe(false);
    });

    it('rejects oversized files before upload and announces the global error', async () => {
        renderEditor();
        const oversized = new File([new Uint8Array(1)], 'large.mp4', { type: 'video/mp4' });
        Object.defineProperty(oversized, 'size', { value: 25 * 1024 * 1024 + 1 });

        selectAttachment(oversized);

        const alert = await screen.findByRole('alert');
        expect(alert.textContent).toContain('超过大小限制');
        expect(alert.textContent).toContain('最大 25MB');
        expect(alert.textContent).toContain('large.mp4');
        expect(screen.queryByText('上传中')).toBeNull();
    });

    it('rejects a new selection when added attachments plus the selection exceed 25MB', async () => {
        MockUploadWebSocket.mode = 'deferred';
        renderEditor();
        const existing = new File([new Uint8Array(1)], 'kept.mp4', { type: 'video/mp4' });
        Object.defineProperty(existing, 'size', { value: 20 * 1024 * 1024 });
        selectAttachment(existing);
        await screen.findByText('上传中');

        const extra = new File([new Uint8Array(1)], 'extra.mp4', { type: 'video/mp4' });
        Object.defineProperty(extra, 'size', { value: 6 * 1024 * 1024 });
        selectAttachment(extra);

        const alert = await screen.findByRole('alert');
        expect(alert.textContent).toContain('附件总大小不能超过 25MB');
        expect(alert.textContent).toContain('当前已添加 20.0 MB');
        expect(screen.queryByText('extra.mp4')).toBeNull();
        expect(screen.getAllByText('上传中')).toHaveLength(1);
    });

    it('allows selecting the same file again after the input is reset', async () => {
        renderEditor();
        selectMp4();
        await screen.findByText('已上传');

        selectMp4();

        await waitFor(() => expect(screen.getAllByText('已上传')).toHaveLength(2));
    });

    it('rechecks attachment state when confirmation is submitted', async () => {
        renderEditor();
        selectMp4();
        await screen.findByText('已上传');
        fireEvent.click(screen.getByRole('button', { name: '发送' }));
        await screen.findByRole('button', { name: '确认发送' });

        MockUploadWebSocket.mode = 'failure';
        selectMp4();
        await screen.findByText('上传失败');
        fireEvent.click(screen.getByRole('button', { name: '确认发送' }));

        await waitFor(() => expect(api.replyToEmail).not.toHaveBeenCalled());
    });

    it('blocks duplicate confirmation events synchronously', async () => {
        let completeRequest: ((value: { success: boolean; messageId: string }) => void) | undefined;
        vi.mocked(api.replyToEmail).mockImplementationOnce(() => new Promise(resolve => {
            completeRequest = resolve;
        }));
        const onSent = vi.fn();
        const onClose = vi.fn();
        renderEditor({ onSent, onClose });

        fireEvent.click(screen.getByRole('button', { name: '发送' }));
        const confirmButton = await screen.findByRole('button', { name: '确认发送' });
        act(() => {
            confirmButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            confirmButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });

        await waitFor(() => expect(api.replyToEmail).toHaveBeenCalledTimes(1));
        const closeButton = screen.getByTitle('关闭') as HTMLButtonElement;
        expect(closeButton.disabled).toBe(true);
        fireEvent.click(closeButton);
        expect(onClose).not.toHaveBeenCalled();
        completeRequest?.({ success: true, messageId: 'sent-once' });
        await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
    });

    it('reuses the idempotency key after the editor unmounts during an unconfirmed send', async () => {
        let completeFirstRequest: ((value: { success: boolean; messageId: string }) => void) | undefined;
        vi.mocked(api.replyToEmail)
            .mockImplementationOnce(() => new Promise(resolve => {
                completeFirstRequest = resolve;
            }))
            .mockResolvedValueOnce({ success: true, messageId: 'replayed-reply' });

        const firstEditor = renderEditor();
        fireEvent.click(screen.getByRole('button', { name: '发送' }));
        fireEvent.click(await screen.findByRole('button', { name: '确认发送' }));
        await waitFor(() => expect(api.replyToEmail).toHaveBeenCalledTimes(1));
        const firstKey = vi.mocked(api.replyToEmail).mock.calls[0][6];
        firstEditor.unmount();

        const onSent = vi.fn();
        renderEditor({ onSent });
        fireEvent.click(screen.getByRole('button', { name: '发送' }));
        fireEvent.click(await screen.findByRole('button', { name: '确认发送' }));

        await waitFor(() => expect(api.replyToEmail).toHaveBeenCalledTimes(2));
        expect(vi.mocked(api.replyToEmail).mock.calls[1][6]).toBe(firstKey);
        completeFirstRequest?.({ success: true, messageId: 'original-reply' });
        await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
    });

    it('reserves the idempotency key before waiting for a pending upload', async () => {
        vi.mocked(api.replyToEmail)
            .mockRejectedValueOnce(new TypeError('network disconnected'))
            .mockResolvedValueOnce({ success: true, messageId: 'replayed-after-race' });
        const firstEditor = renderEditor();
        fireEvent.click(screen.getByRole('button', { name: '发送' }));
        await screen.findByRole('button', { name: '确认发送' });

        MockUploadWebSocket.mode = 'deferred';
        selectMp4();
        fireEvent.click(screen.getByRole('button', { name: '确认发送' }));

        const scope = `reply:${email.accountId}:${email.id}`;
        await waitFor(() => expect(getScopedOutboundSendIntent(scope)).not.toBeNull());
        const reservedKey = getScopedOutboundSendIntent(scope)?.idempotencyKey;
        firstEditor.unmount();

        editor.getHTML.mockReturnValue('<p>Different reply</p>');
        const onSent = vi.fn();
        renderEditor({ onSent });
        fireEvent.click(screen.getByRole('button', { name: '发送' }));
        fireEvent.click(await screen.findByRole('button', { name: '确认发送' }));

        await waitFor(() => expect(api.replyToEmail).toHaveBeenCalledTimes(1));
        expect(vi.mocked(api.replyToEmail).mock.calls[0][6]).toBe(reservedKey);
        await screen.findByText('network disconnected');
        act(() => MockUploadWebSocket.deferredCompletions[0]?.());

        await waitFor(() => expect(getScopedOutboundSendIntent(scope)?.idempotencyKey).toBe(reservedKey));
        fireEvent.click(screen.getByRole('button', { name: '发送' }));
        fireEvent.click(await screen.findByRole('button', { name: '确认发送' }));
        await waitFor(() => expect(api.replyToEmail).toHaveBeenCalledTimes(2));
        expect(vi.mocked(api.replyToEmail).mock.calls[1][6]).toBe(reservedKey);
        await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
    });

    it('reuses the original idempotency key after an ambiguous network failure', async () => {
        vi.mocked(api.replyToEmail)
            .mockRejectedValueOnce(new TypeError('network disconnected'))
            .mockResolvedValueOnce({ success: true, messageId: 'sent-after-retry' });
        const onSent = vi.fn();
        renderEditor({ onSent });

        fireEvent.click(screen.getByRole('button', { name: '发送' }));
        fireEvent.click(await screen.findByRole('button', { name: '确认发送' }));
        await screen.findByText('network disconnected');

        fireEvent.click(screen.getByRole('button', { name: '发送' }));
        fireEvent.click(await screen.findByRole('button', { name: '确认发送' }));

        await waitFor(() => expect(api.replyToEmail).toHaveBeenCalledTimes(2));
        expect(vi.mocked(api.replyToEmail).mock.calls[0][6]).toBe(
            vi.mocked(api.replyToEmail).mock.calls[1][6],
        );
        await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
    });

    it('opens the attachment picker from the keyboard', () => {
        renderEditor();
        const picker = screen.getByTitle('添加附件').querySelector('input');
        if (!picker) throw new Error('attachment picker missing');
        const clickSpy = vi.spyOn(picker, 'click');

        fireEvent.keyDown(screen.getByTitle('添加附件'), { key: 'Enter' });

        expect(clickSpy).toHaveBeenCalledTimes(1);
    });
});

describe('RichReplyEditor smart polish authorization', () => {
    it('hides the polish action without ai:assist:use', () => {
        renderEditor({ canUseAiAssist: false });

        expect(screen.queryByRole('button', { name: '润色' })).toBeNull();
    });

    it('uses the editor-bound email id for smart polish', async () => {
        renderEditor({ canUseAiAssist: true });

        fireEvent.click(screen.getByRole('button', { name: '润色' }));

        await waitFor(() => expect(api.smartPolishTextStream).toHaveBeenCalledTimes(1));
        expect(api.smartPolishTextStream).toHaveBeenCalledWith(
            'Reply body',
            email.id,
            expect.any(Function),
            expect.any(Function),
        );
    });

    it('cleans streaming preview, disables apply while polishing, clears on failover reset, and respects explicit null review', async () => {
        type PolishResult = {
            polished: string;
            polishedChinese?: string | null;
            detectedLanguage: string;
            targetLanguage: string;
            original: string;
        };
        let resolveStream!: (value: PolishResult) => void;
        let capturedOnChunk!: (chunk: string) => void;
        let capturedOnReset!: () => void;

        vi.mocked(api.smartPolishTextStream).mockImplementationOnce((_text, _id, onChunk, onReset) => {
            capturedOnChunk = onChunk;
            capturedOnReset = onReset ?? (() => {});
            return new Promise<PolishResult>((resolve) => {
                resolveStream = resolve;
            });
        });

        renderEditor({ canUseAiAssist: true });
        fireEvent.click(screen.getByRole('button', { name: '润色' }));
        await waitFor(() => expect(api.smartPolishTextStream).toHaveBeenCalledTimes(1));

        const applyBtn = screen.getByRole('button', { name: '应用更改' }) as HTMLButtonElement;
        expect(applyBtn.disabled).toBe(true);

        // Provider 1 streams stale content, then failover reset clears it
        act(() => {
            capturedOnChunk('[DETECTED_LANGUAGE: Italian]\n<<<REPLY>>>\nStale **Draft**');
        });
        expect(screen.getByText('Stale Draft')).toBeTruthy();

        act(() => {
            capturedOnReset();
        });
        expect(screen.queryByText('Stale Draft')).toBeNull();

        // Provider 2 streams split bold markers across chunks
        act(() => {
            capturedOnChunk('[DETECTED_LANGUAGE: Italian]\n<<<REPLY>>>\nSeleziona **Stu');
        });
        expect(screen.getByText('Seleziona Stu')).toBeTruthy();
        expect(screen.queryByText(/\*\*/)).toBeNull();

        act(() => {
            capturedOnChunk('dio**.\n<<<ZH_REVIEW>>>\n请选择 **Studio (工作室) **');
        });
        expect(screen.getByText('Seleziona Studio.')).toBeTruthy();
        expect(screen.getByText('请选择 Studio (工作室)')).toBeTruthy();
        expect(applyBtn.disabled).toBe(true);

        // Resolve with explicit polishedChinese: null and special configured signature Team *VIP*
        await act(async () => {
            resolveStream({
                polished: 'Seleziona Studio.\n\nTeam *VIP*',
                polishedChinese: null,
                detectedLanguage: 'Italian',
                targetLanguage: 'Italian',
                original: 'Reply body',
            });
        });

        await waitFor(() => expect(applyBtn.disabled).toBe(false));
        expect(screen.getByText('未生成中文对照')).toBeTruthy();
        expect(screen.queryByText('请选择 Studio (工作室)')).toBeNull();
        expect(screen.getByText('Team *VIP*')).toBeTruthy();

        editor.commands.setContent.mockClear();
        fireEvent.click(applyBtn);
        expect(editor.commands.setContent).toHaveBeenCalledTimes(1);
        const appliedHtml = String(editor.commands.setContent.mock.calls[0][0]);
        expect(appliedHtml).toContain('Seleziona Studio.');
        expect(appliedHtml).toContain('Team *VIP*');
        expect(appliedHtml).not.toContain('**');
    });

    it('falls back to full cleaned streamed Chinese review only when polishedChinese is omitted', async () => {
        vi.mocked(api.smartPolishTextStream).mockImplementationOnce(async (_text, _id, onChunk) => {
            onChunk('[DETECTED_LANGUAGE: Italian]\n<<<REPLY>>>\nUsa **Studio**.\n<<<ZH_REVIEW>>>\n请使用 **Studio (工作室) ** 模式');
            return {
                polished: 'Usa Studio.',
                detectedLanguage: 'Italian',
                targetLanguage: 'Italian',
                original: 'Reply body',
            };
        });

        renderEditor({ canUseAiAssist: true });
        fireEvent.click(screen.getByRole('button', { name: '润色' }));

        expect(await screen.findByText('请使用 Studio (工作室) 模式')).toBeTruthy();
        expect(screen.queryByText(/\*\*/)).toBeNull();
    });
});
