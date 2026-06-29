// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import AnalyticsModule from './AnalyticsModule';

vi.mock('recharts', () => ({
    BarChart: ({ children }: { children?: React.ReactNode }) => <div data-testid="bar-chart">{children}</div>,
    Bar: () => <div data-testid="bar" />,
    XAxis: () => <div data-testid="x-axis" />,
    YAxis: () => <div data-testid="y-axis" />,
    CartesianGrid: () => <div data-testid="grid" />,
    Tooltip: () => <div data-testid="tooltip" />,
    ResponsiveContainer: ({ children }: { children?: React.ReactNode }) => <div data-testid="responsive-container">{children}</div>,
    Cell: () => <div data-testid="cell" />,
}));

vi.mock('./DateRangePicker', () => ({
    default: ({ startDate, endDate }: { startDate: string; endDate: string }) => (
        <div data-testid="date-range-picker">{startDate} - {endDate}</div>
    ),
}));

vi.mock('marked', () => ({
    marked: {
        parse: (markdown: string) => `<p>${markdown}</p>`,
    },
}));

vi.mock('dompurify', () => ({
    default: {
        sanitize: (html: string) => html,
    },
}));

function jsonResponse(body: unknown) {
    return {
        ok: true,
        json: async () => body,
        blob: async () => new Blob(),
    } as Response;
}

const weeklyReport = {
    period: {
        start: '2026-06-08',
        end: '2026-06-14',
        label: '06.08-06.14',
    },
    comparePeriod: {
        start: '2026-06-01',
        end: '2026-06-07',
        label: '06.01-06.07',
    },
    accountLabel: 'Example',
    summary: {
        current: {
            total: 12,
            handlingStatus: {
                replied_closed: 8,
                replied_followup: 1,
                pending_verification: 1,
                on_hold: 1,
                unset: 1,
            },
        },
        previous: {
            total: 8,
        },
        changeRate: '+50.00%',
        changeValue: 4,
    },
    categoryStats: [
        {
            accountLabel: 'Example',
            category: 'refund',
            displayName: '退款',
            current: 4,
            previous: 2,
            changeRate: '+100.00%',
            changeValue: 2,
        },
    ],
    senderStats: {
        currentUnique: 10,
        previousUnique: 7,
        newSenders: 3,
        repeatSenders: 2,
        changeRate: '+42.86%',
    },
    dailyTrend: [
        { date: '2026-06-08', dateShort: '06.08', count: 2 },
    ],
    generatedAt: '2026-06-16T00:00:00.000Z',
};

const savedReport = {
    found: true,
    id: 11,
    analysis: '# Example 项目周度用户反馈分析报告\n\n## 1. 数据总览\nSaved report',
    model: 'test-model',
    shareToken: 'share-token',
    createdAt: '2026-06-16T00:00:00.000Z',
    snapshotMeta: null,
    staleness: null,
};

const historyReport = {
    id: 12,
    accountLabel: 'Example',
    dateRangeStart: '2026-06-01',
    dateRangeEnd: '2026-06-07',
    shareToken: null,
    model: 'test-model',
    analysis: '# 历史报告',
    snapshotMeta: null,
    staleness: null,
    createdAt: '2026-06-15T00:00:00.000Z',
    updatedAt: '2026-06-15T00:00:00.000Z',
};

beforeEach(() => {
    localStorage.setItem('token', 'test-token');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith('/api/ai/models')) {
            return jsonResponse([]);
        }
        if (url.startsWith('/api/analytics/default-prompt')) {
            return jsonResponse({ prompt: 'default prompt' });
        }
        if (url.startsWith('/api/analytics/custom-prompt')) {
            return jsonResponse({ isDefault: true, prompt: '' });
        }
        if (url.startsWith('/api/analytics/weekly-report')) {
            return jsonResponse(weeklyReport);
        }
        if (url.startsWith('/api/analytics/reports')) {
            return jsonResponse([historyReport]);
        }
        if (url.startsWith('/api/analytics/saved-report')) {
            return jsonResponse(savedReport);
        }
        if (url.startsWith('/api/analytics/report/')) {
            return jsonResponse({ updatedAt: '2026-06-16T01:00:00.000Z' });
        }
        return jsonResponse({});
    }));
});

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
});

