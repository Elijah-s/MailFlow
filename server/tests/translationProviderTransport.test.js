const test = require('node:test');
const assert = require('node:assert/strict');
const ai = require('../routes/ai');

const baseUrl = 'https://93.184.216.34/v1';
const translate = text => ai.translateStructureWithOpenAICompatible(text, baseUrl, 'fixture-key', 'fixture-model', 'zh-CN');

async function withFetch(fetch, run) {
    const previous = global.fetch;
    global.fetch = fetch;
    try { await run(); } finally { global.fetch = previous; }
}

test('single chunk preserves permanent HTTP and TLS failures without format fallback', async () => {
    let calls = 0;
    await withFetch(async () => {
        calls++;
        return new Response('Unauthorized', { status: 401 });
    }, async () => {
        await assert.rejects(() => translate('Help please'), /API request failed: 401/);
        assert.equal(calls, 1);
    });
    const failure = new TypeError('fetch failed', {
        cause: Object.assign(new Error('certificate expired'), { code: 'CERT_HAS_EXPIRED' }),
    });
    calls = 0;
    await withFetch(async () => { calls++; throw failure; }, async () => {
        await assert.rejects(() => translate('Help please'), error => error === failure);
        assert.equal(calls, 1);
    });
});

test('multiple chunks preserve the provider failure and await started requests before rejecting', async () => {
    let calls = 0; let settled = 0;
    const failure = new TypeError('fetch failed', {
        cause: Object.assign(new Error('certificate expired'), { code: 'CERT_HAS_EXPIRED' }),
    });
    await withFetch(async () => {
        const call = ++calls;
        if (call === 2) await new Promise(resolve => setTimeout(resolve, 20));
        settled++;
        throw failure;
    }, async () => {
        await assert.rejects(() => translate('a'.repeat(20000)), error => error === failure);
        assert.equal(calls, 2);
        assert.equal(settled, 2);
    });
});

test('invalid structured content keeps the plain translation fallback', async () => {
    let calls = 0;
    await withFetch(async () => {
        calls++;
        return Response.json({ choices: [{ message: { content: calls === 1 ? 'not JSON' : '已翻译' } }] });
    }, async () => {
        assert.deepEqual(await translate('Help please'), [{ original: 'Help please', translated: '已翻译' }]);
        assert.equal(calls, 2);
    });
});

test('a provider failure in the marker format path is not retried as whole-chunk translation', async () => {
    let calls = 0;
    await withFetch(async () => {
        calls++;
        return calls === 1 ? Response.json({ choices: [{ message: { content: 'not JSON' } }] })
            : new Response('Unauthorized', { status: 401 });
    }, async () => {
        await assert.rejects(() => translate('Help please'), /(?:API request failed|API 请求失败):? 401/);
        assert.equal(calls, 2);
    });
});

test('翻译请求仅对已验证支持的推理模型关闭思考，对其他模型保持请求体纯净', async () => {
    const bodies = [];
    await withFetch(async (_url, init) => {
        bodies.push(JSON.parse(init.body));
        return Response.json({
            choices: [{ finish_reason: 'stop', message: { content: '[{"original":"Hello","translated":"你好"}]' } }],
        });
    }, async () => {
        await ai.translateStructureWithOpenAICompatible('Hello', baseUrl, 'fixture-key', 'volcengine-deepseek-v4.1-flash', 'zh-CN');
        await ai.translateStructureWithOpenAICompatible('Hello', baseUrl, 'fixture-key', 'gemini-3.8-flash-tx', 'zh-CN');
        await ai.translateStructureWithOpenAICompatible('Hello', baseUrl, 'fixture-key', 'gpt-5.4', 'zh-CN');
    });

    assert.deepEqual(bodies[0].thinking, { type: 'disabled' });
    assert.equal('reasoning_effort' in bodies[0], false);
    assert.equal(bodies[1].reasoning_effort, 'none');
    assert.equal('thinking' in bodies[1], false);
    assert.equal('thinking' in bodies[2], false);
    assert.equal('reasoning_effort' in bodies[2], false);
});

test('空响应因 max_tokens 截断时降级纯文本翻译，非截断空响应直接标记可回退', async () => {
    let calls = 0;
    await withFetch(async () => {
        calls++;
        if (calls === 1) {
            return Response.json({
                choices: [{ finish_reason: 'length', message: { content: '' } }],
                usage: { completion_tokens: 8192, completion_tokens_details: { reasoning_tokens: 8192 } },
            });
        }
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '已降级翻译' } }] });
    }, async () => {
        assert.deepEqual(await translate('Help please'), [{ original: 'Help please', translated: '已降级翻译' }]);
        assert.equal(calls, 2);
    });

    calls = 0;
    await withFetch(async () => {
        calls++;
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '' } }] });
    }, async () => {
        await assert.rejects(
            () => translate('Help please'),
            error => error.message === 'Empty response from AI'
                && error.retryable === true
                && error.affectsProviderHealth === false
        );
        assert.equal(calls, 1);
    });
});

test('超过 4500 字符的正文按 4000 字符拆块翻译', async () => {
    let calls = 0;
    await withFetch(async (_url, init) => {
        calls++;
        const payload = JSON.parse(init.body);
        assert.ok(payload.messages[0].content.length < 4600);
        return Response.json({
            choices: [{ finish_reason: 'stop', message: { content: `[{"original":"p${calls}","translated":"段${calls}"}]` } }],
        });
    }, async () => {
        const longText = `${'a'.repeat(3000)}\n\n${'b'.repeat(3000)}`;
        const result = await translate(longText);
        assert.equal(calls, 2);
        assert.equal(result.length, 2);
    });
});

test('task abort reaches structured translation body and prevents another chunk or fallback', async () => {
    const controller = new AbortController();
    let calls = 0;
    await withFetch(async (_url, options) => {
        calls++;
        return { ok: true, async json() {
            controller.abort();
            options.signal.throwIfAborted();
        } };
    }, async () => {
        await assert.rejects(ai.translateStructureWithOpenAICompatible('hello',baseUrl,'fixture','fixture','zh-CN',8192,90000,true,
            {signal:controller.signal}), {name:'AbortError'});
    });
    assert.equal(calls,1);
});
