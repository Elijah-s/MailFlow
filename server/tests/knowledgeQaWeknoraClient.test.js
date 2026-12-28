const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const client = require('../services/knowledgeQa/weknoraClient');

async function withServer(handler, run) {
    const requests = [];
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8');
            requests.push({ method: req.method, url: req.url, headers: req.headers, body });
            handler(req, res, body);
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-key-'));
    const keyFile = path.join(dir, 'key.txt');
    fs.writeFileSync(keyFile, 'fake-key\n');
    const saved = { ...process.env };
    process.env.KNOWLEDGE_WEKNORA_BASE_URL = `http://127.0.0.1:${server.address().port}/`;
    process.env.KNOWLEDGE_WEKNORA_API_KEY_FILE = keyFile;
    delete process.env.KNOWLEDGE_WEKNORA_USER_ID;
    delete process.env.KNOWLEDGE_WEKNORA_CA_FILE;
    try { await run(requests); } finally {
        for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
        Object.assign(process.env, saved);
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

test('search sends the documented request and maps chunks, dropping empty content', async () => {
    await withServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, data: [
            { id: 'c1', content: ' 退款需 7 天 ', knowledge_id: 'k1', knowledge_title: '退款手册', chunk_index: 0, score: 0.9, match_type: 1 },
            { id: 'c2', content: '   ', knowledge_id: 'k1', knowledge_title: '退款手册', score: 0.8 },
        ] }));
    }, async requests => {
        const rows = await client.search({ query: '如何退款', knowledgeBaseIds: ['kb-1'] });
        assert.deepEqual(rows, [{ id: 'c1', knowledgeId: 'k1', title: '退款手册', content: '退款需 7 天', score: 0.9, knowledgeBaseId: undefined }]);
        const [request] = requests;
        assert.equal(request.method, 'POST');
        assert.equal(request.url, '/api/v1/knowledge-search');
        assert.equal(request.headers['x-api-key'], 'fake-key');
        assert.equal(request.headers['x-external-user-id'], 'mail-retrieval');
        assert.equal(request.headers['content-type'], 'application/json');
        assert.deepEqual(JSON.parse(request.body), { query: '如何退款', knowledge_base_ids: ['kb-1'] });
    });
});

test('listKnowledgeBases maps id and name', async () => {
    await withServer((req, res) => res.end(JSON.stringify({ success: true, data: [{ id: 'kb-1', name: '手册', extra: 1 }] })), async requests => {
        assert.deepEqual(await client.listKnowledgeBases({}), [{ id: 'kb-1', name: '手册' }]);
        assert.equal(requests[0].method, 'GET');
        assert.equal(requests[0].url, '/api/v1/knowledge-bases');
    });
});

for (const response of [{}, { data: null }, { data: {} }]) {
    test(`search and listKnowledgeBases reject non-array data in ${JSON.stringify(response)}`, async () => {
        const error = { message: '知识库服务暂时不可用', status: 503, statusCode: 503 };
        await withServer((req, res) => res.end(JSON.stringify(response)), async requests => {
            await assert.rejects(client.search({ query: 'q', knowledgeBaseIds: [] }), error);
            assert.equal(requests.length, 1);
            await assert.rejects(client.listKnowledgeBases(), error);
            assert.equal(requests.length, 2);
        });
    });
}

test('search and listKnowledgeBases accept an empty data array', async () => {
    await withServer((req, res) => res.end('{"data":[]}'), async () => {
        assert.deepEqual(await client.search({ query: 'q', knowledgeBaseIds: [] }), []);
        assert.deepEqual(await client.listKnowledgeBases(), []);
    });
});

test('search retries once after unparseable JSON and returns the recovered results', async () => {
    let attempts = 0;
    await withServer((req, res) => {
        res.end(++attempts === 1 ? '{"data":[' : '{"data":[{"id":"c1","content":"有效结果"}]}');
    }, async requests => {
        const rows = await client.search({ query: 'q', knowledgeBaseIds: [] });
        assert.deepEqual(rows.map(row => row.content), ['有效结果']);
        assert.equal(requests.length, 2);
    });
});

