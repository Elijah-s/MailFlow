// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KnowledgeQaApi, KnowledgeQaEvent, KnowledgeQaMessage } from '../api/knowledgeQa';
import { useKnowledgeQa } from './useKnowledgeQa';

afterEach(cleanup);
const message = (id: number, extra: Partial<KnowledgeQaMessage> = {}): KnowledgeQaMessage => ({ id, mode: 'question', question: `Q${id}`, issues: null, answer: `A${id}`,
    references: [], noMatch: false, status: 'completed', errorMessage: null, userId: 1, createdAt: '2026-01-01', ...extra });
const fakeApi = (overrides: Partial<KnowledgeQaApi> = {}) => ({ messages: vi.fn(async () => [message(1)]), ask: vi.fn(async () => {}), ...overrides }) as unknown as KnowledgeQaApi;

describe('useKnowledgeQa', () => {
    it('loads history for the email and reloads on change', async () => {
        const api = fakeApi({ messages: vi.fn(async (id: number | string) => [message(Number(id))]) as KnowledgeQaApi['messages'] });
        const { result, rerender } = renderHook(({ id }) => useKnowledgeQa({ emailId: id, api }), { initialProps: { id: 1 } });
        await waitFor(() => expect(result.current.exchanges.map(item => item.question)).toEqual(['Q1']));
        rerender({ id: 2 });
        await waitFor(() => expect(result.current.exchanges.map(item => item.question)).toEqual(['Q2']));
    });
    it('streams an analysis into one exchange', async () => {
        const ask = vi.fn(async (_id: number | string, _body: unknown, onEvent: (event: KnowledgeQaEvent) => void) => {
            onEvent({ type: 'status', stage: 'searching' });
            onEvent({ type: 'issues', issues: ['退款'] });
            onEvent({ type: 'references', references: [{ n: 1, id: 'x', title: 'T', excerpt: 'E' }] });
            onEvent({ type: 'delta', text: '先 ' }); onEvent({ type: 'delta', text: '确认[1]' });
            onEvent({ type: 'done', messageId: 9, noMatch: false });
        });
        const api = fakeApi({ messages: vi.fn(async () => []) as KnowledgeQaApi['messages'], ask: ask as unknown as KnowledgeQaApi['ask'] });
        const { result } = renderHook(() => useKnowledgeQa({ emailId: 1, api }));
        await waitFor(() => expect(result.current.loading).toBe(false));
        act(() => result.current.analyze());
        await waitFor(() => expect(result.current.exchanges[0]?.status).toBe('completed'));
        expect(result.current.exchanges[0]).toMatchObject({ question: '邮件分析', issues: ['退款'], answer: '先 确认[1]' });
        expect(result.current.running).toBe(false);
    });
    it('aborts the running request when the email changes', async () => {
        let signal: AbortSignal | undefined;
        const ask = vi.fn((_id: number | string, _body: unknown, _on: unknown, s?: AbortSignal) => { signal = s; return new Promise<void>(() => {}); });
        const api = fakeApi({ messages: vi.fn(async () => []) as KnowledgeQaApi['messages'], ask: ask as unknown as KnowledgeQaApi['ask'] });
        const { result, rerender } = renderHook(({ id }) => useKnowledgeQa({ emailId: id, api }), { initialProps: { id: 1 } });
        await waitFor(() => expect(result.current.loading).toBe(false));
        act(() => result.current.ask('怎么退款'));
        await waitFor(() => expect(result.current.running).toBe(true));
        rerender({ id: 2 });
        expect(signal?.aborted).toBe(true);
        await waitFor(() => expect(result.current.running).toBe(false));
    });
    it('marks a failed run and retries it', async () => {
        let calls = 0;
        const ask = vi.fn(async (_id: number | string, _body: unknown, onEvent: (event: KnowledgeQaEvent) => void) => {
            calls++;
            if (calls === 1) onEvent({ type: 'error', message: '知识库暂时不可用' });
            else { onEvent({ type: 'delta', text: 'ok' }); onEvent({ type: 'done', messageId: 2, noMatch: false }); }
        });
        const api = fakeApi({ messages: vi.fn(async () => []) as KnowledgeQaApi['messages'], ask: ask as unknown as KnowledgeQaApi['ask'] });
        const { result } = renderHook(() => useKnowledgeQa({ emailId: 1, api }));
        await waitFor(() => expect(result.current.loading).toBe(false));
        act(() => result.current.analyze());
        await waitFor(() => expect(result.current.exchanges[0]?.status).toBe('failed'));
        act(() => result.current.retry());
        await waitFor(() => expect(result.current.exchanges[0]?.status).toBe('completed'));
        expect(result.current.exchanges).toHaveLength(1);
        expect(result.current.exchanges[0].answer).toBe('ok');
    });
    it('completes cleanly on analyze pure thanks_only fast-path events', async () => {
        const ask = vi.fn(async (_id: number | string, _body: unknown, onEvent: (event: KnowledgeQaEvent) => void) => {
            onEvent({ type: 'status', stage: 'summarizing' });
            onEvent({ type: 'issues', issues: [] });
            onEvent({ type: 'references', references: [] });
            onEvent({ type: 'done', messageId: 12, noMatch: true, message: '这封邮件主要是致谢或确认，没有需要检索知识库的新问题' });
        });
        const api = fakeApi({ messages: vi.fn(async () => []) as KnowledgeQaApi['messages'], ask: ask as unknown as KnowledgeQaApi['ask'] });
        const { result } = renderHook(() => useKnowledgeQa({ emailId: 1, api }));
        await waitFor(() => expect(result.current.loading).toBe(false));
        act(() => result.current.analyze());
        await waitFor(() => expect(result.current.exchanges[0]?.status).toBe('completed'));
        expect(result.current.exchanges[0]).toMatchObject({
            question: '邮件分析',
            issues: [],
            references: [],
            answer: '',
            noMatch: true,
            status: 'completed',
            messageId: '12',
            stage: null,
        });
        expect(result.current.running).toBe(false);
    });
});
