// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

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
    default: ({ onChange }: { onChange: (start: string, end: string) => void }) => (
        <button onClick={() => onChange('2025-01-01', '2025-01-07')}>切换日期</button>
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

function jsonResponse(body: unknown, status = 200) {
    return {
        ok: status < 400,
        status,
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
    accountLabel: 'Beta',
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
            accountLabel: 'Beta',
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
    overallDedupe: {
        current: { uniqueSenders: 10, repeatSenderCount: 2, extraRepeatEmails: 2 },
        previous: { uniqueSenders: 7, repeatSenderCount: 1, extraRepeatEmails: 1 },
    },
    dailyTrend: [
        { date: '2026-06-08', dateShort: '06.08', count: 2 },
    ],
    generatedAt: '2026-06-16T00:00:00.000Z',
};

const savedReport = {
    found: true,
    id: 11,
    analysis: '# Beta 项目周度用户反馈分析报告\n\n## 1. 数据总览\nSaved report',
    model: 'test-model',
    shareToken: 'share-token',
    updatedAt: '2026-06-16T00:00:00.000Z',
    hasEditedAnalysis: true,
    createdAt: '2026-06-16T00:00:00.000Z',
    snapshotMeta: null,
    staleness: null,
};

const historyReport = {
    id: 12,
    accountLabel: 'Beta',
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
            return jsonResponse({ items: [historyReport], total: 1, hasMore: false });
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

function pendingResponse() {
    let resolve!: (value: Response) => void;
    const promise = new Promise<Response>(done => { resolve = done; });
    return { promise, resolve };
}

function intercept(handler: (url: string, init?: RequestInit) => Response | Promise<Response> | undefined) {
    const mock = vi.mocked(fetch);
    const fallback = mock.getMockImplementation()!;
    mock.mockImplementation(async (input, init) => handler(String(input), init) ?? fallback(input, init));
}

const calls = (path: string) => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).startsWith('/api/analytics/' + path));
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const click = (name: string | RegExp) => fireEvent.click(button(name));
const generated = { analysis: '新草稿', aiGenerated: true, reportSnapshot: { currentTotal: 77, previousTotal: 10, changeRate: '+670%' } };
const savedResult = { id: 11, shareToken: 'share-token', updatedAt: '2026-06-16T06:00:00Z', hasEditedAnalysis: false };

async function regenerate() {
    await screen.findByText(/Saved report/);
    click('重新生成');
    await screen.findByText('新草稿');
}

describe('report request scope and draft consistency', () => {
    it('exports the selected calendar dates unchanged in the file name', async () => {
        const downloads: string[] = [];
        const link = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
            downloads.push(this.download);
        });
        vi.stubGlobal('URL', class extends URL {
            static createObjectURL() { return 'blob:report'; }
            static revokeObjectURL() {}
        });
        try {
            render(<AnalyticsModule accountId={3} />);
            await screen.findByText(/Saved report/);
            click('切换日期');
            await waitFor(() => expect(calls('weekly-report').length).toBe(2));
            await screen.findByText(/Saved report/);
            click('导出 Excel');
            await waitFor(() => expect(downloads).toEqual(['周报_01.01-01.07_Beta.xlsx']));
        } finally {
            link.mockRestore();
        }
    });

    it('invalidates a delayed restore when generating for the same period', async () => {
        const restore = pendingResponse();
        intercept(url => {
            if (url.includes('/saved-report')) return restore.promise;
            if (url.includes('/generate-analysis')) return jsonResponse(generated);
        });
        render(<AnalyticsModule accountId={3} />);
        fireEvent.click(await screen.findByRole('button', { name: '生成分析' }));
        await screen.findByText('新草稿');
        expect(calls('saved-report')[0][1]?.signal?.aborted).toBe(true);
        await act(async () => restore.resolve(jsonResponse(savedReport)));
        expect(screen.queryByText(/Saved report/)).toBeNull();
        expect(button('保存报告')).toBeTruthy();
        expect(screen.getByText('未保存草稿')).toBeTruthy();
    });

    it('ignores old weekly data, saved reports and generation even if fetch ignores abort', async () => {
        const weekly = pendingResponse();
        const restore = pendingResponse();
        const generate = pendingResponse();
        intercept(url => {
            if (url.includes('accountId=3')) {
                if (url.includes('/weekly-report')) return weekly.promise;
                if (url.includes('/saved-report')) return restore.promise;
            }
            if (url.includes('/generate-analysis')) return generate.promise;
            if (url.includes('2025-01-01') && url.includes('/saved-report')) return jsonResponse({ ...savedReport, analysis: '目标周期' });
        });
        const view = render(<AnalyticsModule accountId={3} />);
        view.rerender(<AnalyticsModule accountId={4} />);
        await screen.findByText(/Saved report/);
        click('重新生成');
        click('切换日期');
        await screen.findByText('目标周期');
        for (const path of ['weekly-report', 'saved-report', 'generate-analysis']) {
            expect(calls(path)[0][1]?.signal?.aborted).toBe(true);
        }
        await act(async () => {
            weekly.resolve(jsonResponse({ ...weeklyReport, accountLabel: 'old account' }));
            restore.resolve(jsonResponse(savedReport));
            generate.resolve(jsonResponse(generated));
        });
        expect(screen.getByText('目标周期')).toBeTruthy();
        expect(screen.queryByText(/old account|新草稿|Saved report/)).toBeNull();
        expect(within(screen.getByText('合计').closest('tr')!).getByText('12')).toBeTruthy();
    });

    it.each([
        ['HTTP 500', { error: '生成失败' }, 500],
        ['provider error', { aiGenerated: false, error: '服务不可用', analysis: '不应显示的统计' }, 200],
        ['blank body', { aiGenerated: true, analysis: '  ' }, 200],
        ['failure placeholder', { aiGenerated: true, analysis: '生成分析失败，请重试。' }, 200],
    ] as const)('preserves the saved version on %s without creating a shareable draft', async (_, body, status) => {
        intercept(url => url.includes('/generate-analysis') ? jsonResponse(body, status) : undefined);
        render(<AnalyticsModule accountId={3} />);
        await screen.findByText(/Saved report/);
        click('重新生成');
        await screen.findByRole('alert');
        expect(screen.getByText(/Saved report/)).toBeTruthy();
        expect(screen.queryByText(/未保存草稿|不应显示的统计|更新已保存报告|保存报告/)).toBeNull();
        click('编辑');
        expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toEqual(savedReport.analysis);
        expect(calls('save-report')).toHaveLength(0);
    });

    it('allows a basic report, keeps it on timeout, and can discard it', async () => {
        let attempts = 0;
        intercept(url => {
            if (url.includes('/generate-analysis')) return attempts++ ? Promise.reject(new DOMException('timeout', 'TimeoutError'))
                : jsonResponse({ ...generated, aiGenerated: false });
        });
        render(<AnalyticsModule accountId={3} />);
        await regenerate();
        expect(screen.getByText('基础统计版本')).toBeTruthy();
        click('重新生成');
        await screen.findByRole('alert');
        expect(screen.getByText('新草稿')).toBeTruthy();
        click(/放弃草稿/);
        expect(screen.getByText(/Saved report/)).toBeTruthy();
        expect(button('复制分享链接')).toBeTruthy();
        expect(within(screen.getByText('合计').closest('tr')!).getByText('12')).toBeTruthy();
    });

    it('offers no save or copy action for a failed first generation', async () => {
        intercept(url => {
            if (url.includes('/saved-report')) return jsonResponse({ found: false });
            if (url.includes('/generate-analysis')) return jsonResponse({ aiGenerated: false, error: '出错', analysis: '占位' });
        });
        render(<AnalyticsModule accountId={3} />);
        fireEvent.click(await screen.findByRole('button', { name: '生成分析' }));
        await screen.findByRole('alert');
        expect(screen.queryByRole('button', { name: /保存|分享|编辑/ })).toBeNull();
        expect(screen.queryByText('占位')).toBeNull();
    });

    it('requires explicit replacement and posts edited draft and snapshot atomically before showing copy', async () => {
        const save = pendingResponse();
        intercept(url => {
            if (url.includes('/generate-analysis')) return jsonResponse(generated);
            if (url.includes('/save-report')) return save.promise;
        });
        render(<AnalyticsModule accountId={3} />);
        await regenerate();
        expect(screen.queryByText('复制分享链接')).toBeNull();
        click('更新已保存报告');
        expect(screen.getByRole('dialog').textContent).toMatch(/分享链接.*人工编辑/);
        click('取消');
        expect(calls('save-report')).toHaveLength(0);
        click('编辑');
        fireEvent.change(screen.getByRole('textbox'), { target: { value: '改过的草稿' } });
        click('保存');
        click('确认更新');
        expect(calls('save-report')).toHaveLength(1);
        expect(JSON.parse(String(calls('save-report')[0][1]?.body))).toMatchObject({
            expectedReportId: 11, expectedUpdatedAt: savedReport.updatedAt, replaceEditedAnalysis: true,
            analysis: generated.analysis, editedAnalysis: '改过的草稿', reportData: generated.reportSnapshot,
        });
        expect(screen.queryByText('复制分享链接')).toBeNull();
        await act(async () => save.resolve(jsonResponse({ ...savedResult, hasEditedAnalysis: true })));
        expect(screen.getByText('改过的草稿')).toBeTruthy();
        expect(button('复制分享链接')).toBeTruthy();
        expect(calls('report/')).toHaveLength(0);
    });

    it('requires a second confirmation for server-reported edits and preserves the editor on conflict', async () => {
        intercept(url => {
            if (url.includes('/saved-report')) return jsonResponse({ ...savedReport, hasEditedAnalysis: false });
            if (url.includes('/generate-analysis')) return jsonResponse(generated);
            if (url.includes('/save-report')) return jsonResponse({ code: calls('save-report').length === 1
                ? 'EDITED_ANALYSIS_CONFIRM_REQUIRED' : 'REPORT_CONFLICT' }, 409);
        });
        render(<AnalyticsModule accountId={3} />);
        await regenerate();
        click('编辑');
        fireEvent.change(screen.getByRole('textbox'), { target: { value: '保留这段手写内容' } });
        click('保存');
        expect(screen.queryByText(/人工编辑/)).toBeNull();
        click('确认更新');
        await screen.findByText(/人工编辑/);
        click('确认更新');
        expect((await screen.findByRole('alert')).textContent).toContain('已保留');
        expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('保留这段手写内容');
        expect(calls('save-report').map(([, init]) => JSON.parse(String(init?.body)).replaceEditedAnalysis)).toEqual([false, true]);
        expect(screen.queryByText('复制分享链接')).toBeNull();
    });

    it('can replace an old failure placeholder without exposing its link or discarding its version', async () => {
        intercept(url => {
            if (url.includes('/saved-report')) return jsonResponse({ ...savedReport, analysis: '生成分析失败，请重试。' });
            if (url.includes('/generate-analysis')) return jsonResponse(generated);
            if (url.includes('/save-report')) return jsonResponse(savedResult);
        });
        render(<AnalyticsModule accountId={3} />);
        await screen.findByRole('alert');
        expect(screen.queryByText('复制分享链接')).toBeNull();
        click('生成分析');
        await screen.findByText('新草稿');
        click('更新已保存报告');
        click('确认更新');
        await screen.findByText('复制分享链接');
        expect(JSON.parse(String(calls('save-report')[0][1]?.body))).toMatchObject({
            expectedReportId: 11, expectedUpdatedAt: savedReport.updatedAt, analysis: generated.analysis,
        });
    });

    it('ignores an edited saved report response after changing accounts', async () => {
        const save = pendingResponse();
        intercept(url => url.includes('/report/11') ? save.promise : undefined);
        const view = render(<AnalyticsModule accountId={3} />);
        await screen.findByText(/Saved report/);
        click('编辑');
        fireEvent.change(screen.getByRole('textbox'), { target: { value: '旧邮箱' } });
        click('保存');
        click('确认更新');
        const init = calls('report/11')[0][1];
        expect(init?.method).toBe('PUT');
        expect(JSON.parse(String(init?.body)).expectedUpdatedAt).toBe(savedReport.updatedAt);
        view.rerender(<AnalyticsModule accountId={4} />);
        expect(init?.signal?.aborted).toBe(true);
        await screen.findByText(/Saved report/);
        await act(async () => save.resolve(jsonResponse({ ...savedResult, editedAnalysis: '旧邮箱' })));
        expect(screen.queryByText('旧邮箱')).toBeNull();
        expect(screen.queryByRole('textbox')).toBeNull();
    });
});

