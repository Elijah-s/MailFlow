// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { knowledgeAdminApi, type KnowledgeAdminApi, type KnowledgeAdminDocument, type KnowledgeAdminDraft } from '../api/knowledgeAdmin';
import { useKnowledgeAdmin } from './useKnowledgeAdmin';

function makeApi(): KnowledgeAdminApi {
    return { ...knowledgeAdminApi, knowledgeBases: vi.fn(async () => [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }]), documents: vi.fn(async () => []) };
}
function deferred<T>() {
    let resolve: (value: T) => void = () => { throw new Error('Deferred request was not initialized'); };
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
}
afterEach(cleanup);
describe('useKnowledgeAdmin request lifecycle', () => {
    it('does not replace another business line with a late document response', async () => {
        const api = makeApi();
        const first = deferred<KnowledgeAdminDocument[]>();
        vi.mocked(api.documents).mockImplementation((id: string) => id === 'a' ? first.promise : Promise.resolve([
            { fileName: 'B.md', knowledgeId: 'b-doc', status: 'ready', updatedAt: '2026-10-13T00:00:00Z', readOnly: false },
        ]));
        const { result } = renderHook(() => useKnowledgeAdmin({ api, enabled: true }));
        await waitFor(() => expect(result.current.knowledgeBases.length).toBe(2));
        act(() => result.current.selectKnowledgeBase('a'));
        await waitFor(() => expect(api.documents).toHaveBeenCalledWith('a', expect.any(AbortSignal)));
        const firstSignal = vi.mocked(api.documents).mock.calls[0][1];
        act(() => result.current.selectKnowledgeBase('b'));
        await waitFor(() => expect(result.current.documents[0]?.fileName).toBe('B.md'));
        expect(firstSignal?.aborted).toBe(true);
        await act(async () => { first.resolve([{ fileName: 'A.md', knowledgeId: 'a-doc', status: 'ready', updatedAt: '2026-10-13T00:00:00Z', readOnly: false }]); });
        expect(result.current.documents[0].fileName).toBe('B.md');
    });
    it('aborts an in-flight draft when the page unmounts', async () => {
        const api = makeApi(); const pending = deferred<KnowledgeAdminDraft>();
        api.createDraft = vi.fn(() => pending.promise);
        const { result, unmount } = renderHook(() => useKnowledgeAdmin({ api, enabled: true }));
        await waitFor(() => expect(result.current.knowledgeBases.length).toBe(2));
        act(() => result.current.selectKnowledgeBase('a'));
        act(() => result.current.create({ knowledgeBaseId: 'a', instruction: '调整规则' }));
        expect(result.current.busy).toBe(true);
        const signal = vi.mocked(api.createDraft).mock.calls[0][1];
        unmount(); expect(signal?.aborted).toBe(true);
    });
    it('does not load data while access is disabled', () => {
        const api = makeApi(); renderHook(() => useKnowledgeAdmin({ api, enabled: false }));
        expect(api.knowledgeBases).not.toHaveBeenCalled(); expect(api.documents).not.toHaveBeenCalled();
    });
});
