// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import AgentStatsPage from './AgentStatsPage';
import { invalidateCategoriesCache } from '../../api/categoriesCache';

function jsonResponse(body: unknown) {
    return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
    });
}

beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('token', 'test-token');
    invalidateCategoriesCache();
    vi.stubGlobal('ResizeObserver', class {
        observe() {}
        unobserve() {}
        disconnect() {}
    });
});

afterEach(() => {
    cleanup();
    invalidateCategoriesCache();
    vi.unstubAllGlobals();
    localStorage.clear();
});

describe('AgentStatsPage deduplicated totals and support opt-in metrics', () => {
    it('uses backend uniqueHandled total, shows support assigned/completed/actualHandled, and switches detail metric', async () => {
        const requestedUrls: string[] = [];
        vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
            const url = String(input);
            requestedUrls.push(url);
            if (url.includes('/api/categories')) {
                return jsonResponse([{ name: 'billing', displayName: '账单问题', color: '#2563eb' }]);
            }
            if (url.includes('/api/statistics/agents/summary')) {
                return jsonResponse({
                    agents: [
                        {
                            id: 1,
                            username: 'cs1',
                            displayName: '客服甲',
                            role: 'agent',
                            department: 'agent',
                            groupKind: 'customer_service',
                            assignedTicketCount: 4,
                            completedAssignedTicketCount: 3,
                            pendingTicketCount: 1,
                            actualHandledTicketCount: 2,
                            handledTicketCount: 3,
                        },
                        {
                            id: 27,
                            username: 'sup27',
                            displayName: '支持乙',
                            role: 'agent',
                            department: 'support',
                            groupKind: 'support',
                            assignedTicketCount: 2,
                            completedAssignedTicketCount: 1,
                            pendingTicketCount: 1,
                            actualHandledTicketCount: 5,
                            handledTicketCount: 5,
                        },
                    ],
                    totals: {
                        assigned: 6,
                        completedAssigned: 4,
                        pendingAssigned: 2,
                        customerServiceAssigned: 4,
                        customerServiceCompletedAssigned: 3,
                        supportAssigned: 2,
                        supportCompletedAssigned: 1,
                        supportActualHandled: 5,
                        uniqueHandled: 7,
                    },
                    dailyTrend: [
                        { date: '2026-12-10', assigned: 6, handled: 7, completedAssigned: 4 },
                    ],
                });
            }
            if (url.includes('/api/statistics/agents/27/detail') && url.includes('metric=assignedCompleted')) {
                return jsonResponse({
                    metric: 'assignedCompleted',
                    summary: {
                        assignedTicketCount: 2,
                        completedAssignedTicketCount: 1,
                        actualHandledTicketCount: 5,
                        handledTicketCount: 5,
                        pendingTicketCount: 1,
                    },
                    categoryDistribution: [],
                    statusDistribution: {},
                    tickets: [
                        {
                            ticketId: 902,
                            emailId: 802,
                            latestAssignedAt: '2026-12-10T03:00:00Z',
                            handledAt: '2026-12-10T04:00:00Z',
                            assignedTo: { id: 27, displayName: '支持乙' },
                            handledBy: { id: 1, displayName: '客服甲' },
                            email: {
                                id: 802,
                                subject: '支持组指派但由客服代办的邮件',
                                from: 'vip@example.com',
                                receivedAt: '2026-12-10T01:00:00Z',
                                category: 'billing',
                                handlingStatus: 'replied_closed',
                                isReplied: true,
                            },
                        },
                    ],
                    pendingTickets: [],
                    pagination: { page: 1, limit: 15, total: 1, totalPages: 1 },
                    pendingPagination: { page: 1, limit: 50, total: 1, totalPages: 1 },
                });
            }
            if (url.includes('/api/statistics/agents/27/detail')) {
                return jsonResponse({
                    metric: 'handled',
                    summary: {
                        assignedTicketCount: 2,
                        completedAssignedTicketCount: 1,
                        actualHandledTicketCount: 5,
                        handledTicketCount: 5,
                        pendingTicketCount: 1,
                    },
                    categoryDistribution: [],
                    statusDistribution: {},
                    tickets: [
                        {
                            ticketId: 901,
                            emailId: 801,
                            latestAssignedAt: '2026-12-10T02:00:00Z',
                            handledAt: '2026-12-10T03:00:00Z',
                            assignedTo: { id: 1, displayName: '客服甲' },
                            handledBy: { id: 27, displayName: '支持乙' },
                            email: {
                                id: 801,
                                subject: '支持组本人协助处理的邮件',
                                from: 'user@example.com',
                                receivedAt: '2026-12-10T01:00:00Z',
                                category: 'billing',
                                handlingStatus: 'replied_closed',
                                isReplied: true,
                            },
                        },
                    ],
                    pendingTickets: [],
                    pagination: { page: 1, limit: 15, total: 5, totalPages: 1 },
                    pendingPagination: { page: 1, limit: 50, total: 1, totalPages: 1 },
                });
            }
            return jsonResponse({});
        }));

        render(<AgentStatsPage accountId={1} canExport />);

        // Top hero shows deduplicated uniqueHandled = 7 (NOT 3 + 5 = 8!)
        expect(await screen.findByText('个工单已处理（去重）')).toBeTruthy();
        expect(screen.getByText('7')).toBeTruthy();
        // Support row shows real assigned=2, actualHandled=5, and completion rate 50% (1/2, NOT 5/2!)
        const supportRow = screen.getByText('支持乙').closest('tr') as HTMLElement;
        expect(supportRow.textContent).toContain('2');
        expect(supportRow.textContent).toContain('5');
        expect(supportRow.textContent).toContain('50%');

        // Open support detail drawer
        fireEvent.click(supportRow);
        expect(await screen.findByText('支持组本人协助处理的邮件')).toBeTruthy();
        expect(screen.getByText('周期内指派待处理')).toBeTruthy();
        expect(screen.getByText('负责人 客服甲')).toBeTruthy();
        expect(screen.getByText('处理人 支持乙')).toBeTruthy();

        // Switch to 指派已完成 tab -> fetches metric=assignedCompleted
        fireEvent.click(screen.getByRole('tab', { name: /指派已完成/ }));
        expect(await screen.findByText('支持组指派但由客服代办的邮件')).toBeTruthy();
        await waitFor(() => {
            expect(requestedUrls.some(url => url.includes('metric=assignedCompleted'))).toBe(true);
        });
    });

    it('always shows metric toggle even when counts match with different ticket sets or when support assignedCompleted is zero', async () => {
        vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.includes('/api/categories')) return jsonResponse([]);
            if (url.includes('/api/statistics/agents/summary')) {
                return jsonResponse({
                    totals: {
                        assigned: 1,
                        completedAssigned: 1,
                        pendingAssigned: 0,
                        customerServiceAssigned: 1,
                        customerServiceCompletedAssigned: 1,
                        supportAssigned: 0,
                        supportCompletedAssigned: 0,
                        supportActualHandled: 2,
                        uniqueHandled: 2,
                    },
                    dailyTrend: [],
                    agents: [
                        {
                            id: 1,
                            username: 'cs1',
                            displayName: '客服甲',
                            role: 'agent',
                            department: 'agent',
                            groupKind: 'customer_service',
                            assignedTicketCount: 1,
                            completedAssignedTicketCount: 1,
                            pendingTicketCount: 0,
                            actualHandledTicketCount: 1,
                            handledTicketCount: 1,
                        },
                        {
                            id: 27,
                            username: 'sup27',
                            displayName: '支持乙',
                            role: 'agent',
                            department: 'support',
                            groupKind: 'support',
                            assignedTicketCount: 0,
                            completedAssignedTicketCount: 0,
                            pendingTicketCount: 0,
                            actualHandledTicketCount: 2,
                            handledTicketCount: 2,
                        },
                    ],
                });
            }
            if (url.includes('/api/statistics/agents/1/detail') && url.includes('metric=actualHandled')) {
                return jsonResponse({
                    metric: 'actualHandled',
                    summary: { assignedTicketCount: 1, completedAssignedTicketCount: 1, actualHandledTicketCount: 1, handledTicketCount: 1, pendingTicketCount: 0 },
                    categoryDistribution: [],
                    statusDistribution: {},
                    tickets: [{ ticketId: 102, emailId: 202, latestAssignedAt: null, handledAt: '2026-12-16T17:00:00Z', email: { id: 202, subject: '客服甲代办别人的邮件', from: 'b@example.com', receivedAt: '2026-12-16T16:30:00Z' } }],
                    pendingTickets: [],
                    pagination: { page: 1, limit: 15, total: 1, totalPages: 1 },
                    pendingPagination: { page: 1, limit: 50, total: 0, totalPages: 0 },
                });
            }
            if (url.includes('/api/statistics/agents/1/detail')) {
                return jsonResponse({
                    metric: 'handled',
                    summary: { assignedTicketCount: 1, completedAssignedTicketCount: 1, actualHandledTicketCount: 1, handledTicketCount: 1, pendingTicketCount: 0 },
                    categoryDistribution: [],
                    statusDistribution: {},
                    tickets: [{ ticketId: 101, emailId: 201, latestAssignedAt: '2026-12-16T16:30:00Z', handledAt: '2026-12-16T17:00:00Z', email: { id: 201, subject: '指派给客服甲的邮件', from: 'a@example.com', receivedAt: '2026-12-16T16:00:00Z' } }],
                    pendingTickets: [],
                    pagination: { page: 1, limit: 15, total: 1, totalPages: 1 },
                    pendingPagination: { page: 1, limit: 50, total: 0, totalPages: 0 },
                });
            }
            if (url.includes('/api/statistics/agents/27/detail') && url.includes('metric=assignedCompleted')) {
                return jsonResponse({
                    metric: 'assignedCompleted',
                    summary: { assignedTicketCount: 0, completedAssignedTicketCount: 0, actualHandledTicketCount: 2, handledTicketCount: 2, pendingTicketCount: 0 },
                    categoryDistribution: [],
                    statusDistribution: {},
                    tickets: [],
                    pendingTickets: [],
                    pagination: { page: 1, limit: 15, total: 0, totalPages: 0 },
                    pendingPagination: { page: 1, limit: 50, total: 0, totalPages: 0 },
                });
            }
            if (url.includes('/api/statistics/agents/27/detail')) {
                return jsonResponse({
                    metric: 'handled',
                    summary: { assignedTicketCount: 0, completedAssignedTicketCount: 0, actualHandledTicketCount: 2, handledTicketCount: 2, pendingTicketCount: 0 },
                    categoryDistribution: [],
                    statusDistribution: {},
                    tickets: [{ ticketId: 103, emailId: 203, latestAssignedAt: null, handledAt: '2026-12-16T17:00:00Z', email: { id: 203, subject: '支持乙协助处理邮件', from: 'c@example.com', receivedAt: '2026-12-16T16:00:00Z' } }],
                    pendingTickets: [],
                    pagination: { page: 1, limit: 15, total: 2, totalPages: 1 },
                    pendingPagination: { page: 1, limit: 50, total: 0, totalPages: 0 },
                });
            }
            return jsonResponse({});
        }));

        render(<AgentStatsPage accountId={1} canExport={false} />);

        // CS agent with equal counts (1 vs 1) but different ticket sets MUST see toggle
        fireEvent.click(await screen.findByText('客服甲'));
        expect(await screen.findByText('指派给客服甲的邮件')).toBeTruthy();
        // Also verify Asia/Shanghai formatting: 2026-12-16T17:00:00Z === 12/17 01:00 CST
        expect(screen.getByText('12/17 01:00')).toBeTruthy();
        fireEvent.click(screen.getByRole('tab', { name: /本人实际处理（1）/ }));
        expect(await screen.findByText('客服甲代办别人的邮件')).toBeTruthy();

        // Close and open Support agent with completedAssigned = 0 -> toggle still visible and shows empty state
        fireEvent.click(screen.getByRole('button', { name: '关闭' }));
        fireEvent.click(screen.getByText('支持乙'));
        expect(await screen.findByText('支持乙协助处理邮件')).toBeTruthy();
        fireEvent.click(screen.getByRole('tab', { name: /指派已完成（0）/ }));
        expect(await screen.findByText('没有明细')).toBeTruthy();
    });

    it('ignores stale out-of-order drawer responses and hides stale tickets when a metric switch fails', async () => {
        const deferred: { resolveSlowAgent1: ((value: Response) => void) | null } = { resolveSlowAgent1: null };
        let failActualHandled = false;

        vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
            const url = String(input);
            if (url.includes('/api/categories')) return Promise.resolve(jsonResponse([]));
            if (url.includes('/api/statistics/agents/summary')) {
                return Promise.resolve(jsonResponse({
                    totals: { assigned: 2, completedAssigned: 2, pendingAssigned: 0, customerServiceAssigned: 2, customerServiceCompletedAssigned: 2, supportAssigned: 0, supportCompletedAssigned: 0, supportActualHandled: 0, uniqueHandled: 2 },
                    dailyTrend: [],
                    agents: [
                        { id: 1, username: 'cs1', displayName: '客服甲', role: 'agent', department: 'agent', groupKind: 'customer_service', assignedTicketCount: 1, completedAssignedTicketCount: 1, pendingTicketCount: 0, actualHandledTicketCount: 1, handledTicketCount: 1 },
                        { id: 12, username: 'cs2', displayName: '客服乙', role: 'agent', department: 'agent', groupKind: 'customer_service', assignedTicketCount: 1, completedAssignedTicketCount: 1, pendingTicketCount: 0, actualHandledTicketCount: 1, handledTicketCount: 1 },
                    ],
                }));
            }
            if (url.includes('/api/statistics/agents/1/detail')) {
                return new Promise<Response>(resolve => {
                    deferred.resolveSlowAgent1 = resolve;
                });
            }
            if (url.includes('/api/statistics/agents/12/detail') && url.includes('metric=actualHandled')) {
                if (failActualHandled) {
                    return Promise.resolve(new Response('boom', { status: 500 }));
                }
            }
            if (url.includes('/api/statistics/agents/12/detail')) {
                return Promise.resolve(jsonResponse({
                    metric: 'handled',
                    summary: { assignedTicketCount: 1, completedAssignedTicketCount: 1, actualHandledTicketCount: 1, handledTicketCount: 1, pendingTicketCount: 0 },
                    categoryDistribution: [],
                    statusDistribution: {},
                    tickets: [{ ticketId: 201, emailId: 301, latestAssignedAt: '2026-12-10T02:00:00Z', handledAt: '2026-12-10T03:00:00Z', email: { id: 301, subject: '客服乙的正确工单', from: 'ok@example.com', receivedAt: '2026-12-10T01:00:00Z' } }],
                    pendingTickets: [],
                    pagination: { page: 1, limit: 15, total: 1, totalPages: 1 },
                    pendingPagination: { page: 1, limit: 50, total: 0, totalPages: 0 },
                }));
            }
            return Promise.resolve(jsonResponse({}));
        }));

        render(<AgentStatsPage accountId={1} canExport={false} />);

        // Click Agent 1 (slow), close, then immediately click Agent 2 (fast)
        fireEvent.click(await screen.findByText('客服甲'));
        fireEvent.click(screen.getByRole('button', { name: '关闭' }));
        fireEvent.click(screen.getByText('客服乙'));
        expect(await screen.findByText('客服乙的正确工单')).toBeTruthy();

        // Now resolve slow Agent 1 response -> MUST NOT overwrite Agent 2's drawer!
        deferred.resolveSlowAgent1?.(jsonResponse({
            metric: 'handled',
            summary: { assignedTicketCount: 9, completedAssignedTicketCount: 9, actualHandledTicketCount: 9, handledTicketCount: 9, pendingTicketCount: 0 },
            categoryDistribution: [],
            statusDistribution: {},
            tickets: [{ ticketId: 999, emailId: 999, latestAssignedAt: null, handledAt: '2026-12-10T03:00:00Z', email: { id: 999, subject: '过期的客服甲工单', from: 'stale@example.com', receivedAt: '2026-12-10T01:00:00Z' } }],
            pendingTickets: [],
            pagination: { page: 1, limit: 15, total: 9, totalPages: 1 },
            pendingPagination: { page: 1, limit: 50, total: 0, totalPages: 0 },
        }));
        await waitFor(() => {
            expect(screen.queryByText('过期的客服甲工单')).toBeNull();
        });
        expect(screen.getByText('客服乙的正确工单')).toBeTruthy();

        // Fail metric switch -> MUST NOT continue showing previous metric's ticket rows
        failActualHandled = true;
        fireEvent.click(screen.getByRole('tab', { name: /本人实际处理/ }));
        expect(await screen.findByText(/获取数据失败/)).toBeTruthy();
        expect(screen.queryByText('客服乙的正确工单')).toBeNull();
    });

    it('uses Beijing current date (not UTC) as DateRangePicker maxDate after midnight CST', async () => {
        // 2026-12-16 17:00 UTC === 2026-12-17 01:00 CST (UTC is Dec 16, Beijing is Dec 17)
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-12-16T17:00:00.000Z'));
        try {
            vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
                const url = String(input);
                if (url.includes('/api/categories')) return jsonResponse([]);
                return jsonResponse({ totals: { assigned: 0, completedAssigned: 0, pendingAssigned: 0, customerServiceAssigned: 0, customerServiceCompletedAssigned: 0, supportAssigned: 0, supportCompletedAssigned: 0, supportActualHandled: 0, uniqueHandled: 0 }, dailyTrend: [], agents: [] });
            }));

            render(<AgentStatsPage accountId={1} canExport={false} />);
            await screen.findByText('这段时间没有客服数据');

            // Left calendar is Dec 2026 ([0]); Dec 17 is selectable while Dec 18 is disabled
            fireEvent.click(screen.getAllByText('选择日期')[0]);
            const dec17Cells = screen.getAllByText('17').filter(el => el.classList.contains('calendar-day'));
            const dec18Cells = screen.getAllByText('18').filter(el => el.classList.contains('calendar-day'));
            expect(dec17Cells.length).toBeGreaterThan(0);
            expect(dec17Cells[0].classList.contains('disabled')).toBe(false);
            expect(dec18Cells[0].classList.contains('disabled')).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });
});
