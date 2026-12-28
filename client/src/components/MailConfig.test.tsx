// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import MailConfig from './MailConfig';

vi.mock('./AnnouncementConfig', () => ({
    default: () => <div data-testid="announcement-config">公告设置</div>,
}));

interface FetchCall {
    url: string;
    init?: RequestInit;
}

function jsonResponse(body: unknown, status = 200) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
    });
}

function mailAccount(overrides: Record<string, unknown> = {}) {
    return {
        id: 7,
        email: 'support@example.com',
        imapHost: 'imap.example.com',
        imapPort: 993,
        smtpHost: 'smtp.example.com',
        smtpPort: 465,
        username: 'support@example.com',
        isActive: true,
        externalCode: 'ALPHA',
        ...overrides,
    };
}

function fillAddAccountForm() {
    fireEvent.change(screen.getByPlaceholderText('support@example.com'), {
        target: { value: 'support@example.com' },
    });
    fireEvent.change(screen.getByPlaceholderText('通常与邮箱地址相同'), {
        target: { value: 'support@example.com' },
    });
    fireEvent.change(screen.getByPlaceholderText('邮箱密码或应用专用密码'), {
        target: { value: 'new-password' },
    });
    fireEvent.change(screen.getByPlaceholderText('如：SUPPORT / SALES'), {
        target: { value: 'ALPHA' },
    });
    fireEvent.change(screen.getByPlaceholderText('imap.gmail.com'), {
        target: { value: 'imap.example.com' },
    });
    fireEvent.change(screen.getByPlaceholderText('smtp.gmail.com'), {
        target: { value: 'smtp.example.com' },
    });
}

beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('token', 'test-token');
});

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
});

describe('MailConfig account removal', () => {
    it('opens the removal dialog and cancels without sending DELETE', async () => {
        const fetchMock = vi.fn(async () => jsonResponse([mailAccount()]));
        vi.stubGlobal('fetch', fetchMock);

        render(<MailConfig />);

        await screen.findAllByText('support@example.com');
        const removalButton = screen.getByRole('button', { name: '解除接入 support@example.com' });
        removalButton.focus();
        fireEvent.click(removalButton);

        expect(screen.getByRole('dialog', { name: '解除邮箱接入' })).toBeTruthy();
        expect(screen.getByText(/停止收信、同步和发信/)).toBeTruthy();
        expect(screen.getByText(/源邮箱账号和源邮箱中的邮件不会受到影响/)).toBeTruthy();
        expect(document.activeElement).toBe(screen.getByRole('button', { name: '取消' }));

        fireEvent.keyDown(document, { key: 'Escape' });

        expect(screen.queryByRole('dialog', { name: '解除邮箱接入' })).toBeNull();
        await waitFor(() => {
            expect(document.activeElement).toBe(screen.getByRole('button', { name: '解除接入 support@example.com' }));
        });
        expect(fetchMock).not.toHaveBeenCalledWith(
            '/api/accounts/7',
            expect.objectContaining({ method: 'DELETE' }),
        );
    });

    it('removes an account, refreshes local and parent account state, and shows success', async () => {
        const calls: FetchCall[] = [];
        const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            calls.push({ url, init });
            if (url === '/api/accounts/7') return jsonResponse({ success: true });
            if (url === '/api/accounts' && calls.some(call => call.url === '/api/accounts/7')) {
                return jsonResponse([]);
            }
            return jsonResponse([mailAccount()]);
        });
        const onAccountsChange = vi.fn();
        vi.stubGlobal('fetch', fetchMock);

        render(<MailConfig onAccountsChange={onAccountsChange} />);

        await screen.findAllByText('support@example.com');
        fireEvent.click(screen.getByRole('button', { name: '解除接入 support@example.com' }));
        fireEvent.click(screen.getByRole('button', { name: '确认解除' }));

        await waitFor(() => {
            expect(screen.getByRole('status').textContent).toContain('support@example.com 已解除接入');
        });
        expect(onAccountsChange).toHaveBeenCalledTimes(1);
        expect(screen.queryByText('support@example.com')).toBeNull();
        expect(fetchMock).toHaveBeenCalledWith('/api/accounts/7', {
            method: 'DELETE',
            headers: { Authorization: 'Bearer test-token' },
        });
    });

    it('keeps the dialog open and shows typed backend failures inline', async () => {
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url === '/api/accounts/7') {
                return jsonResponse({ code: 'ACCOUNT_REMOVED' }, 409);
            }
            return jsonResponse([mailAccount()]);
        });
        vi.stubGlobal('fetch', fetchMock);

        render(<MailConfig />);

        await screen.findAllByText('support@example.com');
        fireEvent.click(screen.getByRole('button', { name: '解除接入 support@example.com' }));
        fireEvent.click(screen.getByRole('button', { name: '确认解除' }));

        expect((await screen.findByRole('alert')).textContent).toContain('该邮箱已解除接入');
        expect(screen.getByRole('dialog', { name: '解除邮箱接入' })).toBeTruthy();
    });
});