describe('independent account history', () => {
    it('loads only on expand, survives date changes, retries, pages and fetches exact detail', async () => {
        const pending = pendingResponse();
        intercept(url => {
            if (url.includes('/reports?')) {
                if (calls('reports?').length === 1) return pending.promise;
                const next = url.includes('offset=1');
                return jsonResponse({ total: 2, hasMore: !next, items: [{ ...historyReport, analysis: undefined,
                    id: next ? 15 : 12, dateRangeStart: next ? '2026-05-31' : historyReport.dateRangeStart }] });
            }
            if (url.includes('/report/15')) return jsonResponse({ id: 15, analysis: '精确正文' });
        });
        render(<AnalyticsModule accountId={3} />);
        await screen.findByText(/Saved report/);
        expect(calls('reports?')).toHaveLength(0);
        click(/历史报告/);
        expect(String(calls('reports?')[0][0])).toContain('summaryOnly=1');
        click('切换日期');
        await screen.findByText(/Saved report/);
        expect(calls('reports?')).toHaveLength(1);
        expect(screen.getByText(/正在加载历史报告/)).toBeTruthy();
        await act(async () => pending.resolve(jsonResponse({}, 500)));
        expect(screen.getByRole('alert').textContent).toContain('加载历史报告失败');
        click('重试');
        await screen.findByText('2026-06-01 至 2026-06-07');
        click('加载更多历史报告');
        expect(calls('report/')).toHaveLength(0);
        fireEvent.click(await screen.findByText('2026-05-31 至 2026-06-07'));
        await screen.findByText('精确正文');
        expect(calls('report/15')).toHaveLength(1);
        expect(screen.queryByText('加载更多历史报告')).toBeNull();
        expect(screen.getByText('2026-06-01 至 2026-06-07')).toBeTruthy();
    });

    it('deletes only the displayed version and keeps history and the draft on conflict', async () => {
        intercept(url => {
            if (url.includes('/generate-analysis')) return jsonResponse(generated);
            if (url.includes('/report/12')) return jsonResponse({ code: 'REPORT_CONFLICT' }, 409);
        });
        render(<AnalyticsModule accountId={3} />);
        await regenerate();
        click(/历史报告/);
        fireEvent.click(await screen.findByText('2026-06-01 至 2026-06-07'));
        click('删除');
        click('确认删除');
        expect((await screen.findByRole('alert')).textContent).toContain('报告已被更新或删除');
        const [, options] = calls('report/12')[0];
        expect(options?.method).toBe('DELETE');
        expect(JSON.parse(String(options?.body))).toEqual({ expectedUpdatedAt: historyReport.updatedAt });
        expect(screen.getByText('新草稿')).toBeTruthy();
        expect(screen.getByText('2026-06-01 至 2026-06-07')).toBeTruthy();
        expect(button('删除')).toBeTruthy();
    });

    it('clears the current saved reference on deletion without losing a regenerated draft', async () => {
        intercept(url => {
            if (url.includes('/generate-analysis')) return jsonResponse(generated);
            if (url.includes('/reports?')) return jsonResponse({ items: [{ ...historyReport, id: savedReport.id }], total: 1 });
            if (url.includes('/report/11')) return jsonResponse({ success: true });
        });
        render(<AnalyticsModule accountId={3} />);
        await regenerate();
        click(/历史报告/);
        fireEvent.click(await screen.findByText('2026-06-01 至 2026-06-07'));
        click('删除');
        click('确认删除');
        await screen.findByText('保存报告');
        expect(screen.getByText('新草稿')).toBeTruthy();
        click('放弃草稿');
        expect(screen.queryByText(/Saved report|已加载|复制分享链接/)).toBeNull();
    });

    it('clears a restore that finishes while deletion is pending', async () => {
        const restore = pendingResponse();
        const deletion = pendingResponse();
        intercept(url => {
            if (url.includes('/saved-report')) return restore.promise;
            if (url.includes('/reports?')) return jsonResponse({ items: [{ ...historyReport, id: savedReport.id }], total: 1 });
            if (url.includes('/report/11')) return deletion.promise;
        });
        render(<AnalyticsModule accountId={3} />);
        fireEvent.click(await screen.findByRole('button', { name: /历史报告/ }));
        fireEvent.click(await screen.findByText('2026-06-01 至 2026-06-07'));
        click('删除');
        click('确认删除');
        await act(async () => restore.resolve(jsonResponse(savedReport)));
        await screen.findByText(/Saved report/);
        await act(async () => deletion.resolve(jsonResponse({ success: true })));
        expect(screen.queryByText(/Saved report|已加载|复制分享链接/)).toBeNull();
    });

    it('cancels an in-flight history edit on date change and retains account summaries', async () => {
        const pending = pendingResponse();
        intercept(url => url.includes('/report/12') ? pending.promise : undefined);
        render(<AnalyticsModule accountId={3} />);
        await screen.findByText(/Saved report/);
        click(/历史报告/);
        fireEvent.click(await screen.findByText('2026-06-01 至 2026-06-07'));
        fireEvent.click(screen.getAllByRole('button', { name: '编辑' })[1]);
        fireEvent.change(screen.getByRole('textbox'), { target: { value: '过期的修改' } });
        click('保存');
        click('确认更新');
        const init = calls('report/12')[0][1];
        expect(JSON.parse(String(init?.body)).expectedUpdatedAt).toBe(historyReport.updatedAt);
        click('切换日期');
        expect(init?.signal?.aborted).toBe(true);
        await act(async () => pending.resolve(jsonResponse({ editedAnalysis: '过期的修改' })));
        fireEvent.click(await screen.findByText('2026-06-01 至 2026-06-07'));
        expect(screen.queryByText('过期的修改')).toBeNull();
        expect(screen.queryByRole('textbox')).toBeNull();
        expect(calls('reports?')).toHaveLength(1);
    });
});

