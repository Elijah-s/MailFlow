// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import ShareReportPage from './ShareReportPage';

vi.mock('marked', () => ({
    marked: {
        parse: (markdown: string) => `<p>${markdown}</p>`,
    },
}));

vi.mock('../utils/sanitizeHtml', () => ({
    sanitizeAnalysisMarkdownHtml: (html: string) => html,
}));

function mockResponse(body: unknown, status = 200): Response {
    return {
        ok: status < 400,
        status,
        json: async () => body,
    } as Response;
}

describe('ShareReportPage error contract & expiry display', () => {
    beforeEach(() => {
        window.history.replaceState({}, '', '/share/AbCdEf1234567890GhIjKlMn');
        localStorage.setItem('token', 'fake-jwt');
    });

    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
        localStorage.clear();
    });

    it('shows distinct 403 message for ANALYTICS_ACCOUNT_SCOPE_DENIED without echoing token', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockResponse({
            code: 'ANALYTICS_ACCOUNT_SCOPE_DENIED',
            error: '您没有该业务线邮箱的报表查看权限，请联系管理员授权',
        }, 403));

        render(<ShareReportPage />);
        expect(await screen.findByText(/您没有该业务线邮箱的报表查看权限/)).toBeTruthy();
        expect(screen.queryByText(/AbCdEf1234567890GhIjKlMn/)).toBeNull();
    });

    it('shows permission guidance for generic 403 error', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockResponse({
            code: 'FORBIDDEN',
            error: '无权查看',
        }, 403));

        render(<ShareReportPage />);
        expect(await screen.findByText(/您没有查看此报告的权限/)).toBeTruthy();
    });

    it('shows unified 404 guidance for unavailable or out-of-scope links without echoing token', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockResponse({
            code: 'SHARE_LINK_UNAVAILABLE',
            error: '该分享链接不存在、已过期、已被撤销，或您无权查看该业务线报表',
        }, 404));

        render(<ShareReportPage />);
        expect(await screen.findByText(/已过期、已被撤销，或您无权查看该业务线报表.*历史报告/)).toBeTruthy();
        expect(screen.queryByText(/AbCdEf1234567890GhIjKlMn/)).toBeNull();
    });

    it('renders report and share expiry timestamp on 200', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockResponse({
            id: 10,
            accountLabel: 'Support',
            dateRangeStart: '2026-12-07',
            dateRangeEnd: '2026-12-13',
            reportData: { currentTotal: 25, previousTotal: 20, changeRate: '+25.0%', categoryStats: [] },
            analysis: '## 概览\n正常内容',
            model: 'gemini',
            shareExpiresAt: '2026-12-23T08:00:00.000Z',
            createdAt: '2026-12-16T08:00:00.000Z',
            updatedAt: '2026-12-16T08:00:00.000Z',
        }, 200));

        render(<ShareReportPage />);
        expect(await screen.findByText(/Support 周度问题分析报告/)).toBeTruthy();
        expect(screen.getByText(/分享有效期至/)).toBeTruthy();
    });
});