describe('MailConfig add account restore flow', () => {
    it('focuses the account form and closes it with Escape', async () => {
        const fetchMock = vi.fn(async () => jsonResponse([]));
        vi.stubGlobal('fetch', fetchMock);

        render(<MailConfig />);

        await screen.findByText('暂无邮箱账号，点击"添加邮箱"开始配置');
        const addButton = screen.getByRole('button', { name: /添加邮箱/ });
        addButton.focus();
        fireEvent.click(addButton);

        expect(document.activeElement).toBe(screen.getByPlaceholderText('support@example.com'));
        fireEvent.keyDown(document, { key: 'Escape' });

        expect(screen.queryByRole('dialog', { name: '添加邮箱账号' })).toBeNull();
        await waitFor(() => {
            expect(document.activeElement).toBe(addButton);
        });
    });

    it('shows restore confirmation and retries with restore intent', async () => {
        const postBodies: Record<string, unknown>[] = [];
        const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            if (url === '/api/accounts' && init?.method === 'POST') {
                const body = JSON.parse(String(init.body)) as Record<string, unknown>;
                postBodies.push(body);
                if (!body.restore) {
                    return jsonResponse({
                        code: 'ACCOUNT_RESTORE_CONFIRMATION_REQUIRED',
                        details: {
                            account: {
                                id: 7,
                                email: 'support@example.com',
                                externalCode: 'ALPHA',
                            },
                        },
                    }, 409);
                }
                return jsonResponse({ success: true });
            }
            if (url === '/api/accounts') return jsonResponse([]);
            return jsonResponse({});
        });
        const onAccountsChange = vi.fn();
        vi.stubGlobal('fetch', fetchMock);

        render(<MailConfig onAccountsChange={onAccountsChange} />);

        await screen.findByText('暂无邮箱账号，点击"添加邮箱"开始配置');
        fireEvent.click(screen.getByRole('button', { name: /添加邮箱/ }));
        fillAddAccountForm();
        fireEvent.click(screen.getByRole('button', { name: '保存' }));

        expect(await screen.findByText('发现已解除接入的邮箱')).toBeTruthy();
        expect(screen.getByText(/support@example.com（业务线 ALPHA）/)).toBeTruthy();

        fireEvent.click(screen.getByRole('button', { name: '重新接入' }));

        await waitFor(() => {
            expect(onAccountsChange).toHaveBeenCalledTimes(1);
        });
        expect(postBodies).toHaveLength(2);
        expect(postBodies[1]).toMatchObject({
            email: 'support@example.com',
            externalCode: 'ALPHA',
            restore: true,
        });
    });

    it('shows typed form errors for duplicate and external-code conflicts', async () => {
        const responses = [
            { code: 'ACCOUNT_ALREADY_EXISTS' },
            { code: 'ACCOUNT_EXTERNAL_CODE_MISMATCH' },
            { code: 'ACCOUNT_EXTERNAL_CODE_CONFLICT' },
        ];
        const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            if (String(input) === '/api/accounts' && init?.method === 'POST') {
                return jsonResponse(responses.shift() ?? { code: 'ACCOUNT_EXTERNAL_CODE_CONFLICT' }, 409);
            }
            return jsonResponse([]);
        });
        vi.stubGlobal('fetch', fetchMock);

        render(<MailConfig />);

        await screen.findByText('暂无邮箱账号，点击"添加邮箱"开始配置');
        fireEvent.click(screen.getByRole('button', { name: /添加邮箱/ }));
        fillAddAccountForm();

        fireEvent.click(screen.getByRole('button', { name: '保存' }));
        expect((await screen.findByRole('alert')).textContent).toContain('该邮箱已接入系统');

        fireEvent.click(screen.getByRole('button', { name: '保存' }));
        await waitFor(() => {
            expect(screen.getByRole('alert').textContent).toContain('重新接入必须沿用原业务线代码');
        });

        fireEvent.click(screen.getByRole('button', { name: '保存' }));
        await waitFor(() => {
            expect(screen.getByRole('alert').textContent).toContain('该外部查询代码已被其他邮箱使用');
        });
    });
});