describe('AnalyticsModule editor smoke regression', () => {
    it('keeps main analysis save and cancel actions reachable in edit mode', async () => {
        render(<AnalyticsModule accountId={3} />);

        await screen.findByText(/Saved report/, {}, { timeout: 3000 });

        fireEvent.click(screen.getByRole('button', { name: /^编辑$/ }));

        const editor = screen.getByPlaceholderText('Markdown 格式的分析内容') as HTMLTextAreaElement;
        expect(editor.value).toContain('Saved report');
        expect(screen.getByRole('button', { name: /^保存$/ })).toBeTruthy();

        fireEvent.click(screen.getByRole('button', { name: /^取消$/ }));

        await waitFor(() => {
            expect(screen.queryByPlaceholderText('Markdown 格式的分析内容')).toBeNull();
        });
    });

    it('keeps history report save and cancel actions reachable in edit mode', async () => {
        render(<AnalyticsModule accountId={3} />);

        await screen.findByText(/Saved report/, {}, { timeout: 3000 });

        fireEvent.click(screen.getByRole('button', { name: /历史报告/ }));
        fireEvent.click(await screen.findByText('2026-06-01 至 2026-06-07'));
        fireEvent.click(screen.getAllByRole('button', { name: /编辑/ }).at(-1) as HTMLButtonElement);

        const editor = await waitFor(() => {
            const found = Array.from(document.querySelectorAll<HTMLTextAreaElement>('textarea')).find(item => item.value.includes('历史报告'));
            expect(found).toBeTruthy();
            return found as HTMLTextAreaElement;
        });
        expect(editor.value).toContain('历史报告');
        expect(screen.getByRole('button', { name: /^保存$/ })).toBeTruthy();

        fireEvent.click(screen.getByRole('button', { name: /^取消$/ }));

        await waitFor(() => {
            expect(Array.from(document.querySelectorAll('textarea')).some(item => (item as HTMLTextAreaElement).value.includes('历史报告'))).toBe(false);
        });
    });

    it('renders overall dedupe totals from the weekly report', async () => {
        render(<AnalyticsModule accountId={3} />);

        await screen.findByText(/Saved report/, {}, { timeout: 3000 });

        const totalRow = screen.getByText('合计').closest('tr') as HTMLElement;
        expect(within(totalRow).getByText('12')).toBeTruthy();
        expect(within(totalRow).getByText('10')).toBeTruthy();
        expect(within(totalRow).getByText('7')).toBeTruthy();
        expect(within(totalRow).getByText('2 人，多出 2 封')).toBeTruthy();
    });

    it('leaves automatic analysis selection to the server so fallback remains available', async () => {
        const fetchMock = vi.mocked(fetch);
        fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            if (url.startsWith('/api/ai/models')) {
                return jsonResponse([
                    { id: 'cliproxy', name: 'CliProxyApi', models: ['gemini-3-pro-high'] },
                    { id: 'second', name: 'Second', models: ['small', 'gamma-profile'], analysisDefault: 'gamma-profile' },
                ]);
            }
            if (url.startsWith('/api/analytics/generate-analysis')) {
                const body = JSON.parse(String(init?.body || '{}'));
                expect(body.providerId).toBeUndefined();
                expect(body.model).toBeUndefined();
                return jsonResponse({
                    analysis: '# Generated',
                    aiGenerated: true,
                    model: body.model,
                    reportSnapshot: {
                        currentTotal: 12,
                        previousTotal: 8,
                        changeRate: '+50.00%',
                        overallDedupe: {
                            current: { uniqueSenders: 99, repeatSenderCount: 4, extraRepeatEmails: 6 },
                            previous: { uniqueSenders: 88, repeatSenderCount: 2, extraRepeatEmails: 2 },
                        },
                    },
                });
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
                return jsonResponse({ items: [historyReport], total: 1, hasMore: false });
            }
            if (url.startsWith('/api/analytics/saved-report')) {
                return jsonResponse(savedReport);
            }
            return jsonResponse({});
        });

        render(<AnalyticsModule accountId={3} />);

        await screen.findByText(/Saved report/, {}, { timeout: 3000 });
        expect(await screen.findByRole('button',{name:'gamma-profile'})).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: /重新生成/ }));

        await screen.findByText(/Generated/, {}, { timeout: 3000 });

        const totalRow = screen.getByText('合计').closest('tr') as HTMLElement;
        expect(within(totalRow).getByText('99')).toBeTruthy();
        expect(within(totalRow).getByText('88')).toBeTruthy();
        expect(within(totalRow).getByText('4 人，多出 6 封')).toBeTruthy();
    });

    it('supports explicit opt-in share issuance (1/7/30d) and revocation on saved reports', async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.assign(navigator, { clipboard: { writeText } });
        const savedUnshared = {
            ...savedReport,
            shareToken: null,
            shareState: { active: false, expired: false, expiresAt: null, revokedAt: null, shareToken: null, shareUrl: null },
        };
        const issuedState = {
            active: true,
            expired: false,
            expiresAt: '2026-12-23T08:00:00.000Z',
            revokedAt: null,
            shareToken: 'AbCdEf1234567890GhIjKlMn',
            shareUrl: '/share/AbCdEf1234567890GhIjKlMn',
        };
        const revokedState = {
            active: false,
            expired: false,
            expiresAt: null,
            revokedAt: '2026-12-16T08:10:00.000Z',
            shareToken: null,
            shareUrl: null,
        };

        const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
        vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
            const url = String(input);
            calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
            if (url.startsWith('/api/ai/models')) return jsonResponse([]);
            if (url.startsWith('/api/analytics/default-prompt')) return jsonResponse({ prompt: 'default' });
            if (url.startsWith('/api/analytics/custom-prompt')) return jsonResponse({ prompt: '', isDefault: true });
            if (url.startsWith('/api/analytics/weekly-report')) return jsonResponse(weeklyReport);
            if (url.startsWith('/api/analytics/saved-report')) return jsonResponse(savedUnshared);
            if (url === '/api/analytics/report/11/share' && init?.method === 'POST') {
                return jsonResponse({ id: 11, updatedAt: '2026-12-16T08:00:00.000Z', shareState: issuedState, shareToken: issuedState.shareToken });
            }
            if (url === '/api/analytics/report/11/share' && init?.method === 'DELETE') {
                return jsonResponse({ id: 11, updatedAt: '2026-12-16T08:10:00.000Z', shareState: revokedState, shareToken: null });
            }
            return jsonResponse({});
        });

        render(<AnalyticsModule accountId={3} />);
        await screen.findByText(/Saved report/, {}, { timeout: 3000 });

        const expirySelect = screen.getByLabelText('分享有效期') as HTMLSelectElement;
        expect(expirySelect.value).toBe('7');
        fireEvent.change(expirySelect, { target: { value: '30' } });
        fireEvent.click(screen.getByRole('button', { name: /开启分享/ }));

        await screen.findByRole('button', { name: /复制分享链接|已复制/ });
        expect(calls.some(c => c.url === '/api/analytics/report/11/share' && c.method === 'POST' && (c.body as { expiresInDays?: number })?.expiresInDays === 30)).toBe(true);

        fireEvent.click(screen.getByRole('button', { name: /撤销分享/ }));
        await screen.findByRole('button', { name: /开启分享/ });
        expect(calls.some(c => c.url === '/api/analytics/report/11/share' && c.method === 'DELETE')).toBe(true);
    });
});
