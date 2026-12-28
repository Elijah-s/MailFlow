// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MailAccount } from '../api/client';

let mockHtml = '';
let mockText = '';
let mockOnUpdate: (() => void) | undefined;

const mockEditor = {
    getHTML: () => mockHtml,
    getText: () => mockText,
    isActive: () => false,
    commands: {
        setContent: vi.fn((html: string) => {
            mockHtml = html;
            mockText = html.replace(/<[^>]+>/g, ' ').trim();
            mockOnUpdate?.();
        }),
    },
    chain: () => ({
        focus: () => ({
            toggleBold: () => ({ run: () => {} }),
            toggleItalic: () => ({ run: () => {} }),
            toggleBulletList: () => ({ run: () => {} }),
            toggleOrderedList: () => ({ run: () => {} }),
            setImage: () => ({ run: () => {} }),
        }),
    }),
};

vi.mock('@tiptap/react', () => ({
    useEditor: (opts?: { onUpdate?: () => void }) => {
        mockOnUpdate = opts?.onUpdate;
        return mockEditor;
    },
    EditorContent: () => <div data-testid="compose-editor-content" />,
}));
vi.mock('@tiptap/starter-kit', () => ({ default: { configure: () => ({}) } }));
vi.mock('@tiptap/extension-image', () => ({ default: { configure: () => ({}) } }));
vi.mock('@tiptap/extension-placeholder', () => ({ default: { configure: () => ({}) } }));

const composeEmailMock = vi.fn();
const composePolishTextStreamMock = vi.fn();
const searchPresetAddressesMock = vi.fn();

vi.mock('../api/client', async () => {
    const actual = await vi.importActual<typeof import('../api/client')>('../api/client');
    return {
        ...actual,
        api: {
            ...actual.api,
            composeEmail: (...args: unknown[]) => composeEmailMock(...args),
            composePolishTextStream: (...args: unknown[]) => composePolishTextStreamMock(...args),
            searchPresetAddresses: (...args: unknown[]) => searchPresetAddressesMock(...args),
        },
    };
});

import ComposeWorkspace from './ComposeWorkspace';

const ACCOUNTS: MailAccount[] = [
    {
        id: 1,
        email: 'support@alpha.example.com',
        username: 'support@alpha.example.com',
        externalCode: 'ALPHA',
        imapHost: 'imap.example.com',
        imapPort: 993,
        smtpHost: 'smtp.example.com',
        smtpPort: 465,
        isActive: true,
        aiReplySignatureName: 'The Acme Team',
        defaultAiReplySignatureName: 'The Acme Team',
        effectiveAiReplySignatureName: 'The Acme Team',
    },
    {
        id: 2,
        email: 'disabled@example.com',
        username: 'disabled@example.com',
        externalCode: 'OLD',
        imapHost: 'imap.example.com',
        imapPort: 993,
        smtpHost: 'smtp.example.com',
        smtpPort: 465,
        isActive: false,
        aiReplySignatureName: null,
        defaultAiReplySignatureName: 'Support Team',
        effectiveAiReplySignatureName: 'Support Team',
    },
];

