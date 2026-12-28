// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import QualityReviewModule from './QualityReviewModule';
import { api } from '../api/client';
import { toQualityReviewUserMessage } from './quality-review/qualityReviewUtils';

vi.mock('../api/client', () => ({
    api: {
        getCategories: vi.fn(),
        getQualityReviewOverview: vi.fn(),
        getQualityReviewCases: vi.fn(),
        getQualityReviewCandidates: vi.fn(),
        createQualityReviewManualBatch: vi.fn(),
        createQualityReviewRandomBatch: vi.fn(),
        createQualityReviewCategoryBatch: vi.fn(),
        getQualityReviewCase: vi.fn(),
        getQualityReviewHandlers: vi.fn(),
        getQualityReviewCaseSummary: vi.fn(),
        updateQualityReviewCase: vi.fn(),
        claimQualityReviewCase: vi.fn(),
        bulkClaimQualityReviewCases: vi.fn(),
        claimNextQualityReviewCases: vi.fn(),
        getQualityReviewStats: vi.fn(),
        exportQualityReviewStats: vi.fn(),
        getQualityReviewReviewers: vi.fn(),
        getThreadSummary: vi.fn(),
    },
}));

const mockApi = vi.mocked(api);

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

const categories = [
    { id: 1, name: 'account_refund', displayName: '（账户）退款问题', color: '#d97706', isActive: true },
    { id: 2, name: 'product_failed', displayName: '（产品）生成失败', color: '#2563eb', isActive: true },
];

const caseDetail = {
    case: {
        id: 11,
        source: 'manual_batch' as const,
        batchId: null,
        externalApiLogId: null,
        accountId: 3,
        targetType: 'email' as const,
        targetEmailId: 101,
        targetTicketId: null,
        contextEmailCount: 0,
        status: 'pending' as const,
        priority: 'normal',
        category: 'account_refund',
        reviewedHandler: { id: 5, username: 'agent-a', displayName: '客服A', department: 'agent' },
        reviewedHandlerDepartmentSnapshot: 'agent',
        assignedReviewer: null,
        assignedReviewerAt: null,
        reviewResult: null,
        reviewNotes: null,
        createdAt: '2026-06-29T00:00:00.000Z',
        updatedAt: '2026-06-29T01:00:00.000Z',
    },
    primaryEmail: {
        id: 101,
        accountId: 3,
        subject: 'Refund issue',
        from: 'user@example.com',
        fromName: 'User',
        to: 'support@example.com',
        direction: 'incoming' as const,
        receivedAt: '2026-06-29T01:00:00.000Z',
        category: 'account_refund',
        handlingStatus: 'open' as const,
        status: 'pending',
        isReplied: true,
        isForwarded: false,
        assignedTo: null,
        preview: 'Please refund my order.',
        body: 'Please refund my order.',
        replyTo: null,
    },
    contextEmails: [],
    threadEmails: [
        {
            id: 101,
            accountId: 3,
            subject: 'Refund issue',
            from: 'user@example.com',
            fromName: 'User',
            to: 'support@example.com',
            direction: 'incoming' as const,
            receivedAt: '2026-06-29T01:00:00.000Z',
            category: 'account_refund',
            handlingStatus: 'open' as const,
            status: 'pending',
            preview: 'Please refund my order.',
            body: 'Please refund my order.',
            replyTo: null,
        },
        {
            id: 102,
            accountId: 3,
            subject: 'Re: Refund issue',
            from: 'support@example.com',
            fromName: 'Support',
            to: 'user@example.com',
            direction: 'outgoing' as const,
            receivedAt: '2026-06-29T01:10:00.000Z',
            category: null,
            handlingStatus: null,
            status: 'sent',
            preview: 'We checked your subscription.',
            body: 'We checked your subscription.',
            replyTo: 101,
        },
    ],
    directReplies: [
        {
            id: 102,
            accountId: 3,
            subject: 'Re: Refund issue',
            from: 'support@example.com',
            fromName: 'Support',
            to: 'user@example.com',
            direction: 'outgoing' as const,
            receivedAt: '2026-06-29T01:10:00.000Z',
            category: null,
            handlingStatus: null,
            status: 'sent',
            preview: 'We checked your subscription.',
            body: 'We checked your subscription.',
            replyTo: 101,
        },
    ],
};