test('non-2xx and network errors become a 503 with a Chinese message', async () => {
    await withServer((req, res) => { res.statusCode = 500; res.end('boom'); }, async () => {
        await assert.rejects(client.search({ query: 'q', knowledgeBaseIds: [] }),
            { message: '知识库服务暂时不可用', status: 503 });
    });
    await withServer((req) => req.socket.destroy(), async () => {
        await assert.rejects(client.listKnowledgeBases({}), { message: '知识库服务暂时不可用', status: 503 });
    });
});

test('abort signal cancels an in-flight request', async () => {
    await withServer(() => { /* never answers */ }, async () => {
        const controller = new AbortController();
        const pending = client.search({ query: 'q', knowledgeBaseIds: [], signal: controller.signal });
        setTimeout(() => controller.abort(), 20);
        await assert.rejects(pending, { status: 503 });
    });
});

test('missing base URL or key reports the service as not configured', async () => {
    const saved = { ...process.env };
    delete process.env.KNOWLEDGE_WEKNORA_BASE_URL;
    process.env.KNOWLEDGE_WEKNORA_API_KEY_FILE = '/nonexistent/key.txt';
    try {
        await assert.rejects(client.search({ query: 'q', knowledgeBaseIds: [] }), { message: '知识库服务未配置', status: 503 });
    } finally {
        for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
        Object.assign(process.env, saved);
    }
});

const REF = 'resource://jHR29xdBLlokHPg1iB_9zg';

test('search maps knowledgeBaseId', async () => {
    await withServer((req, res) => res.end(JSON.stringify({ data: [{ id: 'c1', content: 'x', knowledge_base_id: 'kb-9' }] })), async () => {
        assert.equal((await client.search({ query: 'q', knowledgeBaseIds: [] }))[0].knowledgeBaseId, 'kb-9');
    });
});

test('fetchImage requests the file path with the API key and returns type and bytes', async () => {
    await withServer((req, res) => { res.setHeader('Content-Type', 'image/png'); res.end(Buffer.from([1, 2, 3])); }, async requests => {
        const image = await client.fetchImage({ knowledgeBaseId: 'kb-1', ref: REF });
        assert.equal(image.contentType, 'image/png');
        assert.deepEqual([...image.body], [1, 2, 3]);
        assert.equal(requests[0].url, `/api/v1/knowledge-bases/kb-1/files?file_path=${encodeURIComponent(REF)}`);
        assert.equal(requests[0].headers['x-api-key'], 'fake-key');
    });
});

test('fetchImage rejects svg, other types and upstream errors', async () => {
    for (const type of ['image/svg+xml', 'text/html']) {
        await withServer((req, res) => { res.setHeader('Content-Type', type); res.end('<svg/>'); }, async () => {
            await assert.rejects(client.fetchImage({ knowledgeBaseId: 'kb-1', ref: REF }), { status: 503 });
        });
    }
    await withServer((req, res) => { res.statusCode = 404; res.end('no'); }, async () => {
        await assert.rejects(client.fetchImage({ knowledgeBaseId: 'kb-1', ref: REF }), { status: 503 });
    });
});

test('fetchImage fails when the body exceeds 10 MB', async () => {
    await withServer((req, res) => { res.setHeader('Content-Type', 'image/jpeg'); res.write(Buffer.alloc(11 * 1024 * 1024)); res.end(); }, async () => {
        await assert.rejects(client.fetchImage({ knowledgeBaseId: 'kb-1', ref: REF }), { status: 503 });
    });
});