describe('ComposeWorkspace', () => {
    beforeEach(() => {
        mockHtml = '';
        mockText = '';
        mockOnUpdate = undefined;
        mockEditor.commands.setContent.mockClear();
        composeEmailMock.mockReset();
        composePolishTextStreamMock.mockReset();
        searchPresetAddressesMock.mockReset().mockResolvedValue([]);
    });

    afterEach(() => {
        cleanup();
    });

    it('renders only active accounts, validates fields, confirms before sending, and calls composeEmail', async () => {
        composeEmailMock.mockResolvedValue({
            success: true,
            messageId: '<msg-1@alpha.example.com>',
            sentEmail: { id: 99, accountId: 1, subject: 'Hello Customer' },
        });
        const onSent = vi.fn();

        render(
            <ComposeWorkspace
                accounts={ACCOUNTS}
                defaultAccountId={1}
                canUseAiAssist={true}
                visible={true}
                onMinimize={vi.fn()}
                onClose={vi.fn()}
                onSent={onSent}
            />,
        );

        const select = screen.getByLabelText('发件邮箱') as HTMLSelectElement;
        expect(select.options.length).toBe(1);
        expect(select.value).toBe('1');
        expect(screen.getByText(/润色署名：The Acme Team/)).toBeTruthy();

        fireEvent.click(screen.getByRole('button', { name: '发送邮件' }));
        expect(await screen.findByText('请至少填写一个收件人邮箱')).toBeTruthy();

        const toInput = screen.getByLabelText('收件人');
        fireEvent.change(toInput, { target: { value: 'alice@example.com, bob@example.com' } });
        fireEvent.keyDown(toInput, { key: 'Enter' });
        expect(screen.getByText('alice@example.com')).toBeTruthy();
        expect(screen.getByText('bob@example.com')).toBeTruthy();
        expect(screen.getByText('2/20')).toBeTruthy();

        fireEvent.click(screen.getByRole('button', { name: '抄送' }));
        const ccInput = screen.getByLabelText('抄送');
        fireEvent.change(ccInput, { target: { value: 'lead@example.com' } });
        fireEvent.keyDown(ccInput, { key: 'Enter' });
        expect(screen.getByText('3/20')).toBeTruthy();

        const subjectInput = screen.getByLabelText('主题');
        fireEvent.change(subjectInput, { target: { value: 'Hello Customer' } });

        act(() => {
            mockEditor.commands.setContent('<p>Hi Alice, here is your update.</p>');
        });

        fireEvent.click(screen.getByRole('button', { name: '发送邮件' }));
        expect(await screen.findByText('确认对外发送这封新邮件？')).toBeTruthy();
        expect(composeEmailMock).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole('button', { name: '确认发送' }));
        await waitFor(() => expect(composeEmailMock).toHaveBeenCalledTimes(1));

        const [payload, idempotencyKey] = composeEmailMock.mock.calls[0];
        expect(payload.accountId).toBe(1);
        expect(payload.to).toEqual(['alice@example.com', 'bob@example.com']);
        expect(payload.cc).toEqual(['lead@example.com']);
        expect(payload.subject).toBe('Hello Customer');
        expect(typeof idempotencyKey).toBe('string');
        expect(idempotencyKey.length).toBeGreaterThan(10);
        await waitFor(() => expect(onSent).toHaveBeenCalledWith({ id: 99, accountId: 1, subject: 'Hello Customer' }));
    });

    it('supports AI smart polish comparison and applying polished text', async () => {
        composePolishTextStreamMock.mockImplementation(async (_params, onChunk) => {
            onChunk('[DETECTED_LANGUAGE: Japanese]\n<<<REPLY>>>\nこんにちは。\n<<<ZH_REVIEW>>>\n您好。');
            return {
                polished: 'こんにちは。\n\nThe Acme Team',
                polishedChinese: '您好。\n\nThe Acme Team',
                detectedLanguage: 'Japanese',
                targetLanguage: 'Japanese',
                original: '你好',
            };
        });

        render(
            <ComposeWorkspace
                accounts={ACCOUNTS}
                defaultAccountId={1}
                canUseAiAssist={true}
                visible={true}
                onMinimize={vi.fn()}
                onClose={vi.fn()}
                onSent={vi.fn()}
            />,
        );

        act(() => {
            mockEditor.commands.setContent('<p>你好，麻烦确认一下账单。</p>');
        });

        const langSelect = screen.getByLabelText('润色语种') as HTMLSelectElement;
        expect(Array.from(langSelect.options).map(o => o.value)).toContain('Russian');
        fireEvent.change(langSelect, { target: { value: 'Japanese' } });
        fireEvent.click(screen.getByRole('button', { name: 'AI 智能润色' }));

        await waitFor(() => expect(composePolishTextStreamMock).toHaveBeenCalledTimes(1));
        expect(await screen.findByText(/AI 写信润色对照（目标语种：日文）/)).toBeTruthy();

        fireEvent.click(screen.getByRole('button', { name: '采用润色结果' }));
        await waitFor(() => expect(screen.queryByText(/AI 写信润色对照/)).toBeNull());
        expect(mockEditor.commands.setContent).toHaveBeenCalledWith(expect.stringContaining('こんにちは。'));
    });

    it('cleans streaming compose preview without flicker, clears on reset, and blocks adopting after stream failure', async () => {
        let rejectStream!: (err: Error) => void;
        let capturedOnChunk!: (chunk: string) => void;
        let capturedOnReset!: () => void;

        composePolishTextStreamMock.mockImplementationOnce((_params, onChunk, onReset) => {
            capturedOnChunk = onChunk;
            capturedOnReset = onReset ?? (() => {});
            return new Promise((_resolve, reject) => {
                rejectStream = reject;
            });
        });

        render(
            <ComposeWorkspace
                accounts={ACCOUNTS}
                defaultAccountId={1}
                canUseAiAssist={true}
                visible={true}
                onMinimize={vi.fn()}
                onClose={vi.fn()}
                onSent={vi.fn()}
            />,
        );

        act(() => {
            mockEditor.commands.setContent('<p>请使用 Studio 模式。</p>');
        });

        fireEvent.click(screen.getByRole('button', { name: 'AI 智能润色' }));
        await waitFor(() => expect(composePolishTextStreamMock).toHaveBeenCalledTimes(1));

        const adoptBtn = screen.getByRole('button', { name: '采用润色结果' }) as HTMLButtonElement;
        expect(adoptBtn.disabled).toBe(true);

        // Stream content from primary provider, then reset clears it
        act(() => {
            capturedOnChunk('[DETECTED_LANGUAGE: English]\n<<<REPLY>>>\nStale **Draft**');
        });
        expect((screen.getAllByRole('textbox') as HTMLTextAreaElement[]).some(el => el.value === 'Stale Draft')).toBe(true);

        act(() => {
            capturedOnReset();
        });
        expect((screen.getAllByRole('textbox') as HTMLTextAreaElement[]).some(el => el.value === 'Stale Draft')).toBe(false);

        // Split bold chunks during fallback stream have no raw ** flicker
        act(() => {
            capturedOnChunk('[DETECTED_LANGUAGE: English]\n<<<REPLY>>>\nPlease open **Stu');
        });
        expect((screen.getAllByRole('textbox') as HTMLTextAreaElement[]).some(el => el.value === 'Please open Stu')).toBe(true);
        expect((screen.getAllByRole('textbox') as HTMLTextAreaElement[]).some(el => el.value.includes('**'))).toBe(false);
        expect(adoptBtn.disabled).toBe(true);

        // Stream failure clears partial preview and keeps adopt disabled
        await act(async () => {
            rejectStream(new Error('润色连接中断'));
        });

        await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('润色连接中断'));
        expect(adoptBtn.disabled).toBe(true);
        expect((screen.getAllByRole('textbox') as HTMLTextAreaElement[]).some(el => el.value.includes('Please open'))).toBe(false);
    });

    it('minimizes draft and asks for discard confirmation when dirty', async () => {
        const onMinimize = vi.fn();
        const onClose = vi.fn();

        render(
            <ComposeWorkspace
                accounts={ACCOUNTS}
                defaultAccountId={1}
                canUseAiAssist={false}
                visible={true}
                onMinimize={onMinimize}
                onClose={onClose}
                onSent={vi.fn()}
            />,
        );

        fireEvent.click(screen.getByRole('button', { name: '收起草稿' }));
        expect(onMinimize).toHaveBeenCalledTimes(1);

        fireEvent.change(screen.getByLabelText('主题'), { target: { value: 'Important Draft' } });
        fireEvent.click(screen.getByRole('button', { name: '放弃' }));
        expect(await screen.findByText(/当前邮件草稿尚未发送/)).toBeTruthy();
        expect(onClose).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole('button', { name: '确认放弃' }));
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('flushes uncommitted recipient text when clicking send or pressing Ctrl+Enter and preserves draft across visibility toggles', async () => {
        const { rerender } = render(
            <ComposeWorkspace
                accounts={ACCOUNTS}
                defaultAccountId={1}
                canUseAiAssist={true}
                visible={true}
                onMinimize={vi.fn()}
                onClose={vi.fn()}
                onSent={vi.fn()}
            />,
        );

        const toInput = screen.getByLabelText('收件人');
        fireEvent.change(toInput, { target: { value: 'direct-send@example.com' } });
        fireEvent.change(screen.getByLabelText('主题'), { target: { value: 'Uncommitted recipient test' } });
        act(() => {
            mockEditor.commands.setContent('<p>Draft body stays intact.</p>');
        });

        // Hide and restore workspace (simulates switching to Dashboard/Settings and back)
        rerender(
            <ComposeWorkspace
                accounts={ACCOUNTS}
                defaultAccountId={1}
                canUseAiAssist={true}
                visible={false}
                onMinimize={vi.fn()}
                onClose={vi.fn()}
                onSent={vi.fn()}
            />,
        );
        rerender(
            <ComposeWorkspace
                accounts={ACCOUNTS}
                defaultAccountId={1}
                canUseAiAssist={true}
                visible={true}
                onMinimize={vi.fn()}
                onClose={vi.fn()}
                onSent={vi.fn()}
            />,
        );

        expect((screen.getByLabelText('主题') as HTMLInputElement).value).toBe('Uncommitted recipient test');

        // Press Ctrl+Enter directly inside recipient input WITHOUT pressing Enter first
        fireEvent.keyDown(screen.getByLabelText('收件人'), { key: 'Enter', ctrlKey: true });
        expect(await screen.findByText('确认对外发送这封新邮件？')).toBeTruthy();
        expect(screen.getAllByText('direct-send@example.com').length).toBeGreaterThanOrEqual(2);
    });
});