function setupDefaults() {
    localStorage.setItem('user', JSON.stringify({ id: 99, username: 'qa-reviewer', displayName: '质检员', department: 'support' }));
    localStorage.setItem('token', 'test-token');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/translate/cache/')) {
            return new Response(JSON.stringify({ cached: false }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/api/translate/jobs') && init?.method === 'POST') {
            return new Response(JSON.stringify({ jobId: 55 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/api/translate/jobs/55')) {
            return new Response(JSON.stringify({
                status: 'completed',
                translation: [{ original: 'Please refund my order.', translated: '请退还我的订单。' }],
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/api/translate/jobs/by-email/')) {
            return new Response(JSON.stringify({ jobId: null }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({ error: 'Unexpected fetch in test' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
    }));
    mockApi.getCategories.mockResolvedValue(categories);
    mockApi.getQualityReviewReviewers.mockResolvedValue({
        reviewers: [
            { id: 99, username: 'qa-reviewer', displayName: '质检员', role: 'agent', department: 'support' },
            { id: 100, username: 'support-lead', displayName: '支持组长', role: 'agent', department: 'support' },
        ],
    });
    mockApi.getQualityReviewOverview.mockResolvedValue({
        range: { from: '2026-06-01T00:00:00.000Z', to: '2026-06-30T00:00:00.000Z' },
        accountId: 3,
        pending: 8,
        unassigned: 4,
        mineActive: 2,
        mineCompletedToday: 1,
        completed: 10,
        failed: 2,
        failedRate: 0.2,
    });
    mockApi.getQualityReviewCases.mockResolvedValue({
        cases: [
            {
                ...caseDetail.case,
                source: 'manual_batch',
                status: 'pending',
                assignedReviewer: null,
            },
            {
                ...caseDetail.case,
                id: 12,
                targetEmailId: 201,
                source: 'random_sample',
                category: 'product_failed',
                assignedReviewer: { id: 7, username: 'reviewer-b', displayName: '质检B' },
                assignedReviewerAt: '2026-06-29T01:06:00.000Z',
            },
        ],
        count: 2,
        page: 1,
        limit: 20,
    });
    mockApi.getQualityReviewCandidates.mockResolvedValue({
        candidates: [
            {
                id: 101,
                accountId: 3,
                subject: 'Refund issue',
                from: 'user@example.com',
                fromName: 'User',
                receivedAt: '2026-06-29T01:00:00.000Z',
                category: 'account_refund',
                emailCategory: null,
                ticketCategory: 'account_refund',
                handlingStatus: null,
                status: 'pending',
                isReplied: true,
                isForwarded: false,
                assignedTo: null,
                assignee: { id: 5, username: 'agent-a', displayName: '客服A' },
                preview: 'preview',
            },
        ],
        count: 1,
        page: 1,
        limit: 50,
    });
    mockApi.getQualityReviewCase.mockResolvedValue(caseDetail);
    mockApi.getQualityReviewHandlers.mockResolvedValue({
        handlers: [
            { id: 5, username: 'agent-a', displayName: '客服A', role: 'agent', department: 'agent', reviewedCount: 4, passedCount: 3, failedCount: 1 },
            { id: 6, username: 'agent-b', displayName: '客服B', role: 'agent', department: 'agent', reviewedCount: 0, passedCount: 0, failedCount: 0 },
        ],
    });
    mockApi.getQualityReviewCaseSummary.mockResolvedValue({
        total: 4,
        passed: 3,
        failed: 1,
        failedRate: 0.25,
    });
    mockApi.updateQualityReviewCase.mockResolvedValue({
        ...caseDetail,
        case: {
            ...caseDetail.case,
            status: 'completed',
            reviewResult: 'passed',
            assignedReviewer: { id: 99, username: 'qa-reviewer', displayName: '质检员' },
            assignedReviewerAt: '2026-06-29T02:00:00.000Z',
            updatedAt: '2026-06-29T02:00:00.000Z',
        },
    });
    mockApi.claimQualityReviewCase.mockResolvedValue({
        ...caseDetail,
        case: {
            ...caseDetail.case,
            status: 'reviewing',
            assignedReviewer: { id: 99, username: 'qa-reviewer', displayName: '质检员' },
            assignedReviewerAt: '2026-06-29T02:00:00.000Z',
            updatedAt: '2026-06-29T02:00:00.000Z',
        },
    });
    mockApi.bulkClaimQualityReviewCases.mockResolvedValue({ claimedCount: 1, skippedAlreadyClaimed: 0, skippedInactive: 0, cases: [] });
    mockApi.claimNextQualityReviewCases.mockResolvedValue({ claimedCount: 2, skippedAlreadyClaimed: 0, skippedInactive: 0, cases: [] });
    mockApi.createQualityReviewManualBatch.mockResolvedValue({ batch: { id: 1, source: 'manual_batch', candidateCount: 1, createdCount: 1, updatedCount: 0, skippedDuplicateCount: 0, cooldownSkippedCount: 0 }, results: [] });
    mockApi.createQualityReviewRandomBatch.mockResolvedValue({ batch: { id: 2, source: 'random_sample', candidateCount: 1, createdCount: 1, updatedCount: 0, skippedDuplicateCount: 0, cooldownSkippedCount: 0 }, results: [] });
    mockApi.createQualityReviewCategoryBatch.mockResolvedValue({ batch: { id: 3, source: 'category_filter', candidateCount: 1, createdCount: 1, updatedCount: 0, skippedDuplicateCount: 0, cooldownSkippedCount: 0 }, results: [] });
    mockApi.getQualityReviewStats.mockResolvedValue({
        range: { from: '2026-06-01T00:00:00.000Z', to: '2026-06-30T00:00:00.000Z' },
        failedCategories: [{ category: 'account_refund', count: 1 }],
        reviewerWorkload: [{ reviewerId: 99, reviewerName: '质检员', claimedCount: 3, completedCount: 2, activeCount: 1, passedCount: 1, failedCount: 1, autoClaimCompletedCount: 1 }],
        handlerQuality: [{
            handlerId: 5,
            handlerName: '客服A',
            reviewedCount: 4,
            passedCount: 3,
            failedCount: 1,
            passedRate: 0.75,
            failedRate: 0.25,
            topCategories: [{ category: 'account_refund', count: 3 }],
        }],
    });
    mockApi.exportQualityReviewStats.mockResolvedValue(new Blob(['csv']));
    mockApi.getThreadSummary.mockResolvedValue({
        emailId: 101,
        count: 2,
        threadHash: 'hash',
        cacheKey: 'cache',
        cached: true,
        version: 'v1',
        overviewZh: '用户要求退款，客服已说明订阅情况。',
        keyFacts: ['用户反馈退款问题'],
        previousActions: ['客服已核查订阅'],
        pendingItems: [],
        emailSummaries: {
            101: '用户要求退款。',
            102: '客服说明已核查订阅。',
        },
    });
}

async function selectFirstVisibleDateRange() {
    const dateText = screen.getAllByText('选择日期')[0];
    const trigger = dateText.closest('.date-range-display');
    if (!trigger) throw new Error('Date range trigger not found');
    fireEvent.click(trigger);

    const [dropdownLabel] = await screen.findAllByText(/年/);
    const menu = dropdownLabel.closest('.date-range-dropdown');
    if (!menu) throw new Error('Date range dropdown not found');
    fireEvent.click(within(menu as HTMLElement).getAllByText('1')[0]);
    fireEvent.click(within(menu as HTMLElement).getAllByText('2')[0]);
}

async function openAdvancedIntake() {
    fireEvent.click(await screen.findByRole('button', { name: /高级入队/ }));
}

afterEach(() => {
    vi.useRealTimers();
    cleanup();
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.clearAllMocks();
});

describe('QualityReviewModule', () => {
    it('opens the quality review center on my workbench with overview metrics', async () => {
        setupDefaults();
        render(<QualityReviewModule accountId={3} onOpenEmail={vi.fn()} />);

        expect((await screen.findByRole('button', { name: '我的工作台' })).className).toContain('active');
        expect(screen.getByText('质检中心')).toBeTruthy();
        expect(screen.getByText('待处理')).toBeTruthy();
        expect(screen.getAllByText('未接单').length).toBeGreaterThan(0);
        await waitFor(() => {
            expect(mockApi.getQualityReviewCases).toHaveBeenCalledWith(expect.objectContaining({
                accountId: 3,
                scope: 'mine_active',
                handlerGroup: 'all',
            }));
        });
    });

    it('hides workbench metrics when switching to pool and statistics tabs', async () => {
        setupDefaults();
        const { container } = render(<QualityReviewModule accountId={3} onOpenEmail={vi.fn()} />);

        expect(await screen.findByRole('button', { name: '我的工作台' })).toBeTruthy();
        expect(container.querySelector('.qr-header-summary')).toBeNull();
        expect(container.querySelector('.qr-overview-strip')).toBeTruthy();

        fireEvent.click(screen.getByRole('button', { name: '质检池' }));
        await screen.findByText('日常随机抽样');
        expect(container.querySelector('.qr-header-summary')).toBeNull();
        expect(container.querySelector('.qr-overview-strip')).toBeNull();

        fireEvent.click(screen.getByRole('button', { name: '质检明细' }));
        await screen.findByText('不通过明细');
        expect(container.querySelector('.qr-header-summary')).toBeNull();
        expect(container.querySelector('.qr-overview-strip')).toBeNull();

        fireEvent.click(screen.getByRole('button', { name: '质检统计' }));
        await screen.findByText('质检人工作量');
        expect(container.querySelector('.qr-header-summary')).toBeNull();
        expect(container.querySelector('.qr-overview-strip')).toBeNull();
    });

    it('opens quality review details with failed completed cases by reviewed date', async () => {
        setupDefaults();
        render(<QualityReviewModule accountId={3} onOpenEmail={vi.fn()} />);

        fireEvent.click(await screen.findByRole('button', { name: '质检明细' }));

        expect(await screen.findByText('不通过明细')).toBeTruthy();
        expect(screen.getByText('质检总数')).toBeTruthy();
        await waitFor(() => {
            expect(mockApi.getQualityReviewHandlers).toHaveBeenCalledWith(expect.objectContaining({
                accountId: 3,
                status: 'completed',
                result: 'failed',
                handlerGroup: 'agent',
                dateField: 'reviewedAt',
            }));
            expect(mockApi.getQualityReviewCaseSummary).toHaveBeenCalledWith(expect.objectContaining({
                accountId: 3,
                status: 'completed',
                result: 'failed',
                handlerGroup: 'agent',
                dateField: 'reviewedAt',
            }));
            expect(mockApi.getQualityReviewCases).toHaveBeenCalledWith(expect.objectContaining({
                accountId: 3,
                status: 'completed',
                result: 'failed',
                handlerGroup: 'agent',
                dateField: 'reviewedAt',
                page: 1,
                limit: 20,
            }));
        });
    });

    it('keeps details summary and handler counts aligned with the result filter', async () => {
        setupDefaults();
        render(<QualityReviewModule accountId={3} onOpenEmail={vi.fn()} />);

        fireEvent.click(await screen.findByRole('button', { name: '质检明细' }));
        await screen.findByText('不通过明细');
        fireEvent.click(screen.getByRole('button', { name: /^不通过$/ }));
        const resultMenu = screen.getAllByText('质检结论').find(item => item.classList.contains('custom-dropdown-header'))?.closest('.custom-dropdown-menu') as HTMLElement;
        fireEvent.click(within(resultMenu).getByText('通过'));

        await waitFor(() => {
            expect(mockApi.getQualityReviewCaseSummary).toHaveBeenLastCalledWith(expect.objectContaining({
                accountId: 3,
                status: 'completed',
                result: 'passed',
                dateField: 'reviewedAt',
            }));
            expect(mockApi.getQualityReviewHandlers).toHaveBeenLastCalledWith(expect.objectContaining({
                accountId: 3,
                status: 'completed',
                result: 'passed',
                dateField: 'reviewedAt',
            }));
            expect(mockApi.getQualityReviewCases).toHaveBeenLastCalledWith(expect.objectContaining({
                accountId: 3,
                status: 'completed',
                result: 'passed',
                dateField: 'reviewedAt',
            }));
        });
    });

    it('filters details by the reviewed handler instead of the assigned reviewer', async () => {
        setupDefaults();
        render(<QualityReviewModule accountId={3} onOpenEmail={vi.fn()} />);

        fireEvent.click(await screen.findByRole('button', { name: '质检明细' }));
        await screen.findByText('不通过明细');
        fireEvent.click(screen.getByRole('button', { name: /被质检客服/ }));
        fireEvent.click(await screen.findByRole('button', { name: /客服A · 1\/4/ }));

        await waitFor(() => {
            expect(mockApi.getQualityReviewCases).toHaveBeenLastCalledWith(expect.objectContaining({
                accountId: 3,
                reviewedHandlerId: 5,
                status: 'completed',
                result: 'failed',
            }));
        });
        const lastCall = mockApi.getQualityReviewCases.mock.calls.at(-1)?.[0];
        expect(lastCall).toEqual(expect.not.objectContaining({
            assignedReviewerId: 5,
        }));
    });

    it('shows selected detail as read-only in quality review details', async () => {
        setupDefaults();
        mockApi.getQualityReviewCase.mockResolvedValueOnce({
            ...caseDetail,
            case: {
                ...caseDetail.case,
                status: 'completed',
                reviewResult: 'failed',
                reviewNotes: '回复没有解释退款规则。',
                assignedReviewer: { id: 99, username: 'qa-reviewer', displayName: '质检员' },
                assignedReviewerAt: '2026-06-29T02:00:00.000Z',
                reviewedAt: '2026-06-29T02:10:00.000Z',
            },
        });
        render(<QualityReviewModule accountId={3} onOpenEmail={vi.fn()} />);

        fireEvent.click(await screen.findByRole('button', { name: '质检明细' }));
        fireEvent.click(await screen.findByText('邮件 #101'));

        const panel = await screen.findByLabelText('质检详情');
        expect(await within(panel).findByText('回复没有解释退款规则。')).toBeTruthy();
        expect(within(panel).getByText('质检备注')).toBeTruthy();
        expect(within(panel).getByText('结论')).toBeTruthy();
        expect(within(panel).getByText('不通过')).toBeTruthy();
        expect(within(panel).getByText('客服')).toBeTruthy();
        expect(within(panel).getByText('客服A')).toBeTruthy();
        expect(within(panel).getByText('来源')).toBeTruthy();
        expect(within(panel).getByText('手工入队')).toBeTruthy();
        expect(within(panel).queryByText('质检明细为结果查看模式，不在此页面修改质检结论。')).toBeNull();
        expect(within(panel).queryByRole('button', { name: /保存质检结果/ })).toBeNull();
        expect(mockApi.updateQualityReviewCase).not.toHaveBeenCalled();
    });

    it('shows overview without a claim entry when no task is selected', async () => {
        setupDefaults();
        render(<QualityReviewModule accountId={3} onOpenEmail={vi.fn()} />);

        expect(await screen.findByText('请选择一封质检任务')).toBeTruthy();
        expect(screen.getAllByText('我的待办').length).toBeGreaterThan(0);
        expect(screen.getAllByText('今日完成').length).toBeGreaterThan(0);
        expect(screen.queryByRole('button', { name: /领取 10 条/ })).toBeNull();
        expect(screen.queryByText(/不通过必须写明原因/)).toBeNull();
        expect(mockApi.claimNextQualityReviewCases).not.toHaveBeenCalled();
    });

    it('uses the ticket number as the primary quality review task identifier when available', async () => {
        setupDefaults();
        mockApi.getQualityReviewCases.mockResolvedValue({
            cases: [{ ...caseDetail.case, targetTicketId: 3001 }],
            count: 1,
            page: 1,
            limit: 20,
        });

        render(<QualityReviewModule accountId={3} onOpenEmail={vi.fn()} />);

        expect(await screen.findByText('工单 #3001')).toBeTruthy();
        expect(screen.queryByText('邮件 #101')).toBeNull();
    });

    it('shows selected task in the fixed right reading panel and opens original email in a new tab', async () => {
        setupDefaults();
        const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
        render(<QualityReviewModule accountId={3} onOpenEmail={vi.fn()} />);

        fireEvent.click(await screen.findByText('邮件 #101'));

        const panel = await screen.findByLabelText('质检详情');
        expect(within(panel).getByText('客户来信内容')).toBeTruthy();
        expect(within(panel).getByText('对应客服回复')).toBeTruthy();
        expect(await within(panel).findByText('用户要求退款，客服已说明订阅情况。')).toBeTruthy();

        fireEvent.click(within(panel).getByRole('button', { name: /打开原邮件/ }));
        expect(openSpy).toHaveBeenCalledWith('/?emailId=101&accountId=3', '_blank', 'noopener,noreferrer');
    });

    it('renders quality review detail without html bodies and keeps thread timeline readable', async () => {
        setupDefaults();
        mockApi.getQualityReviewCase.mockResolvedValueOnce({
            ...caseDetail,
            primaryEmail: { ...caseDetail.primaryEmail, htmlBody: undefined },
            directReplies: [{ ...caseDetail.directReplies[0], htmlBody: undefined }],
            threadEmails: [
                { ...caseDetail.threadEmails[0], body: undefined, htmlBody: undefined, preview: '用户要求退款。' },
                { ...caseDetail.threadEmails[1], body: undefined, htmlBody: undefined, preview: '客服说明已核查订阅。' },
            ],
        });
        render(<QualityReviewModule accountId={3} onOpenEmail={vi.fn()} />);

        fireEvent.click(await screen.findByText('邮件 #101'));
        const panel = await screen.findByLabelText('质检详情');

        expect((await within(panel).findAllByText('Please refund my order.')).length).toBeGreaterThan(0);
        expect((await within(panel).findAllByText('We checked your subscription.')).length).toBeGreaterThan(0);
        expect(within(panel).getAllByText('用户要求退款。').length).toBeGreaterThan(0);
        expect(within(panel).getAllByText('客服说明已核查订阅。').length).toBeGreaterThan(0);
    });

    it('loads cached translation only on detail open and creates a translation job only after manual click', async () => {
        setupDefaults();
        render(<QualityReviewModule accountId={3} onOpenEmail={vi.fn()} />);

        fireEvent.click(await screen.findByText('邮件 #101'));
        const panel = await screen.findByLabelText('质检详情');
        await within(panel).findAllByText('Please refund my order.');

        await waitFor(() => {
            expect(globalThis.fetch).toHaveBeenCalledWith(expect.stringContaining('/api/translate/cache/101'), expect.any(Object));
        });
        expect(vi.mocked(globalThis.fetch).mock.calls.some(([url, init]) => String(url).includes('/api/translate/jobs') && init?.method === 'POST')).toBe(false);

        fireEvent.click(within(panel).getAllByRole('button', { name: '生成译文' })[0]);

        await waitFor(() => {
            expect(vi.mocked(globalThis.fetch).mock.calls.some(([url, init]) => String(url).includes('/api/translate/jobs') && init?.method === 'POST')).toBe(true);
        });
    });

    it('collapses long customer and reply bodies until the reviewer expands them', async () => {
        setupDefaults();
        const longBody = Array.from({ length: 260 }, (_, index) => `长内容段落 ${index}：这是一段用于模拟超长邮件正文的测试内容。`).join('\n');
        mockApi.getQualityReviewCase.mockResolvedValueOnce({
            ...caseDetail,
            primaryEmail: { ...caseDetail.primaryEmail, body: longBody, preview: longBody },
            directReplies: [{ ...caseDetail.directReplies[0], body: longBody, preview: longBody }],
            threadEmails: [
                { ...caseDetail.threadEmails[0], body: longBody, preview: longBody },
                { ...caseDetail.threadEmails[1], body: longBody, preview: longBody },
            ],
        });
        render(<QualityReviewModule accountId={3} />);

        fireEvent.click(await screen.findByText('邮件 #101'));
        const panel = await screen.findByLabelText('质检详情');

        expect(await within(panel).findAllByText('展开全文')).toHaveLength(2);
        expect(within(panel).getAllByText(/内容已收起/).length).toBeGreaterThan(0);

        fireEvent.click(within(panel).getAllByText('展开全文')[0]);
        expect(within(panel).getByText('收起内容')).toBeTruthy();
    });

    it('resets long body expansion state when switching selected review tasks', async () => {
        setupDefaults();
        const longBody = Array.from({ length: 260 }, (_, index) => `长邮件 ${index}：这是用于验证切换任务后折叠状态不串的正文。`).join('\n');
        const longDetail = {
            ...caseDetail,
            primaryEmail: { ...caseDetail.primaryEmail, body: longBody, preview: longBody },
            directReplies: [{ ...caseDetail.directReplies[0], body: longBody, preview: longBody }],
            threadEmails: [
                { ...caseDetail.threadEmails[0], body: longBody, preview: longBody },
                { ...caseDetail.threadEmails[1], body: longBody, preview: longBody },
            ],
        };
        mockApi.getQualityReviewCase
            .mockResolvedValueOnce(longDetail)
            .mockResolvedValueOnce({
                ...longDetail,
                case: { ...longDetail.case, id: 12, targetEmailId: 201, category: 'product_failed' },
                primaryEmail: { ...longDetail.primaryEmail, id: 201, subject: 'Generation failed' },
                directReplies: [{ ...longDetail.directReplies[0], id: 202, replyTo: 201 }],
                threadEmails: [
                    { ...longDetail.threadEmails[0], id: 201, subject: 'Generation failed' },
                    { ...longDetail.threadEmails[1], id: 202, replyTo: 201 },
                ],
            });
        render(<QualityReviewModule accountId={3} />);

        fireEvent.click(await screen.findByText('邮件 #101'));
        const panel = await screen.findByLabelText('质检详情');
        fireEvent.click((await within(panel).findAllByText('展开全文'))[0]);
        expect(within(panel).getByText('收起内容')).toBeTruthy();

        const secondTaskRow = (await screen.findByText('邮件 #201')).closest('.qr-task-row') as HTMLElement;
        fireEvent.click(secondTaskRow);
        await waitFor(() => {
            expect(mockApi.getQualityReviewCase).toHaveBeenCalledWith(12, 3);
        });
        const nextPanel = await screen.findByLabelText('质检详情');
        await within(nextPanel).findByRole('heading', { name: 'Generation failed' });

        await waitFor(() => {
            expect(within(nextPanel).queryByText('收起内容')).toBeNull();
        });
        expect(await within(nextPanel).findAllByText('展开全文')).toHaveLength(2);
    });

    it('requires notes before saving a failed review result', async () => {
        setupDefaults();
        render(<QualityReviewModule accountId={3} />);

        fireEvent.click(await screen.findByText('邮件 #101'));
        await screen.findByLabelText('质检详情');

        fireEvent.click(screen.getByRole('button', { name: /质检结论/ }));
        const resultMenu = screen.getAllByText('质检结论').find(item => item.classList.contains('custom-dropdown-header'))?.closest('.custom-dropdown-menu') as HTMLElement;
        fireEvent.click(within(resultMenu).getByText('不通过'));
        await waitFor(() => {
            expect(screen.getByRole('button', { name: /^不通过$/ })).toBeTruthy();
        });
        fireEvent.click(screen.getByRole('button', { name: /保存质检结果/ }));

        expect(await screen.findByText('不通过必须填写质检备注。')).toBeTruthy();
        expect(mockApi.updateQualityReviewCase).not.toHaveBeenCalled();
    });

    it('disables saving when the case is claimed by another reviewer', async () => {
        setupDefaults();
        mockApi.getQualityReviewCase.mockResolvedValueOnce({
            ...caseDetail,
            case: {
                ...caseDetail.case,
                assignedReviewer: { id: 7, username: 'reviewer-b', displayName: '质检B' },
                assignedReviewerAt: '2026-06-29T01:06:00.000Z',
            },
        });
        render(<QualityReviewModule accountId={3} />);

        fireEvent.click(await screen.findByText('邮件 #101'));

        expect(await screen.findByText(/该任务已由 质检B 接单/)).toBeTruthy();
        expect((screen.getByRole('button', { name: /保存质检结果/ }) as HTMLButtonElement).disabled).toBe(true);
        expect((screen.getByPlaceholderText('质检备注；不通过必须填写原因') as HTMLTextAreaElement).disabled).toBe(true);
    });

    it('saves pass or fail using the new two-result contract', async () => {
        setupDefaults();
        render(<QualityReviewModule accountId={3} />);

        fireEvent.click(await screen.findByText('邮件 #101'));
        const panel = await screen.findByLabelText('质检详情');

        fireEvent.click(within(panel).getByRole('button', { name: /质检中/ }));
        fireEvent.click(await within(panel).findByText('已完成'));
        fireEvent.click(within(panel).getByRole('button', { name: /质检结论/ }));
        fireEvent.click(await screen.findByText('通过'));
        fireEvent.click(screen.getByRole('button', { name: /保存质检结果/ }));

        await waitFor(() => {
            expect(mockApi.updateQualityReviewCase).toHaveBeenCalledWith(11, expect.objectContaining({
                accountId: 3,
                status: 'completed',
                reviewResult: 'passed',
            }));
        });
    });

    it('clears a selected review result before saving', async () => {
        setupDefaults();
        render(<QualityReviewModule accountId={3} />);

        fireEvent.click(await screen.findByText('邮件 #101'));
        await screen.findByLabelText('质检详情');

        fireEvent.click(screen.getByRole('button', { name: /质检结论/ }));
        fireEvent.click(await screen.findByText('通过'));
        fireEvent.click(screen.getByRole('button', { name: /清空质检结论/ }));
        fireEvent.click(screen.getByRole('button', { name: /保存质检结果/ }));

        await waitFor(() => {
            expect(mockApi.updateQualityReviewCase).toHaveBeenCalledWith(11, expect.objectContaining({
                reviewResult: null,
            }));
        });
    });

    it('removes a workbench task from the visible queue immediately without deleting the email', async () => {
        setupDefaults();
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        render(<QualityReviewModule accountId={3} />);

        expect(await screen.findByText('邮件 #101')).toBeTruthy();
        fireEvent.click(await screen.findByRole('button', { name: /移出待质检队列 邮件 101/ }));

        await waitFor(() => {
            expect(mockApi.updateQualityReviewCase).toHaveBeenCalledWith(11, {
                accountId: 3,
                status: 'ignored',
            });
        });
        await waitFor(() => {
            const remainingRows = document.querySelectorAll('.qr-task-row');
            expect([...remainingRows].some(row => row.textContent?.includes('邮件 #101'))).toBe(false);
        });
        expect(await screen.findByText('已将邮件 #101 移出待质检队列')).toBeTruthy();
    });

    it('keeps intake operations inside the quality pool and searches candidates with handler group', async () => {
        setupDefaults();
        render(<QualityReviewModule accountId={3} />);

        expect(screen.queryByRole('button', { name: '入队管理' })).toBeNull();
        fireEvent.click(await screen.findByRole('button', { name: '质检池' }));
        expect(await screen.findByText('日常随机抽样')).toBeTruthy();
        await openAdvancedIntake();
        fireEvent.click(screen.getByRole('button', { name: /候选搜索/ }));

        await waitFor(() => {
            expect(mockApi.getQualityReviewCandidates).toHaveBeenCalledWith(expect.objectContaining({
                accountId: 3,
                handlerGroup: 'agent',
                limit: 50,
            }));
        });
        expect(await screen.findByText('Refund issue')).toBeTruthy();
    });

    it('does not refill stale candidate results or lock actions after filters change during search', async () => {
        setupDefaults();
        const firstSearch = deferred<Awaited<ReturnType<typeof api.getQualityReviewCandidates>>>();
        mockApi.getQualityReviewCandidates.mockImplementationOnce(() => firstSearch.promise);
        render(<QualityReviewModule accountId={3} />);

        fireEvent.click(await screen.findByRole('button', { name: '质检池' }));
        await openAdvancedIntake();
        const searchButton = await screen.findByRole('button', { name: /候选搜索/ });
        fireEvent.click(searchButton);

        await waitFor(() => {
            expect(mockApi.getQualityReviewCandidates).toHaveBeenCalledTimes(1);
        });
        expect((searchButton as HTMLButtonElement).disabled).toBe(true);

        fireEvent.click(screen.getByRole('button', { name: /问题类型筛选/ }));
        fireEvent.click(await screen.findByRole('button', { name: /（产品）生成失败/ }));

        await waitFor(() => {
            expect((screen.getByRole('button', { name: /候选搜索/ }) as HTMLButtonElement).disabled).toBe(false);
        });

        await act(async () => {
            firstSearch.resolve({
                candidates: [
                    {
                        id: 101,
                        accountId: 3,
                        subject: 'Refund issue',
                        from: 'user@example.com',
                        fromName: 'User',
                        receivedAt: '2026-06-29T01:00:00.000Z',
                        category: 'account_refund',
                        emailCategory: null,
                        ticketCategory: 'account_refund',
                        handlingStatus: null,
                        status: 'pending',
                        isReplied: true,
                        isForwarded: false,
                        assignedTo: null,
                        assignee: { id: 5, username: 'agent-a', displayName: '客服A' },
                        preview: 'preview',
                    },
                ],
                count: 1,
                page: 1,
                limit: 50,
            });
        });

        expect(screen.queryByText('Refund issue')).toBeNull();
        expect((screen.getByRole('button', { name: /候选搜索/ }) as HTMLButtonElement).disabled).toBe(false);
    });

    it('refreshes the pool list after random intake creates review cases', async () => {
        setupDefaults();
        render(<QualityReviewModule accountId={3} />);

        fireEvent.click(await screen.findByRole('button', { name: '质检池' }));
        const randomButton = screen.getByRole('button', { name: /随机抽样/ }) as HTMLButtonElement;
        expect(randomButton.disabled).toBe(true);

        await selectFirstVisibleDateRange();
        fireEvent.click(screen.getByRole('button', { name: /随机抽样/ }));

        await waitFor(() => {
            expect(mockApi.createQualityReviewRandomBatch).toHaveBeenCalledWith(expect.objectContaining({
                accountId: 3,
                filters: expect.objectContaining({
                    receivedFrom: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
                    receivedTo: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
                    handlerGroup: 'agent',
                }),
            }));
        });
        await waitFor(() => {
            expect(mockApi.getQualityReviewCases).toHaveBeenCalledWith(expect.objectContaining({
                accountId: 3,
                scope: 'active',
            }));
        });
        expect(await screen.findByText(/随机抽样完成/)).toBeTruthy();
    });

    it('shows pool tab with batch claim and claim-next actions', async () => {
        setupDefaults();
        render(<QualityReviewModule accountId={3} />);

        fireEvent.click(await screen.findByRole('button', { name: '质检池' }));
        fireEvent.click(await screen.findByLabelText('选择质检任务 11'));
        fireEvent.click(screen.getByRole('button', { name: /批量接单/ }));

        await waitFor(() => {
            expect(mockApi.bulkClaimQualityReviewCases).toHaveBeenCalledWith({ accountId: 3, caseIds: [11] });
        });
    });

    it('removes a pool task from the visible queue immediately without deleting the email', async () => {
        setupDefaults();
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        render(<QualityReviewModule accountId={3} />);

        fireEvent.click(await screen.findByRole('button', { name: '质检池' }));
        expect(await screen.findByText('邮件 #101')).toBeTruthy();
        fireEvent.click(await screen.findByRole('button', { name: /移出待质检队列 邮件 101/ }));

        await waitFor(() => {
            expect(mockApi.updateQualityReviewCase).toHaveBeenCalledWith(11, {
                accountId: 3,
                status: 'ignored',
            });
        });
        await waitFor(() => {
            expect(screen.queryByText('邮件 #101')).toBeNull();
        });
        expect(await screen.findByText('已将邮件 #101 移出待质检队列')).toBeTruthy();
    });

    it('does not combine pool scope with assigned reviewer filter', async () => {
        setupDefaults();
        render(<QualityReviewModule accountId={3} />);

        fireEvent.click(await screen.findByRole('button', { name: '质检池' }));
        fireEvent.click(await screen.findByRole('button', { name: /质检员筛选/ }));
        fireEvent.click(await screen.findByText('支持组长'));

        await waitFor(() => {
            expect(mockApi.getQualityReviewCases).toHaveBeenLastCalledWith(expect.objectContaining({
                accountId: 3,
                assignedReviewerId: 100,
            }));
        });
        const lastCall = mockApi.getQualityReviewCases.mock.calls.at(-1)?.[0];
        expect(lastCall?.scope).toBeUndefined();
    });

    it('clears workbench filters back to default request params', async () => {
        setupDefaults();
        render(<QualityReviewModule accountId={3} />);

        await screen.findByText('邮件 #101');
        fireEvent.click(screen.getByRole('button', { name: /更多筛选/ }));
        fireEvent.click(screen.getByRole('button', { name: /问题类型筛选/ }));
        const categoryMenu = screen.getAllByText('问题类型').find(item => item.classList.contains('custom-dropdown-header'))?.closest('.custom-dropdown-menu') as HTMLElement;
        fireEvent.click(within(categoryMenu).getByText('（账户）退款问题'));
        await waitFor(() => {
            expect(mockApi.getQualityReviewCases).toHaveBeenLastCalledWith(expect.objectContaining({
                category: 'account_refund',
            }));
        });

        fireEvent.click(screen.getByRole('button', { name: /清空问题类型筛选/ }));
        await waitFor(() => {
            expect(mockApi.getQualityReviewCases).toHaveBeenLastCalledWith(expect.not.objectContaining({
                category: expect.any(String),
            }));
        });
        expect(mockApi.getQualityReviewCases.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({
            accountId: 3,
            scope: 'mine_active',
            handlerGroup: 'all',
        }));
    });

    it('clears pool status and reviewer filters back to active queue semantics', async () => {
        setupDefaults();
        render(<QualityReviewModule accountId={3} />);

        fireEvent.click(await screen.findByRole('button', { name: '质检池' }));
        fireEvent.click(await screen.findByRole('button', { name: /状态筛选/ }));
        const statusMenu = screen.getAllByText('状态').find(item => item.classList.contains('custom-dropdown-header'))?.closest('.custom-dropdown-menu') as HTMLElement;
        fireEvent.click(within(statusMenu).getByText('待质检'));
        fireEvent.click(screen.getByRole('button', { name: /清空状态筛选/ }));

        await waitFor(() => {
            expect(mockApi.getQualityReviewCases).toHaveBeenLastCalledWith(expect.objectContaining({
                accountId: 3,
                scope: 'active',
            }));
        });
        expect(mockApi.getQualityReviewCases.mock.calls.at(-1)?.[0]).toEqual(expect.not.objectContaining({
            status: expect.any(String),
        }));
        expect(mockApi.getQualityReviewCases.mock.calls.at(-1)?.[0]).toEqual(expect.not.objectContaining({
            assignedReviewerId: expect.anything(),
        }));

        fireEvent.click(screen.getByRole('button', { name: /质检员筛选/ }));
        fireEvent.click(await screen.findByText('支持组长'));
        fireEvent.click(screen.getByRole('button', { name: /清空质检员筛选/ }));

        await waitFor(() => {
            expect(mockApi.getQualityReviewCases).toHaveBeenLastCalledWith(expect.objectContaining({
                scope: 'active',
            }));
        });
        expect(mockApi.getQualityReviewCases.mock.calls.at(-1)?.[0]).toEqual(expect.not.objectContaining({
            assignedReviewerId: expect.anything(),
        }));
    });

    it('disables pool claim-next when status or reviewer filters are active', async () => {
        setupDefaults();
        render(<QualityReviewModule accountId={3} />);

        fireEvent.click(await screen.findByRole('button', { name: '质检池' }));
        fireEvent.click(await screen.findByRole('button', { name: /状态筛选/ }));
        const statusMenu = screen.getAllByText('状态').find(item => item.classList.contains('custom-dropdown-header'))?.closest('.custom-dropdown-menu') as HTMLElement;
        fireEvent.click(within(statusMenu).getByText('待质检'));

        const claimNextButton = screen.getByRole('button', { name: /按筛选领取/ }) as HTMLButtonElement;
        expect(claimNextButton.disabled).toBe(true);
        expect(screen.getByText('按筛选领取只支持安全筛选；请先清空状态和质检员筛选。')).toBeTruthy();
    });

    it('translates backend quality review errors into Chinese user messages', () => {
        expect(toQualityReviewUserMessage('caseIds is required')).toBe('请先勾选要操作的质检任务。');
        expect(toQualityReviewUserMessage('Invalid claim-next filter: status')).toBe('当前筛选条件不支持一键领取，请清空状态或质检员筛选后再试。');
        expect(toQualityReviewUserMessage('candidate count 6000 exceeds maximum 5000; narrow filters')).toBe('候选邮件数量过多，请缩小日期、问题类型或处理人范围。');
    });

    it('shows backend quality review errors as Chinese UI messages', async () => {
        setupDefaults();
        mockApi.createQualityReviewRandomBatch.mockRejectedValueOnce(new Error('candidate count 6000 exceeds maximum 5000; narrow filters'));
        render(<QualityReviewModule accountId={3} />);

        fireEvent.click(await screen.findByRole('button', { name: '质检池' }));
        await selectFirstVisibleDateRange();
        fireEvent.click(screen.getByRole('button', { name: /随机抽样/ }));

        expect(await screen.findByText('候选邮件数量过多，请缩小日期、问题类型或处理人范围。')).toBeTruthy();
    });

    it('also disables pool claim-next when reviewer filter is active', async () => {
        setupDefaults();
        render(<QualityReviewModule accountId={3} />);

        fireEvent.click(await screen.findByRole('button', { name: '质检池' }));
        fireEvent.click(await screen.findByRole('button', { name: /质检员筛选/ }));
        fireEvent.click(await screen.findByText('支持组长'));

        const claimNextButton = screen.getByRole('button', { name: /按筛选领取/ }) as HTMLButtonElement;
        expect(claimNextButton.disabled).toBe(true);
        expect(screen.getByText('按筛选领取只支持安全筛选；请先清空状态和质检员筛选。')).toBeTruthy();
    });

    it('shows statistics tab with reviewer workload and handler quality', async () => {
        setupDefaults();
        render(<QualityReviewModule accountId={3} />);

        fireEvent.click(await screen.findByRole('button', { name: '质检统计' }));

        expect(await screen.findByText('质检人工作量')).toBeTruthy();
        expect(screen.getByText('客服质量表现')).toBeTruthy();
        expect(screen.queryByText('不通过类型分布')).toBeNull();
        expect(await screen.findByText('质检员')).toBeTruthy();
        expect(screen.getAllByText('客服A').length).toBeGreaterThan(0);
        expect(screen.getAllByText('75%').length).toBeGreaterThan(0);
        expect(screen.getByText('25%')).toBeTruthy();
        await waitFor(() => {
            expect(mockApi.getQualityReviewStats).toHaveBeenLastCalledWith(expect.not.objectContaining({
                from: expect.any(String),
                to: expect.any(String),
            }));
        });
    });

    it('uses the selected email period for statistics and CSV export', async () => {
        const originalUrl = globalThis.URL;
        const createObjectURL = vi.fn(() => 'blob:quality-review-stats');
        const revokeObjectURL = vi.fn();
        class TestURL extends originalUrl {}
        Object.assign(TestURL, { createObjectURL, revokeObjectURL });
        vi.stubGlobal('URL', TestURL);
        vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

        setupDefaults();
        render(<QualityReviewModule accountId={3} />);

        fireEvent.click(await screen.findByRole('button', { name: '质检统计' }));
        expect(await screen.findByText('邮件周期')).toBeTruthy();
        await selectFirstVisibleDateRange();

        let selectedRange: { from?: string; to?: string } | undefined;
        await waitFor(() => {
            const call = mockApi.getQualityReviewStats.mock.calls.at(-1)?.[0];
            expect(call).toEqual(expect.objectContaining({
                from: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
                to: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
            }));
            selectedRange = { from: call?.from, to: call?.to };
        });

        fireEvent.click(screen.getByRole('button', { name: /导出 CSV/ }));
        await waitFor(() => {
            expect(mockApi.exportQualityReviewStats).toHaveBeenLastCalledWith(expect.objectContaining(selectedRange));
        });
        expect(createObjectURL).toHaveBeenCalledTimes(1);
        expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    });

    it('clears statistics reviewer filter back to all reviewers', async () => {
        setupDefaults();
        render(<QualityReviewModule accountId={3} />);

        fireEvent.click(await screen.findByRole('button', { name: '质检统计' }));
        fireEvent.click(await screen.findByRole('button', { name: /质检员筛选/ }));
        fireEvent.click(await screen.findByText('支持组长'));

        await waitFor(() => {
            expect(mockApi.getQualityReviewStats).toHaveBeenLastCalledWith(expect.objectContaining({
                reviewerId: 100,
            }));
        });

        fireEvent.click(screen.getByRole('button', { name: /清空质检员筛选/ }));
        await waitFor(() => {
            expect(mockApi.getQualityReviewStats).toHaveBeenLastCalledWith(expect.not.objectContaining({
                reviewerId: expect.any(Number),
            }));
        });
    });

    it('auto clears action success messages', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        setupDefaults();
        render(<QualityReviewModule accountId={3} />);

        fireEvent.click(await screen.findByText('邮件 #101'));
        const panel = await screen.findByLabelText('质检详情');
        fireEvent.click(within(panel).getByRole('button', { name: /质检中/ }));
        fireEvent.click(await within(panel).findByText('已完成'));
        fireEvent.click(within(panel).getByRole('button', { name: /质检结论/ }));
        const resultMenu = within(panel).getAllByText('质检结论').find(item => item.classList.contains('custom-dropdown-header'))?.closest('.custom-dropdown-menu') as HTMLElement;
        fireEvent.click(within(resultMenu).getByText('通过'));
        fireEvent.click(screen.getByRole('button', { name: /保存质检结果/ }));

        expect(await screen.findByText('质检结果已保存')).toBeTruthy();
        await act(async () => {
            await vi.advanceTimersByTimeAsync(3300);
        });
        await waitFor(() => {
            expect(screen.queryByText('质检结果已保存')).toBeNull();
        });
    });
});
