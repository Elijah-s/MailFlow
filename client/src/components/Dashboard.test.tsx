// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import Dashboard from './Dashboard';
import { invalidateCategoriesCache } from '../api/categoriesCache';
import { ACCOUNT_LIST_REFRESH_EVENT } from '../utils/accountLifecycle';

vi.mock('recharts', () => ({
    AreaChart: ({ children }: { children?: React.ReactNode }) => <div data-testid="area-chart">{children}</div>,
    Area: () => <div data-testid="area" />,
    BarChart: ({ children }: { children?: React.ReactNode }) => <div data-testid="bar-chart">{children}</div>,
    Bar: () => <div data-testid="bar" />,
    Cell: () => <div data-testid="cell" />,
    CartesianGrid: () => <div data-testid="grid" />,
    Legend: () => <div data-testid="legend" />,
    LineChart: ({ children }: { children?: React.ReactNode }) => <div data-testid="line-chart">{children}</div>,
    Line: () => <div data-testid="line" />,
    PieChart: ({ children }: { children?: React.ReactNode }) => <div data-testid="pie-chart">{children}</div>,
    Pie: () => <div data-testid="pie" />,
    ResponsiveContainer: ({ children }: { children?: React.ReactNode }) => <div data-testid="responsive-container">{children}</div>,
    Tooltip: () => <div data-testid="tooltip" />,
    XAxis: () => <div data-testid="x-axis" />,
    YAxis: () => <div data-testid="y-axis" />,
}));

vi.mock('./AnalyticsModule', () => ({
    default: () => <div data-testid="analytics-module">数据分析模块</div>,
}));

vi.mock('./QualityReviewModule', () => ({
    default: () => <div data-testid="quality-review-module">质检中心模块</div>,
}));

vi.mock('./TokenUsageModule', () => ({
    default: () => <div data-testid="token-usage-module">Token 消耗模块</div>,
}));

function jsonResponse(body: unknown) {
    return {
        ok: true,
        json: async () => body,
    } as Response;
}

function deferredResponse() {
    let resolve!: (value: Response) => void;
    const promise = new Promise<Response>(res => {
        resolve = res;
    });
    return {
        promise,
        async respond(response: Response) {
            await act(async () => {
                resolve(response);
                await promise;
            });
        },
    };
}

const ALL_DASHBOARD_PERMISSION_KEYS = [
    'email:view',
    'email:write',
    'analytics:view',
    'quality-review:view',
    'quality-review:manage',
    'dispute:view',
    'external-api:view',
    'external-api:manage',
    'token-usage:view',
    'ai:chat:use',
];

function dashboardUser(permissionKeys: string[] = ALL_DASHBOARD_PERMISSION_KEYS, overrides: Record<string, unknown> = {}) {
    return {
        role: 'agent',
        department: 'agent',
        username: 'agent-a',
        displayName: 'Agent A',
        authorization: {
            effectivePermissionKeys: permissionKeys,
        },
        ...overrides,
    };
}

beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('token', 'test-token');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith('/api/accounts')) {
            return jsonResponse([
                { id: 3, email: 'support@alpha.example.com', externalCode: 'ALPHA' },
            ]);
        }
        if (url.startsWith('/api/tickets')) {
            return jsonResponse({ tickets: [], total: 0, totalPages: 0 });
        }
        if (url.startsWith('/api/categories') || url.startsWith('/api/handlers')) {
            return jsonResponse([]);
        }
        if (url.startsWith('/api/dashboard/overview')) {
            return jsonResponse({
                summary: { totalReceived: 0, totalSent: 0, todayNew: 0, pending: 0 },
                trend: { labels: [], received: [], sent: [] },
                categoryDistribution: [],
                statusDistribution: {},
                hourlyActivity: [],
                responseEfficiency: { '1h': 0, '4h': 0, '24h': 0, more: 0 },
                period: '7d',
                generatedAt: '2026-07-02T00:00:00.000Z',
            });
        }
        return jsonResponse({});
    }));
});

