'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { callProvider } = require('../services/knowledgeProvider');
const { extractJson, stripThinkingBlocks } = require('../utils/extractJson');

const provider = { id: 'p1', name: 'fixture', baseUrl: 'https://93.184.216.34/v1', apiKey: 'fixture-key', maxTokens: 8192 };

async function withFetch(mockFetch, run) {
    const previous = global.fetch;
    global.fetch = mockFetch;
    try { await run(); } finally { global.fetch = previous; }
}

test('stripThinkingBlocks 与 extractJson 能剥离成对及未闭合 think 标签，且不篡改原本合法的 JSON', () => {
    const raw = '<THINK>先检查格式 {"category":"wrong"}</Think><think>再次确认</think>\n{"category":"account_refund","risk":"high","confidence":0.9}';
    assert.equal(stripThinkingBlocks(raw), '{"category":"account_refund","risk":"high","confidence":0.9}');
    assert.deepEqual(extractJson(raw), { category: 'account_refund', risk: 'high', confidence: 0.9 });
    assert.equal(stripThinkingBlocks('<think>只有思考</think>'), '');
    assert.equal(stripThinkingBlocks('<think>被截断的未闭合思考 {"category":"draft"}'), '');
    assert.equal(stripThinkingBlocks(null), '');
    // 原本就是合法 JSON 时，不应改写字段中的 <think> 字面量
    const literalJson = '{"note":"keep <think>literal</think>"}';
    assert.deepEqual(extractJson(literalJson), { note: 'keep <think>literal</think>' });
});

test('callProvider 仅按 reasoningMode 对已验证推理模型注入思考控制参数', async () => {
    const bodies = [];
    await withFetch(async (_url, init) => {
        bodies.push(JSON.parse(init.body));
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] });
    }, async () => {
        const messages = [{ role: 'user', content: 'hi' }];
        await callProvider({ provider, model: 'volcengine-deepseek-v4.1-flash', messages, reasoningMode: 'disabled' });
        await callProvider({ provider, model: 'volcengine-deepseek-v4.1-flash', messages, reasoningMode: 'low' });
        await callProvider({ provider, model: 'gemini-3.8-flash-tx', messages, reasoningMode: 'disabled' });
        await callProvider({ provider, model: 'volcengine-deepseek-v4.1-flash', messages });
        await callProvider({ provider, model: 'gpt-5.4', messages, reasoningMode: 'disabled' });
        await callProvider({ provider, model: 'deepseek-reasoner', messages, reasoningMode: 'low' });
    });

    assert.deepEqual(bodies[0].thinking, { type: 'disabled' });
    assert.equal(bodies[1].reasoning_effort, 'low');
    assert.equal('thinking' in bodies[1], false);
    assert.equal(bodies[2].reasoning_effort, 'none');
    assert.equal('thinking' in bodies[3], false);
    assert.equal('reasoning_effort' in bodies[3], false);
    assert.equal('thinking' in bodies[4], false);
    assert.equal('reasoning_effort' in bodies[4], false);
    assert.equal('thinking' in bodies[5], false);
    assert.equal('reasoning_effort' in bodies[5], false);
});

test('callProvider 剥离非流式 think 标签，纯思考/未闭合思考/空响应/坏 JSON 均标记可回退且不伤主供应商健康', async () => {
    const messages = [{ role: 'user', content: 'hi' }];

    await withFetch(async () => Response.json({
        choices: [{ finish_reason: 'stop', message: { content: '<think>推理过程</think>请提供订单截图。' } }],
        usage: { prompt_tokens: 10, completion_tokens: 20 },
    }), async () => {
        const res = await callProvider({ provider, model: 'minimax-m2.7-highspeed', messages });
        assert.equal(res.text, '请提供订单截图。');
    });

    for (const makeResponse of [
        () => Response.json({ choices: [{ finish_reason: 'length', message: { content: '' } }], usage: { completion_tokens: 8192, completion_tokens_details: { reasoning_tokens: 8192 } } }),
        () => Response.json({ choices: [{ finish_reason: 'stop', message: { content: '<think>只写了思考</think>' } }] }),
        () => Response.json({ choices: [{ finish_reason: 'length', message: { content: '<think>思考一半被截断没闭合' } }] }),
        () => new Response('{truncated json', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    ]) {
        await withFetch(async () => makeResponse(), async () => {
            await assert.rejects(
                () => callProvider({ provider, model: 'volcengine-deepseek-v4.1-flash', messages }),
                error => error.message === 'Invalid response format from API'
                    && error.retryable === true
                    && error.affectsProviderHealth === false
            );
        });
    }

    await withFetch(async () => new Response('Bad Request', { status: 400 }), async () => {
        await assert.rejects(
            () => callProvider({ provider, model: 'volcengine-deepseek-v4.1-flash', messages }),
            error => error.message === 'API request failed: 400' && error.retryable === false
        );
    });
});
