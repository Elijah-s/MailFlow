// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MailAccount, ReplyFaqItem } from '../api/client';

const getReplyFaqManageMock = vi.fn();
const copyReplyFaqsMock = vi.fn();

vi.mock('../api/client', async () => {
    const actual = await vi.importActual<typeof import('../api/client')>('../api/client');
    return {
        ...actual,
        api: {
            ...actual.api,
            getReplyFaqManage: (...args: unknown[]) => getReplyFaqManageMock(...args),
            copyReplyFaqs: (...args: unknown[]) => copyReplyFaqsMock(...args),
        },
    };
});

import ReplyFaqCopyModal from './ReplyFaqCopyModal';

const ACCOUNTS: MailAccount[] = [
    {
        id: 1,
        email: 'contact@alpha.example.com',
        username: 'contact@alpha.example.com',
        externalCode: 'ALPHA',
        imapHost: 'imap.example.com',
        imapPort: 993,
        smtpHost: 'smtp.example.com',
        smtpPort: 465,
        isActive: true,
        aiReplySignatureName: null,
        defaultAiReplySignatureName: 'The Acme Team',
        effectiveAiReplySignatureName: 'The Acme Team',
    },
    {
        id: 13,
        email: 'support@beta.example.com',
        username: 'support@beta.example.com',
        externalCode: 'BETA',
        imapHost: 'imap.example.com',
        imapPort: 993,
        smtpHost: 'smtp.example.com',
        smtpPort: 465,
        isActive: true,
        aiReplySignatureName: null,
        defaultAiReplySignatureName: 'The Beta Team',
        effectiveAiReplySignatureName: 'The Beta Team',
    },
];

const SOURCE_FAQS: ReplyFaqItem[] = [
    {
        id: 101,
        accountId: 1,
        category: '退款',
        title: 'ALPHA 退款规则',
        body: '请打开 https://alpha.example.com/user-center 核对 ALPHA 账号。',
        bodyZh: null,
        keywords: ['ALPHA', '退款'],
        sortOrder: 0,
        enabled: true,
        metadata: {},
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        account: null,
        creator: null,
        updater: null,
    },
    {
        id: 102,
        accountId: 1,
        category: '文件',
        title: '文件过期',
        body: '您的云端文件保存已过期。',
        bodyZh: null,
        keywords: [],
        sortOrder: 1,
        enabled: true,
        metadata: {},
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        account: null,
        creator: null,
        updater: null,
    },
];

describe('ReplyFaqCopyModal', () => {
    beforeEach(() => {
        getReplyFaqManageMock.mockReset();
        copyReplyFaqsMock.mockReset();
    });

    afterEach(() => {
        cleanup();
    });

    it('loads full target & source FAQs, pre-fills brand/domain replacements, previews live, and submits copy payload', async () => {
        getReplyFaqManageMock.mockImplementation(async ({ accountId }: { accountId: number }) => {
            if (accountId === 13) {
                return { account: ACCOUNTS[1], items: [] };
            }
            return { account: ACCOUNTS[0], items: SOURCE_FAQS };
        });
        copyReplyFaqsMock.mockResolvedValue({
            sourceAccount: { id: 1, email: 'contact@alpha.example.com', externalCode: 'ALPHA' },
            targetAccount: { id: 13, email: 'support@beta.example.com', externalCode: 'BETA' },
            createdCount: 1,
            skippedCount: 0,
            items: [{ ...SOURCE_FAQS[0], id: 901, accountId: 13, title: 'BETA 退款规则' }],
            skipped: [],
        });

        const onCopied = vi.fn();

        render(
            <ReplyFaqCopyModal
                accounts={ACCOUNTS}
                targetAccount={ACCOUNTS[1]}
                onClose={vi.fn()}
                onCopied={onCopied}
            />,
        );

        // Wait for source FAQs to render with live brand replacement preview
        expect(await screen.findByText('BETA 退款规则')).toBeTruthy();
        expect(screen.getByText(/包含网址链接/)).toBeTruthy();
        expect((screen.getByLabelText('搬入后状态') as HTMLSelectElement).value).toBe('enable');
        expect((screen.getByLabelText('同名处理') as HTMLSelectElement).value).toBe('skip');

        // Uncheck "文件过期" so only "ALPHA 退款规则" is copied
        fireEvent.click(screen.getByLabelText('选择 FAQ 文件过期'));

        fireEvent.click(screen.getByRole('button', { name: /确认搬运（1 条）/ }));

        await waitFor(() => expect(copyReplyFaqsMock).toHaveBeenCalledTimes(1));
        expect(copyReplyFaqsMock).toHaveBeenCalledWith({
            sourceAccountId: 1,
            targetAccountId: 13,
            faqIds: [101],
            replacements: [
                { from: 'ALPHA', to: 'BETA' },
                { from: 'contact@alpha.example.com', to: 'support@beta.example.com' },
                { from: 'alpha.example.com', to: 'beta.example.com' },
            ],
            duplicateMode: 'skip',
            targetEnabledMode: 'enable',
        });
        await waitFor(() => expect(onCopied).toHaveBeenCalledTimes(1));
    });
});
