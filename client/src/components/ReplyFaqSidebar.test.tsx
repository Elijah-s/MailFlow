// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import ReplyFaqSidebar from './ReplyFaqSidebar';
import { api } from '../api/client';
import type { Email, ReplyFaqAvailableResponse, ReplyFaqItem } from '../api/client';

vi.mock('../api/client', () => ({
    api: {
        getReplyFaqAvailable: vi.fn(),
        createReplyFaq: vi.fn(),
        updateReplyFaq: vi.fn(),
    },
}));

const mockApi = vi.mocked(api);

const email: Email = {
    id: 101,
    messageId: 'msg-101',
    accountId: 3,
    folder: 'INBOX',
    from: 'user@example.com',
    fromName: 'User',
    to: 'support@example-c.test',
    subject: 'Need help',
    body: 'Hello',
    preview: 'Hello',
    receivedAt: '2026-06-16T00:00:00.000Z',
    isRead: false,
    hasAttachment: false,
    attachments: [],
    status: 'open',
    assignedTo: null,
};

function faqItem(id: number, category: string, title: string): ReplyFaqItem {
    return {
        id,
        accountId: 3,
        category,
        title,
        body: `${title} body`,
        bodyZh: null,
        keywords: [],
        sortOrder: 0,
        enabled: true,
        metadata: {},
        createdAt: '2026-06-16T00:00:00.000Z',
        updatedAt: '2026-06-16T00:00:00.000Z',
        account: null,
        creator: null,
        updater: null,
    };
}

function availableResponse(items: ReplyFaqItem[]): ReplyFaqAvailableResponse {
    return {
        emailId: email.id,
        account: {
            id: 3,
            email: 'support@example-c.test',
            externalCode: 'ACCOUNT_C',
        },
        items,
        categories: ['生成失败', '退款', '账号'],
    };
}

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

describe('ReplyFaqSidebar', () => {
    it('keeps all business-line categories visible after selecting a filtered category', async () => {
        mockApi.getReplyFaqAvailable.mockImplementation(async (params) => {
            if (params.category === '账号') {
                return availableResponse([faqItem(2, '账号', '账号登录')]);
            }
            return availableResponse([
                faqItem(1, '退款', '退款处理'),
                faqItem(2, '账号', '账号登录'),
            ]);
        });

        render(<ReplyFaqSidebar email={email} canManage={false} onInsert={vi.fn()} />);

        await screen.findByText('退款处理');

        const trigger = screen.getByLabelText('筛选 FAQ 类型');
        fireEvent.click(trigger);

        let listbox = screen.getByRole('listbox', { name: 'FAQ 类型选项' });
        expect(within(listbox).getAllByRole('option').map(option => option.textContent)).toEqual([
            '全部类型',
            '生成失败',
            '退款',
            '账号',
        ]);

        fireEvent.click(within(listbox).getByRole('option', { name: '账号' }));

        await waitFor(() => {
            expect(mockApi.getReplyFaqAvailable).toHaveBeenLastCalledWith({
                emailId: email.id,
                q: undefined,
                category: '账号',
            });
        });
        await screen.findByText('账号登录');

        expect(trigger.textContent).toContain('账号');

        fireEvent.click(trigger);
        listbox = screen.getByRole('listbox', { name: 'FAQ 类型选项' });
        expect(within(listbox).getAllByRole('option').map(option => option.textContent)).toEqual([
            '全部类型',
            '生成失败',
            '退款',
            '账号',
        ]);
        expect(within(listbox).getByRole('option', { name: '账号' }).getAttribute('aria-selected')).toBe('true');
    });

    it('does not expose FAQ management controls when canManage is false', async () => {
        mockApi.getReplyFaqAvailable.mockResolvedValue(availableResponse([
            faqItem(1, '退款', '退款处理'),
        ]));

        render(<ReplyFaqSidebar email={email} canManage={false} onInsert={vi.fn()} />);

        await screen.findByText('退款处理');

        expect(screen.queryByLabelText('新增 FAQ')).toBeNull();
        expect(screen.queryByLabelText('修正话术')).toBeNull();
        expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('shows an explicit contract error when categories are missing', async () => {
        mockApi.getReplyFaqAvailable.mockResolvedValue({
            ...availableResponse([faqItem(1, '退款', '退款处理')]),
            categories: undefined,
        } as unknown as ReplyFaqAvailableResponse);

        render(<ReplyFaqSidebar email={email} canManage={false} onInsert={vi.fn()} />);

        expect(await screen.findByText('FAQ 类型数据异常，请刷新后重试')).toBeTruthy();
        expect(screen.queryByText('退款处理')).toBeNull();
    });
});