test('search enforces strict mutual exclusion between knowledgeBaseIds and knowledgeIds', async () => {
    await withServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ data: [{ id: 'c1', knowledge_id: 'doc-1', knowledge_base_id: 'kb-1', content: '手册正文', score: 0.72 }] }));
    }, async requests => {
        await assert.rejects(
            client.search({ query: '退款', knowledgeBaseIds: ['kb-1'], knowledgeIds: ['doc-1'] }),
            { status: 400 },
        );
        assert.equal(requests.length, 0);

        const rows = await client.search({ query: '退款', knowledgeIds: ['doc-1', 'doc-2'] });
        assert.equal(rows.length, 1);
        assert.equal(requests.length, 1);
        assert.deepEqual(JSON.parse(requests[0].body), { query: '退款', knowledge_ids: ['doc-1', 'doc-2'] });
    });
});

test('search parses missing/empty/non-finite scores as null while preserving 0 and finite numbers', async () => {
    await withServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({
            data: [
                { id: 'c1', content: 'missing score' },
                { id: 'c2', content: 'empty score', score: '' },
                { id: 'c3', content: 'bad score', score: 'not-a-number' },
                { id: 'c4', content: 'null score', score: null },
                { id: 'c5', content: 'zero score', score: 0 },
                { id: 'c6', content: 'real score', score: '0.68' },
            ],
        }));
    }, async () => {
        const rows = await client.search({ query: 'q', knowledgeBaseIds: ['kb-1'] });
        assert.deepEqual(rows.map(r => [r.id, r.score]), [
            ['c1', null],
            ['c2', null],
            ['c3', null],
            ['c4', null],
            ['c5', 0],
            ['c6', 0.68],
        ]);
    });
});

test('search respects retry=false, optional timeoutMs, and shared HTTP budget across initial attempt and retries', async () => {
    const { createSearchBudget } = require('../services/knowledgeQa/qaService');

    // 1) retry=false sends only 1 HTTP request on failure.
    await withServer((req, res) => { res.statusCode = 500; res.end('err'); }, async requests => {
        await assert.rejects(client.search({ query: 'q', knowledgeBaseIds: ['kb-1'], retry: false }), { status: 503 });
        assert.equal(requests.length, 1);
    });

    // 2) Shared budget with maxHttp=1 prevents retry after initial attempt fails.
    await withServer((req, res) => { res.statusCode = 500; res.end('err'); }, async requests => {
        const budget = createSearchBudget({ maxLogical: 12, maxHttp: 1 });
        await assert.rejects(client.search({ query: 'q', knowledgeBaseIds: ['kb-1'], retry: true, budget }), { status: 503 });
        assert.equal(requests.length, 1);
        assert.equal(budget.httpUsed, 1);

        // Exhausted budget skips new HTTP requests completely.
        const skipped = await client.search({ query: 'q2', knowledgeBaseIds: ['kb-1'], budget });
        assert.deepEqual(skipped, []);
        assert.equal(requests.length, 1);
    });

    // 3) Shared budget with maxHttp=2 allows 1 retry and deducts both HTTP calls.
    let attempt = 0;
    await withServer((req, res) => {
        attempt += 1;
        if (attempt === 1) { res.statusCode = 500; res.end('boom'); return; }
        res.end(JSON.stringify({ data: [{ id: 'c1', content: 'ok', score: 0.8 }] }));
    }, async requests => {
        const budget = createSearchBudget({ maxLogical: 12, maxHttp: 2 });
        const rows = await client.search({ query: 'q', knowledgeBaseIds: ['kb-1'], retry: true, budget });
        assert.equal(rows.length, 1);
        assert.equal(requests.length, 2);
        assert.equal(budget.httpUsed, 2);
    });

    // 4) Optional timeoutMs aborts slow requests promptly.
    await withServer(() => { /* intentionally stalls */ }, async requests => {
        const started = Date.now();
        await assert.rejects(
            client.search({ query: 'slow', knowledgeBaseIds: ['kb-1'], retry: false, timeoutMs: 120 }),
            { status: 503 },
        );
        assert.equal(requests.length, 1);
        assert.ok(Date.now() - started < 2000);
    });
});
