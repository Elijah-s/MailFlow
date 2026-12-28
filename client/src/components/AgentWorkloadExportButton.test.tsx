// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '../api/client';
import { getNaturalDayCount } from '../utils/agentWorkloadExport';
import AgentWorkloadExportButton from './AgentWorkloadExportButton';

vi.mock('../api/client', () => ({
    api: {
        exportAgentWorkload: vi.fn(),
    },
}));

const mockApi = vi.mocked(api);

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

beforeEach(() => {
    Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        value: vi.fn(() => 'blob:agent-workload'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        value: vi.fn(),
    });
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.clearAllMocks();
});

describe('AgentWorkloadExportButton', () => {
    it('counts calendar days without local timezone drift', () => {
        expect(getNaturalDayCount('2026-07-01', '2026-07-31')).toBe(31);
        expect(getNaturalDayCount('2026-07-01', '2026-08-01')).toBe(32);
        expect(getNaturalDayCount('2026-02-30', '2026-03-01')).toBeNull();
        expect(getNaturalDayCount('2026-07-02', '2026-07-01')).toBeNull();
    });

    it('is hidden unless the caller grants both export permissions', () => {
        render(
            <AgentWorkloadExportButton
                accountId={3}
                startDate=""
                endDate=""
                canExport={false}
            />
        );

        expect(screen.queryByRole('button', { name: '导出客服组工作量Excel' })).toBeNull();
    });

    it('blocks ranges over 31 natural days before making a request', async () => {
        render(
            <AgentWorkloadExportButton
                accountId={3}
                startDate="2026-07-01"
                endDate="2026-08-01"
                canExport
            />
        );

        fireEvent.click(screen.getByRole('button', { name: '导出客服组工作量Excel' }));

        expect((await screen.findByRole('alert')).textContent).toContain('单次最多导出 31 个自然日');
        expect(mockApi.exportAgentWorkload).not.toHaveBeenCalled();
    });

    it('downloads the selected range once and uses the server filename', async () => {
        const pending = deferred<{ blob: Blob; filename: string }>();
        mockApi.exportAgentWorkload.mockReturnValueOnce(pending.promise);
        let clickedFilename = '';
        vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
            clickedFilename = this.download;
        });
        render(
            <AgentWorkloadExportButton
                accountId={3}
                startDate="2026-07-01"
                endDate="2026-07-31"
                canExport
            />
        );

        const button = screen.getByRole('button', { name: '导出客服组工作量Excel' });
        fireEvent.click(button);
        fireEvent.click(button);

        expect(mockApi.exportAgentWorkload).toHaveBeenCalledTimes(1);
        expect(mockApi.exportAgentWorkload).toHaveBeenCalledWith({
            accountId: 3,
            startDate: '2026-07-01',
            endDate: '2026-07-31',
        });
        expect(screen.getByText('导出中')).toBeTruthy();

        await act(async () => {
            pending.resolve({
                blob: new Blob(['xlsx']),
                filename: '客服工作量_ALPHA_2026-07.xlsx',
            });
            await pending.promise;
        });

        await waitFor(() => expect(screen.getByText('导出客服组工作量')).toBeTruthy());
        expect(clickedFilename).toBe('客服工作量_ALPHA_2026-07.xlsx');
        expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
        expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:agent-workload');
    });

    it('uses the default 30-day period and shows request failures inline', async () => {
        mockApi.exportAgentWorkload.mockRejectedValueOnce(new Error('没有质检查看权限'));
        render(
            <AgentWorkloadExportButton
                accountId={3}
                startDate=""
                endDate=""
                canExport
            />
        );

        fireEvent.click(screen.getByRole('button', { name: '导出客服组工作量Excel' }));

        expect((await screen.findByRole('alert')).textContent).toContain('没有质检查看权限');
        expect(mockApi.exportAgentWorkload).toHaveBeenCalledWith({ accountId: 3, period: '30d' });
    });
});