afterEach(() => {
    cleanup();
    invalidateCategoriesCache();
    vi.unstubAllGlobals();
    localStorage.clear();
});

describe('Dashboard navigation persistence', () => {
    it('shows the workload export only when analytics and quality-review permissions are both present', async () => {
        localStorage.setItem('dashboard_active_module', 'agent-stats');
        render(
            <Dashboard currentUser={dashboardUser(['analytics:view'])} />
        );

        expect(await screen.findByRole('heading', { name: '客服数据' })).toBeTruthy();
        expect(screen.queryByRole('button', { name: '导出客服组工作量Excel' })).toBeNull();

        cleanup();
        render(
            <Dashboard currentUser={dashboardUser(['analytics:view', 'quality-review:view'])} />
        );

        expect(await screen.findByRole('button', { name: '导出客服组工作量Excel' })).toBeTruthy();
    });

    it('keeps the selected dashboard module after refresh', async () => {
        const { unmount } = render(
            <Dashboard currentUser={dashboardUser()} />
        );

        fireEvent.click(await screen.findByRole('button', { name: /质检中心/ }));

        expect(await screen.findByTestId('quality-review-module')).toBeTruthy();
        expect(localStorage.getItem('dashboard_active_module')).toBe('quality-review');

        unmount();
        render(<Dashboard currentUser={dashboardUser()} />);

        expect(await screen.findByTestId('quality-review-module')).toBeTruthy();
        await waitFor(() => {
            expect(screen.getByRole('button', { name: /质检中心/ }).className).toContain('active');
        });
    });

    it('falls back when the saved module is not visible to the current user', async () => {
        localStorage.setItem('dashboard_active_module', 'quality-review');

        render(
            <Dashboard
                currentUser={dashboardUser(['email:view'])}
            />
        );

        expect(await screen.findByRole('button', { name: /邮件工单/ })).toBeTruthy();
        expect(screen.queryByRole('button', { name: /质检中心/ })).toBeNull();
        expect(screen.queryByTestId('quality-review-module')).toBeNull();
        expect(screen.getByRole('button', { name: /邮件工单/ }).className).toContain('active');
    });

    it('does not show chat for support users unless ai chat permission is present', async () => {
        render(
            <Dashboard currentUser={dashboardUser(['email:view', 'analytics:view'])} />
        );

        expect(await screen.findByRole('button', { name: /数据总览/ })).toBeTruthy();
        expect(screen.queryByRole('button', { name: /^Chat$/ })).toBeNull();
    });

    it('keeps chat visible when ai chat permission is present', async () => {
        render(
            <Dashboard currentUser={dashboardUser(['email:view', 'ai:chat:use'])} />
        );

        expect(await screen.findByRole('button', { name: /^Chat$/ })).toBeTruthy();
    });

    it('shows dispute API not configured state for unconfigured business lines', async () => {
        localStorage.setItem('dashboard_active_module', 'dispute-logs');
        vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.startsWith('/api/accounts')) {
                return jsonResponse([
                    { id: 2, email: 'support@beta.example.com', externalCode: 'BETA' },
                ]);
            }
            if (url.startsWith('/api/dispute-logs/stats')) {
                return jsonResponse({
                    totalQueries: 0,
                    disputeQueries: 0,
                    noDisputeQueries: 0,
                    errorQueries: 0,
                    last24hQueries: 0,
                    disputeConfig: {
                        accountId: 2,
                        accountExternalCode: 'BETA',
                        configScope: 'missing',
                        configured: false,
                    },
                });
            }
            if (url.startsWith('/api/dispute-logs')) {
                return jsonResponse({
                    logs: [{
                        id: 99,
                        emailId: 200,
                        senderEmail: 'stale-beta-user@example.com',
                        hasDispute: false,
                        orderCount: 0,
                        totalAmount: '-',
                        error: null,
                        queriedAt: '2026-07-08T00:00:00.000Z',
                        apiResponse: [],
                        email: {
                            id: 200,
                            subject: 'Stale BETA row',
                            from: 'stale-beta-user@example.com',
                            receivedAt: '2026-07-08T00:00:00.000Z',
                        },
                    }],
                    pagination: { page: 1, limit: 20, total: 1, totalPages: 1 },
                });
            }
            if (url.startsWith('/api/dashboard/overview')) {
                return jsonResponse({
                    summary: { totalReceived: 0, totalSent: 0, todayNew: 0, pending: 0 },
                    trend: { labels: [], received: [], sent: [] },
                    categoryDistribution: [],
                    statusDistribution: {},
                    hourlyActivity: [],
                    responseEfficiency: { '1h': 0, '4h': 0, '24h': 0, more: 0 },
                    period: '7d',
                    generatedAt: '2026-07-02T00:00:00.000Z',
                });
            }
            return jsonResponse({});
        });

        render(<Dashboard currentUser={dashboardUser()} />);

        expect((await screen.findAllByText(/BETA 暂未配置相关 API Key/)).length).toBeGreaterThan(0);
        expect(screen.queryByText('stale-beta-user@example.com')).toBeNull();
        expect(screen.queryByText('Stale BETA row')).toBeNull();
        expect(screen.getByText('共 0 条记录')).toBeTruthy();
        await waitFor(() => {
            expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('/api/dispute-logs/stats?accountId=2'))).toBe(true);
            expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('/api/dispute-logs?page=1&limit=20&accountId=2'))).toBe(true);
        });
    });

    it('clears previous dispute rows immediately when switching business lines', async () => {
        localStorage.setItem('dashboard_active_module', 'dispute-logs');
        vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL) => {
            const url = String(input);
            const parsed = new URL(url, 'http://localhost');
            const accountId = parsed.searchParams.get('accountId');
            if (url.startsWith('/api/accounts')) {
                return jsonResponse([
                    { id: 1, email: 'contact@alpha.example.com', externalCode: 'ALPHA' },
                    { id: 2, email: 'support@beta.example.com', externalCode: 'BETA' },
                ]);
            }
            if (url.startsWith('/api/dispute-logs/stats')) {
                return jsonResponse(accountId === '2'
                    ? {
                        totalQueries: 0,
                        disputeQueries: 0,
                        noDisputeQueries: 0,
                        errorQueries: 0,
                        last24hQueries: 0,
                        disputeConfig: {
                            accountId: 2,
                            accountExternalCode: 'BETA',
                            configScope: 'missing',
                            configured: false,
                        },
                    }
                    : {
                        totalQueries: 1,
                        disputeQueries: 1,
                        noDisputeQueries: 0,
                        errorQueries: 0,
                        last24hQueries: 1,
                        disputeConfig: {
                            accountId: 1,
                            accountExternalCode: 'ALPHA',
                            configScope: 'default',
                            configured: true,
                        },
                    });
            }
            if (url.startsWith('/api/dispute-logs')) {
                return jsonResponse(accountId === '2'
                    ? {
                        logs: [],
                        pagination: { page: 1, limit: 20, total: 0, totalPages: 0 },
                    }
                    : {
                        logs: [{
                            id: 10,
                            emailId: 100,
                            senderEmail: 'alpha-user@example.com',
                            hasDispute: true,
                            orderCount: 1,
                            totalAmount: '$9.99 USD',
                            error: null,
                            queriedAt: '2026-07-08T00:00:00.000Z',
                            apiResponse: [],
                            email: {
                                id: 100,
                                subject: 'ALPHA dispute row',
                                from: 'alpha-user@example.com',
                                receivedAt: '2026-07-08T00:00:00.000Z',
                            },
                        }],
                        pagination: { page: 1, limit: 20, total: 1, totalPages: 1 },
                    });
            }
            if (url.startsWith('/api/dashboard/overview')) {
                return jsonResponse({
                    summary: { totalReceived: 0, totalSent: 0, todayNew: 0, pending: 0 },
                    trend: { labels: [], received: [], sent: [] },
                    categoryDistribution: [],
                    statusDistribution: {},
                    hourlyActivity: [],
                    responseEfficiency: { '1h': 0, '4h': 0, '24h': 0, more: 0 },
                    period: '7d',
                    generatedAt: '2026-07-02T00:00:00.000Z',
                });
            }
            return jsonResponse({});
        });

        render(<Dashboard currentUser={dashboardUser()} />);

        expect(await screen.findByText('alpha-user@example.com')).toBeTruthy();

        fireEvent.click(screen.getByRole('button', { name: 'ALP' }));
        fireEvent.click(await screen.findByRole('button', { name: /support@beta\.example\.com/ }));

        expect(screen.queryByText('alpha-user@example.com')).toBeNull();
        expect((await screen.findAllByText(/BETA 暂未配置相关 API Key/)).length).toBeGreaterThan(0);
    });

    it('discards stale manual dispute check results after switching business lines', async () => {
        localStorage.setItem('dashboard_active_module', 'dispute-logs');
        const manualCheck = deferredResponse();
        vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            const parsed = new URL(url, 'http://localhost');
            const accountId = parsed.searchParams.get('accountId');
            if (url.startsWith('/api/accounts')) {
                return jsonResponse([
                    { id: 1, email: 'contact@alpha.example.com', externalCode: 'ALPHA' },
                    { id: 2, email: 'support@beta.example.com', externalCode: 'BETA' },
                ]);
            }
            if (url.startsWith('/api/dispute-logs/stats')) {
                return jsonResponse(accountId === '2'
                    ? {
                        totalQueries: 0,
                        disputeQueries: 0,
                        noDisputeQueries: 0,
                        errorQueries: 0,
                        last24hQueries: 0,
                        disputeConfig: {
                            accountId: 2,
                            accountExternalCode: 'BETA',
                            configScope: 'missing',
                            configured: false,
                        },
                    }
                    : {
                        totalQueries: 0,
                        disputeQueries: 0,
                        noDisputeQueries: 0,
                        errorQueries: 0,
                        last24hQueries: 0,
                        disputeConfig: {
                            accountId: 1,
                            accountExternalCode: 'ALPHA',
                            configScope: 'default',
                            configured: true,
                        },
                    });
            }
            if (url.startsWith('/api/dispute-logs')) {
                return jsonResponse({
                    logs: [],
                    pagination: { page: 1, limit: 20, total: 0, totalPages: 0 },
                });
            }
            if (url.startsWith('/api/dispute-check')) {
                const body = JSON.parse(String(init?.body || '{}'));
                if (body.accountId === 1) {
                    return manualCheck.promise;
                }
            }
            if (url.startsWith('/api/dashboard/overview')) {
                return jsonResponse({
                    summary: { totalReceived: 0, totalSent: 0, todayNew: 0, pending: 0 },
                    trend: { labels: [], received: [], sent: [] },
                    categoryDistribution: [],
                    statusDistribution: {},
                    hourlyActivity: [],
                    responseEfficiency: { '1h': 0, '4h': 0, '24h': 0, more: 0 },
                    period: '7d',
                    generatedAt: '2026-07-02T00:00:00.000Z',
                });
            }
            return jsonResponse({});
        });

        render(<Dashboard currentUser={dashboardUser()} />);

        expect(await screen.findByText('默认争议 API 已配置')).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: /手动检测/ }));
        fireEvent.change(screen.getByPlaceholderText('输入邮箱进行手动检测...'), {
            target: { value: 'customer@example.com' },
        });
        fireEvent.click(screen.getByRole('button', { name: '检测' }));

        fireEvent.click(screen.getByRole('button', { name: 'ALP' }));
        fireEvent.click(await screen.findByRole('button', { name: /support@beta\.example\.com/ }));

        expect((await screen.findAllByText(/BETA 暂未配置相关 API Key/)).length).toBeGreaterThan(0);
        await manualCheck.respond(jsonResponse({
            hasDispute: true,
            orderCount: 1,
            totalAmount: '$9.99 USD',
            latestDisputeAt: '2026-07-08T00:00:00.000Z',
            disputeConfig: {
                accountId: 1,
                accountExternalCode: 'ALPHA',
                configScope: 'default',
                configured: true,
            },
        }));

        expect(screen.queryByText('发现争议记录')).toBeNull();
        expect(screen.queryByText('$9.99 USD')).toBeNull();
        expect(screen.getAllByText(/BETA 暂未配置相关 API Key/).length).toBeGreaterThan(0);
    });

    it('resets a stale selected account after accounts refresh and prevents old ticket requests from repainting', async () => {
        localStorage.setItem('dashboard_active_module', 'tickets');
        let accountsCallCount = 0;
        const staleTickets = deferredResponse();
        const ticketAccountRequests: Array<string | null> = [];

        vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL) => {
            const url = String(input);
            const parsed = new URL(url, 'http://localhost');
            if (url.startsWith('/api/accounts')) {
                accountsCallCount += 1;
                return jsonResponse(accountsCallCount === 1
                    ? [
                        { id: 1, email: 'contact@alpha.example.com', externalCode: 'ALPHA' },
                        { id: 2, email: 'support@beta.example.com', externalCode: 'BETA' },
                    ]
                    : [
                        { id: 2, email: 'support@beta.example.com', externalCode: 'BETA' },
                    ]);
            }
            if (url.startsWith('/api/tickets')) {
                const accountId = parsed.searchParams.get('accountId');
                ticketAccountRequests.push(accountId);
                if (accountId === '1') return staleTickets.promise;
                return jsonResponse({ tickets: [], total: 0, totalPages: 0 });
            }
            if (url.startsWith('/api/categories') || url.startsWith('/api/handlers')) {
                return jsonResponse([]);
            }
            return jsonResponse({});
        });

        render(<Dashboard currentUser={dashboardUser()} />);

        await waitFor(() => {
            expect(ticketAccountRequests).toContain('1');
        });

        act(() => {
            window.dispatchEvent(new Event(ACCOUNT_LIST_REFRESH_EVENT));
        });

        await waitFor(() => {
            expect(ticketAccountRequests).toContain('2');
        });

        expect(await screen.findByText('暂无工单数据')).toBeTruthy();
        await staleTickets.respond(jsonResponse({
            tickets: [{
                id: 10,
                emailId: 100,
                category: 'billing',
                status: 'open',
                priority: 'medium',
                assignedTo: null,
                notes: null,
                receivedAt: '2026-07-25T00:00:00.000Z',
                email: {
                    id: 100,
                    subject: 'Removed account ticket',
                    from: 'removed@example.com',
                    receivedAt: '2026-07-25T00:00:00.000Z',
                    folder: 'INBOX',
                    category: 'billing',
                    handlingStatus: null,
                    isReplied: false,
                    isForwarded: false,
                    preview: 'stale payload',
                    notes: null,
                },
            }],
            total: 1,
            totalPages: 1,
        }));

        expect(screen.queryByText('Removed account ticket')).toBeNull();
        expect(screen.getByText('暂无工单数据')).toBeTruthy();
    });

    it('shows an explicit empty state after the final operational account is removed', async () => {
        localStorage.setItem('dashboard_active_module', 'tickets');
        let accountsCallCount = 0;

        vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.startsWith('/api/accounts')) {
                accountsCallCount += 1;
                return jsonResponse(accountsCallCount === 1
                    ? [{ id: 1, email: 'contact@alpha.example.com', externalCode: 'ALPHA' }]
                    : []);
            }
            if (url.startsWith('/api/tickets')) {
                return jsonResponse({ tickets: [], total: 0, totalPages: 0 });
            }
            if (url.startsWith('/api/categories') || url.startsWith('/api/handlers')) {
                return jsonResponse([]);
            }
            return jsonResponse({});
        });

        render(<Dashboard currentUser={dashboardUser()} />);
        await screen.findByText('暂无工单数据');

        act(() => {
            window.dispatchEvent(new Event(ACCOUNT_LIST_REFRESH_EVENT));
        });

        expect(await screen.findByText('暂无可用邮箱')).toBeTruthy();
        expect(screen.queryByText('加载中...')).toBeNull();
    });
});