describe('AnalyticsModule editor smoke regression', () => {
    it('keeps main analysis save and cancel actions reachable in edit mode', async () => {
        render(<AnalyticsModule accountId={3} />);

        await screen.findByText(/Saved report/, {}, { timeout: 3000 });

        fireEvent.click(screen.getByRole('button', { name: /^编辑$/ }));

        const editor = document.querySelector<HTMLTextAreaElement>('textarea.analysis-editor-main');
        expect(editor?.value).toContain('Saved report');
        expect(document.querySelector('.analysis-result.editing')?.contains(editor)).toBe(true);
        expect(document.querySelector('.analytics-section .section-header-with-action .save-btn')).toBeTruthy();

        const cancelButton = document.querySelector<HTMLButtonElement>('.analytics-section .section-header-with-action .cancel-btn');
        expect(cancelButton).toBeTruthy();
        fireEvent.click(cancelButton as HTMLButtonElement);

        await waitFor(() => {
            expect(document.querySelector('textarea.analysis-editor-main')).toBeNull();
        });
    });

    it('keeps history report save and cancel actions reachable in edit mode', async () => {
        render(<AnalyticsModule accountId={3} />);

        await screen.findByText(/Saved report/, {}, { timeout: 3000 });

        fireEvent.click(screen.getByText(/历史记录/));
        fireEvent.click(await screen.findByText('2026-06-01 至 2026-06-07'));
        fireEvent.click(screen.getAllByRole('button', { name: /编辑/ }).at(-1) as HTMLButtonElement);

        const editor = document.querySelector<HTMLTextAreaElement>('textarea.analysis-editor-history');
        expect(editor?.value).toContain('历史报告');
        expect(document.querySelector('.analysis-editor-wrapper .save-btn')).toBeTruthy();

        const cancelButton = document.querySelector<HTMLButtonElement>('.analysis-editor-wrapper .cancel-btn');
        expect(cancelButton).toBeTruthy();
        fireEvent.click(cancelButton as HTMLButtonElement);

        await waitFor(() => {
            expect(document.querySelector('textarea.analysis-editor-history')).toBeNull();
        });
    });

    it('defaults generated analysis to Vrace gemini-3.1-pro when available', async () => {
        const fetchMock = vi.mocked(fetch);
        fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            if (url.startsWith('/api/ai/models')) {
                return jsonResponse([
                    { id: 'cliproxy', name: 'CliProxyApi', models: ['gemini-3-pro-high'] },
                    { id: 'vrace-id', name: 'Vrace', models: ['gemini-3.1-pro', 'gemini-3-flash'] },
                ]);
            }
            if (url.startsWith('/api/analytics/generate-analysis')) {
                const body = JSON.parse(String(init?.body || '{}'));
                expect(body.providerId).toBe('vrace-id');
                expect(body.model).toBe('gemini-3.1-pro');
                return jsonResponse({ analysis: '# Generated', aiGenerated: true, model: body.model });
            }
            if (url.startsWith('/api/analytics/default-prompt')) {
                return jsonResponse({ prompt: 'default prompt' });
            }
            if (url.startsWith('/api/analytics/custom-prompt')) {
                return jsonResponse({ isDefault: true, prompt: '' });
            }
            if (url.startsWith('/api/analytics/weekly-report')) {
                return jsonResponse(weeklyReport);
            }
            if (url.startsWith('/api/analytics/reports')) {
                return jsonResponse([historyReport]);
            }
            if (url.startsWith('/api/analytics/saved-report')) {
                return jsonResponse(savedReport);
            }
            return jsonResponse({});
        });

        render(<AnalyticsModule accountId={3} />);

        await screen.findByText(/Saved report/, {}, { timeout: 3000 });
        fireEvent.click(screen.getByRole('button', { name: /重新生成/ }));

        await screen.findByText(/Generated/, {}, { timeout: 3000 });
    });
});
