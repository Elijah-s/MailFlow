// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { knowledgeAdminApi } from './knowledgeAdmin';
afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });
describe('knowledgeAdminApi', () => {
    it('reads wrapped document lists with encoded topic parameters and bearer auth', async () => {
        localStorage.setItem('token', 'synthetic-token');
        const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ documents: [] })));
        vi.stubGlobal('fetch', fetchMock);
        expect(await knowledgeAdminApi.documents('业务/一')).toEqual([]);
        const [url, options] = fetchMock.mock.calls[0];
        expect(new URL(String(url), 'https://example.invalid').searchParams.get('knowledgeBaseId')).toBe('业务/一');
        expect(options?.headers).toEqual({ Authorization: 'Bearer synthetic-token' });
    });
    it('sends multipart fields without setting a boundary itself', async () => {
        const fetchMock = vi.fn<typeof fetch>(async () => new Response('{"id":"9007199254740993"}'));
        vi.stubGlobal('fetch', fetchMock);
        const file = new File(['# 规则'], 'rules.md');
        expect(await knowledgeAdminApi.createFileDraft({ knowledgeBaseId: 'kb', file, newFileName: '新主题.md' })).toEqual({ id: '9007199254740993' });
        const options = fetchMock.mock.calls[0][1];
        const body = options?.body as FormData;
        expect(body.get('knowledgeBaseId')).toBe('kb'); expect(body.get('newFileName')).toBe('新主题.md'); expect(body.get('file')).toBe(file);
        expect(options?.headers).not.toHaveProperty('Content-Type');
    });
    it('preserves large revision identifiers and shows backend failures', async () => {
        const fetchMock = vi.fn<typeof fetch>(async () => new Response('{"error":"文档在生成草稿后被修改过，请重新生成"}', { status: 409 }));
        vi.stubGlobal('fetch', fetchMock);
        await expect(knowledgeAdminApi.publish('9007199254740993')).rejects.toMatchObject({ status: 409, message: '文档在生成草稿后被修改过，请重新生成' });
        expect(fetchMock.mock.calls[0][0]).toBe('/api/knowledge-admin/drafts/9007199254740993/publish');
    });
});
