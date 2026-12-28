// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { knowledgeQaApi, parseKnowledgeQaBlock } from './knowledgeQa';
import type { KnowledgeQaEvent } from './knowledgeQa';

const sse = (chunks: string[], status = 200) => {
    const encoder = new TextEncoder();
    return new Response(new ReadableStream({ start(controller) { chunks.forEach(chunk => controller.enqueue(encoder.encode(chunk))); controller.close(); } }), { status });
};
afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

describe('parseKnowledgeQaBlock', () => {
    it('parses named events', () => {
        expect(parseKnowledgeQaBlock('event: status\ndata: {"stage":"searching"}')).toEqual({ type: 'status', stage: 'searching' });
        expect(parseKnowledgeQaBlock('event: delta\ndata: {"text":"你好"}')).toEqual({ type: 'delta', text: '你好' });
        expect(parseKnowledgeQaBlock('event: reset\ndata: {}')).toEqual({ type: 'reset' });
        expect(parseKnowledgeQaBlock('event: references\ndata: [{"n":1,"id":"a","title":"T","excerpt":"E"}]'))
            .toEqual({ type: 'references', references: [{ n: 1, id: 'a', title: 'T', excerpt: 'E' }] });
        expect(parseKnowledgeQaBlock('event: done\ndata: {"messageId":5,"noMatch":true}')).toMatchObject({ type: 'done', messageId: 5, noMatch: true });
    });
    it('ignores malformed or unknown blocks', () => {
        expect(parseKnowledgeQaBlock('event: delta\ndata: {bad')).toBeNull();
        expect(parseKnowledgeQaBlock(': keepalive')).toBeNull();
        expect(parseKnowledgeQaBlock('event: other\ndata: {}')).toBeNull();
    });
});

describe('knowledgeQaApi.ask', () => {
    it('streams events split across chunks with auth header and body', async () => {
        localStorage.setItem('token', 'tok');
        const fetchMock = vi.fn(async () => sse(['event: status\ndata: {"stage":"answering"}\n\nevent: del', 'ta\ndata: {"text":"A"}\n\n', 'event: done\ndata: {"messageId":1,"noMatch":false}']));
        vi.stubGlobal('fetch', fetchMock);
        const events: KnowledgeQaEvent[] = [];
        await knowledgeQaApi.ask(7, { mode: 'question', question: 'Q' }, event => events.push(event));
        expect(events.map(event => event.type)).toEqual(['status', 'delta', 'done']);
        const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe('/api/knowledge-qa/emails/7/ask');
        expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
        expect(JSON.parse(String(init.body))).toEqual({ mode: 'question', question: 'Q' });
    });
    it('throws the server error message with status', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: '这个邮箱还没有配置知识库' }), { status: 409 })));
        await expect(knowledgeQaApi.ask(1, { mode: 'analyze' }, () => {})).rejects.toMatchObject({ message: '这个邮箱还没有配置知识库', status: 409 });
    });
});
