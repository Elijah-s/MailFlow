'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const client = require('../services/knowledgeAdmin/weknoraWriteClient');

async function withServer(handler, run) {
    const requests = [];
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
            requests.push({ url: req.url, method: req.method, headers: req.headers, body: Buffer.concat(chunks) });
            handler(req, res);
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-admin-key-'));
    fs.writeFileSync(path.join(directory, 'write'), 'synthetic-write');
    fs.writeFileSync(path.join(directory, 'read'), 'synthetic-read');
    const saved = { ...process.env };
    Object.assign(process.env, { KNOWLEDGE_WEKNORA_BASE_URL: `http://127.0.0.1:${server.address().port}`,
        KNOWLEDGE_WEKNORA_WRITE_API_KEY_FILE: path.join(directory, 'write'), KNOWLEDGE_WEKNORA_API_KEY_FILE: path.join(directory, 'read') });
    delete process.env.KNOWLEDGE_WEKNORA_CA_FILE;
    try { await run(requests); }
    finally {
        for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
        Object.assign(process.env, saved);
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(directory, { recursive: true });
    }
}

test('write client paginates list, downloads original bytes and sends multipart with its separate key', async () => {
    const markdown = '# 退款\n原始文本';
    await withServer((req, res) => {
        if (req.url.includes('/download')) return res.end(markdown);
        if (req.method === 'POST') return res.end(JSON.stringify({ data: { id: 'uploaded' } }));
        const page = new URL(req.url, 'http://local').searchParams.get('page');
        res.end(JSON.stringify({ data: [{ id: `d${page}`, file_name: `文档${page}.md`, title: 'title', parse_status: 'completed', updated_at: 'today' }], total: 2, page: Number(page), page_size: 1 }));
    }, async requests => {
        assert.equal((await client.listDocuments({ knowledgeBaseId: 'kb' })).length, 2);
        assert.equal(await client.downloadDocument({ knowledgeId: 'd1' }), markdown);
        assert.deepEqual(await client.uploadDocument({ knowledgeBaseId: 'kb', fileName: '文档.md', markdown }), { knowledgeId: 'uploaded' });
        assert.equal(requests.every(request => request.headers['x-api-key'] === 'synthetic-write'), true);
        assert.equal(requests.every(request => request.headers['x-external-user-id'] === 'mail-knowledge-admin'), true);
        assert.match(requests.at(-1).headers['content-type'], /multipart\/form-data/);
        assert.match(requests.at(-1).body.toString(), /name="file"/);
        assert.match(requests.at(-1).body.toString(), /原始文本/);
    });
});

test('duplicate response rejects even when it carries an existing knowledge id', async () => {
    await withServer((req, res) => { res.statusCode = 409; res.end(JSON.stringify({ error: 'duplicate_file', data: { id: 'existing' } })); }, async () => {
        await assert.rejects(client.uploadDocument({ knowledgeBaseId: 'kb', fileName: 'same.md', markdown: 'same' }), { statusCode: 409, upstreamStatus: 409 });
    });
});

test('resource-image reads use the existing retrieval key, never the KB-restricted write key', async () => {
    await withServer((req, res) => { res.setHeader('Content-Type', 'image/png'); res.end(Buffer.from([1, 2, 3])); }, async requests => {
        await client.fetchImage({ knowledgeBaseId: 'kb', ref: `resource://${'x'.repeat(22)}` });
        assert.equal(requests[0].headers['x-api-key'], 'synthetic-read');
    });
});

test('published-corpus verification sends all selected IDs with the retrieval key and no union KB scope', async () => {
    await withServer((req, res) => res.end(JSON.stringify({ data: [{ knowledge_id: 'new', knowledge_title: '目标', score: 0.8 }] })), async requests => {
        const result = await client.searchPublishedCorpus({ query: '退款', knowledgeIds: ['new', 'other-1', 'other-2'] });
        assert.equal(result[0].knowledgeId, 'new');
        assert.equal(requests[0].headers['x-api-key'], 'synthetic-read');
        assert.deepEqual(JSON.parse(requests[0].body), { query: '退款', knowledge_ids: ['new', 'other-1', 'other-2'] });
    });
});

test('missing write key reports the actionable configuration error', async () => {
    await withServer((req, res) => res.end('{}'), async () => {
        process.env.KNOWLEDGE_WEKNORA_WRITE_API_KEY_FILE = '/does-not-exist';
        await assert.rejects(client.listKnowledgeBases(), { statusCode: 503, message: '未配置写入密钥' });
    });
});
