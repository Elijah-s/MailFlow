// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReplySuggestionsApi } from '../api/replySuggestions';
import AiReplyConsole from './AiReplyConsole';

afterEach(cleanup);
function makeApi() {
    return {
        settings: vi.fn(async () => ({ enabled: true, mailboxes: [{ accountId: 1, name: 'contact@alpha.example.com', suggestionsEnabled: false, dailyCap: 200 }] })),
        updateSettings: vi.fn(async (body: { accountId: number; suggestionsEnabled: boolean; dailyCap: number }) => body),
        overview: vi.fn(async () => ({ days: 7, since: '', groups: [{ accountId: 1, category: 'copyright_commercial', suggestions: 10,
            coverage: { full: 8, partial: 1, none: 1 }, outcomes: { unchanged: 6, edited: 2, rewritten: 1, used: 0, not_used: 1, rejected: 0 },
            agreement: { judged: 10, sameHandlingYes: 7, sameHandlingYesPartial: 8, usable: 6, invented: 1 },
            adoptionEligible: 10, categoryCompared: 10, categoryMatched: 9, totalTokens: 12000 }] })),
    } as unknown as ReplySuggestionsApi;
}
const categories = async () => [{ name: 'copyright_commercial', displayName: '（版权）商业授权' }];

describe('AiReplyConsole', () => {
    it('shows adoption and per-category shadow agreement', async () => {
        render(<AiReplyConsole api={makeApi()} loadCategories={categories} />);
        expect(await screen.findByText('（版权）商业授权')).toBeTruthy();
        expect(screen.getAllByText('60%').length).toBeGreaterThan(0);
        expect(screen.getAllByText('90%').length).toBeGreaterThan(0);
        expect(screen.getAllByText('70%').length).toBeGreaterThan(0);
        expect(screen.getAllByText('80%').length).toBeGreaterThan(0);
        expect(screen.getAllByText('10%').length).toBeGreaterThan(0);
        expect(screen.getByText('已评估')).toBeTruthy();
    });
    it('switches a mailbox on from settings', async () => {
        const api = makeApi();
        render(<AiReplyConsole api={api} loadCategories={categories} />);
        fireEvent.click(await screen.findByRole('tab', { name: '设置' }));
        fireEvent.click(await screen.findByRole('switch', { name: 'contact@alpha.example.com 建议回复' }));
        await waitFor(() => expect(api.updateSettings).toHaveBeenCalledWith({ accountId: 1, suggestionsEnabled: true, dailyCap: 200 }));
        await waitFor(() => expect(screen.getByRole('switch', { name: 'contact@alpha.example.com 建议回复' }).getAttribute('aria-checked')).toBe('true'));
    });
});

describe('AiReplyConsole model hint', () => {
    it('warns when no AI 建议回复 model is configured', async () => {
        const api = makeApi();
        vi.mocked(api.settings).mockResolvedValue({ enabled: true, modelConfigured: false, mailboxes: [] });
        render(<AiReplyConsole api={api} loadCategories={categories} />);
        fireEvent.click(await screen.findByRole('tab', { name: '设置' }));
        expect(await screen.findByText(/还没有为 AI 建议回复选择模型/)).toBeTruthy();
    });
});

describe('AiReplyConsole default category loader', () => {
    it('loads settings once instead of looping on every render', async () => {
        const client = await import('../api/client');
        const getCategories = vi.spyOn(client.api, 'getCategories').mockResolvedValue([{ name: 'copyright_commercial', displayName: '（版权）商业授权' }] as never);
        const api = makeApi();
        render(<AiReplyConsole api={api} />);
        expect(await screen.findByText('（版权）商业授权')).toBeTruthy();
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(api.settings).toHaveBeenCalledTimes(1);
        expect(getCategories).toHaveBeenCalledTimes(1);
        getCategories.mockRestore();
    });
});