describe('MailConfig AI polish signature', () => {
    it('previews and saves the exact custom signature without response-only metadata', async () => {
        let updateBody: Record<string, unknown> | null = null;
        const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            if (String(input) === '/api/accounts/7' && init?.method === 'PUT') {
                updateBody = JSON.parse(String(init.body)) as Record<string, unknown>;
                return jsonResponse({ success: true });
            }
            return jsonResponse([mailAccount({
                aiReplySignatureName: null,
                defaultAiReplySignatureName: 'The Acme Team',
                effectiveAiReplySignatureName: 'The Acme Team',
            })]);
        });
        vi.stubGlobal('fetch', fetchMock);

        render(<MailConfig />);
        await screen.findAllByText('support@example.com');
        fireEvent.click(screen.getByTitle('编辑'));

        const input = screen.getByLabelText('AI 润色落款');
        fireEvent.change(input, { target: { value: 'Acme(Acme)' } });
        expect(screen.getByText('Acme(Acme)', { selector: '.signature-preview strong' })).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: '保存' }));

        await waitFor(() => expect(updateBody).not.toBeNull());
        expect(updateBody).toMatchObject({ aiReplySignatureName: 'Acme(Acme)' });
        expect(updateBody).not.toHaveProperty('defaultAiReplySignatureName');
        expect(updateBody).not.toHaveProperty('effectiveAiReplySignatureName');
    });

    it('restores the backend-provided automatic signature and submits null', async () => {
        let updateBody: Record<string, unknown> | null = null;
        const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            if (String(input) === '/api/accounts/7' && init?.method === 'PUT') {
                updateBody = JSON.parse(String(init.body)) as Record<string, unknown>;
                return jsonResponse({ success: true });
            }
            return jsonResponse([mailAccount({
                aiReplySignatureName: 'Acme(Acme)',
                defaultAiReplySignatureName: 'The Acme Team',
                effectiveAiReplySignatureName: 'Acme(Acme)',
            })]);
        });
        vi.stubGlobal('fetch', fetchMock);

        render(<MailConfig />);
        await screen.findAllByText('support@example.com');
        fireEvent.click(screen.getByTitle('编辑'));
        fireEvent.click(screen.getByRole('button', { name: /恢复自动生成/ }));

        expect(screen.getByText('The Acme Team', { selector: '.signature-preview strong' })).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: '保存' }));

        await waitFor(() => expect(updateBody).not.toBeNull());
        expect(updateBody).toMatchObject({ aiReplySignatureName: null });
    });
});

describe('MailConfig page tabs', () => {
    it('keeps the announcement settings reachable from the 公告 tab', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => jsonResponse([mailAccount()])));

        render(<MailConfig />);
        await screen.findAllByText('support@example.com');
        expect(screen.queryByTestId('announcement-config')).toBeNull();

        fireEvent.click(screen.getByRole('tab', { name: '公告' }));
        expect(screen.getByTestId('announcement-config')).toBeTruthy();

        fireEvent.click(screen.getByRole('tab', { name: /^邮箱/ }));
        expect(screen.getAllByText('support@example.com').length).toBeGreaterThan(0);
    });
});
