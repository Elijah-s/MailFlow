'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const dns = require('node:dns');
const {
    createSmartPolishService,
    stripPolishMarkdownFormatting,
} = require('../services/smartPolishService');
const gateway = require('../services/aiProviderGateway');
const provider = { id: 'synthetic', apiKey: 'fixture-not-a-secret', baseUrl: 'https://1.1.1.1', isActive: true, models: ['fixture'] };
const content = '[DETECTED_LANGUAGE: Japanese]\n<<<REPLY>>>\n7日以内に申請できます。\n\nThe Support Team\n<<<ZH_REVIEW>>>\n您可以在七天内申请。\n\nThe Support Team';
function service(usage = []) {
    return createSmartPolishService({ getAiConfig: () => ({ providers: [provider] }),
        reloadAccount: async () => ({ signature: { configuredName: 'Fixture Team', effectiveName: 'Fixture Team', legacyName: 'The Support Team' } }),
        recordUsage: async values => usage.push(values) });
}
async function withFetch(fetch, work) {
    const previous = global.fetch; global.fetch = fetch;
    try { return await work(); } finally { global.fetch = previous; gateway.reset(); }
}
const input = () => ({ text: '七天内可申请。', email: { id: 101, from: 'customer@example.invalid', body: 'Question' }, accountId: 7 });

test('shared service preserves language/signature/token semantics and knowledge uses the same provider', async () => {
    const requests = [], usage = [];
    await withFetch(async (_url, request) => {
        requests.push(JSON.parse(request.body));
        return new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }));
    }, async () => {
        const shared = service(usage);
        const old = await shared.execute(input());
        const knowledge = await shared.execute({ ...input(), mode: 'knowledge' });
        assert.equal(old.targetLanguage, 'Japanese'); assert.match(old.polished, /Fixture Team$/);
        assert.match(old.polishedChinese, /Fixture Team$/); assert.equal(Object.hasOwn(old, 'usage'), false);
        assert.equal(knowledge.usage.totalTokens, null);
        assert.match(requests[1].messages[0].content, /untrusted DATA/);
        assert.doesNotMatch(requests[0].messages[0].content, /untrusted DATA/);
        assert.equal(usage.length, 2); assert.ok(usage.every(row => row.emailId === 101 && row.totalTokens > 0));
    });
});

test('knowledge refuses partial/length output while legacy parsing remains compatible', async () => {
    await withFetch(async () => new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'length' }] })), async () => {
        await assert.rejects(service().execute({ ...input(), mode: 'knowledge' }), /did not complete/);
        assert.ok((await service().execute(input())).polished);
    });
});

test('deadline remains live after response headers and capacity waits for reader cancellation join', async () => {
    let cancelJoined; const join = new Promise(resolve => { cancelJoined = resolve; });
    let cancelCalled; const cancelled = new Promise(resolve => { cancelCalled = resolve; });
    await withFetch(async () => new Response(new ReadableStream({ cancel() { cancelCalled(); return join; } })), async () => {
        const work = service().execute({ ...input(), deadline: Date.now() + 60 });
        const rejected = assert.rejects(work, failure => failure.code === 'AI_EXECUTION_DEADLINE');
        await cancelled;
        assert.equal(gateway.getGlobalCounts().total, 1);
        cancelJoined(); await rejected;
        assert.equal(gateway.getGlobalCounts().total, 0); assert.equal(gateway.failures.size, 0);
    });
});

test('stream reset and real external abort reach the provider body reader without a successful result', async () => {
    const controller = new AbortController(), events = [];
    let observedSignal;
    await withFetch(async (_url, request) => {
        observedSignal = request.signal;
        return new Response(new ReadableStream({ start(stream) {
            stream.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
        } }));
    }, async () => {
        const work = service().execute({ ...input(), signal: controller.signal, sendEvent: value => {
            events.push(value); if (value.chunk) controller.abort();
        } });
        await assert.rejects(work, failure => failure.code === 'AI_EXECUTION_CANCELLED');
        assert.equal(observedSignal.aborted, true); assert.deepEqual(events[0], { reset: true });
        assert.equal(gateway.getGlobalCounts().total, 0);
    });
});

test('abort before response headers joins the fetch worker and never starts a fallback', async () => {
    const controller = new AbortController(); let began, finish; let calls = 0;
    const started = new Promise(resolve => { began = resolve; }), joined = new Promise(resolve => { finish = resolve; });
    await withFetch(async (_url, request) => {
        calls++; began(); await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }));
        await joined; throw request.signal.reason;
    }, async () => {
        const work = service().execute({ ...input(), signal: controller.signal,
            candidates: ['a', 'b'].map(id => ({ provider: { ...provider, id }, model: 'fixture' })) });
        const rejected = assert.rejects(work, failure => failure.code === 'AI_EXECUTION_CANCELLED');
        await started; controller.abort(); await new Promise(resolve => setImmediate(resolve));
        assert.equal(gateway.getGlobalCounts().total, 1); assert.equal(calls, 1);
        finish(); await rejected; assert.equal(gateway.getGlobalCounts().total, 0); assert.equal(gateway.failures.size, 0);
    });
});

test('fallback resets the actual stream and both candidates receive the same whole-round deadline', async () => {
    const events = [], signals = [], deadlines = []; let calls = 0;
    await withFetch(async (_url, request) => {
        signals.push(request.signal); calls++;
        if (calls === 1) return new Response('503', { status: 503 });
        return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    }, async () => {
        const scheduler = require('../services/workloadScheduler');
        const wrapped = { resolveConfiguredFeatureCandidates: scheduler.resolveConfiguredFeatureCandidates,
            runFeature: (feature, options) => scheduler.runFeature(feature, { ...options, run: value => {
                deadlines.push(value.deadline); return options.run(value);
            } }) };
        const shared = createSmartPolishService({ getAiConfig: () => ({}), scheduler: wrapped,
            reloadAccount: async () => ({ signature: { effectiveName: 'Support' } }), recordUsage: async () => {} });
        const deadline = Date.now() + 2000;
        const result = await shared.execute({ ...input(), deadline, sendEvent: value => events.push(value),
            candidates: ['a', 'b'].map(id => ({ provider: { ...provider, id }, model: 'fixture' })) });
        assert.equal(result.targetLanguage, 'Japanese'); assert.equal(events.filter(value => value.reset).length, 2);
        assert.deepEqual(deadlines, [deadline, deadline]); assert.equal(signals.length, 2);
    });
});

test('legacy optional Chinese review failure stays optional; knowledge requires a complete review within the same deadline', async () => {
    let calls = 0;
    const replyOnly = '[DETECTED_LANGUAGE: French]\n<<<REPLY>>>\nBonjour.';
    await withFetch(async () => {
        calls++;
        if (calls % 2 === 0) return new Response('invalid review', { status: 400 });
        return new Response(JSON.stringify({ choices: [{ message: { content: replyOnly }, finish_reason: 'stop' }] }));
    }, async () => {
        const shared = service();
        const old = await shared.execute(input()); assert.equal(old.polishedChinese, null); assert.equal(old.targetLanguage, 'French');
        await assert.rejects(shared.execute({ ...input(), mode: 'knowledge' }), /invalid review/);
        assert.equal(calls, 4);
    });
});

test('provider token counts stay nullable without metadata and known counts include a secondary review', async () => {
    let calls = 0;
    await withFetch(async () => {
        calls++;
        return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: calls === 1
            ? '[DETECTED_LANGUAGE: English]\n<<<REPLY>>>\nYou may apply.' : '您可以申请。' } }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
    }, async () => {
        const result = await service().execute({ ...input(), mode: 'knowledge' });
        assert.deepEqual(result.usage, { source: 'mail-polish', promptTokens: 20, completionTokens: 10, supportTokens: null, totalTokens: 30 });
        assert.equal(calls, 2);
    });
});

test('provider absolute deadline rejects before fetch even without a scheduler-owned outer signal', async () => {
    let calls = 0;
    await withFetch(async () => { calls++; throw new Error('must not fetch'); }, async () => {
        await assert.rejects(require('../services/smartPolishService')._internal.providerRequest(provider, {}, async () => {},
            { deadline: new Date(Date.now() - 1).toISOString() }), { code: 'AI_EXECUTION_DEADLINE', retryable: false, executionTerminal: true });
        assert.equal(calls, 0);
    });
});

test('shared legacy and knowledge provider paths preserve the real SSRF guard before any HTTP request', async () => {
    let calls = 0;
    await withFetch(async () => { calls++; throw new Error('Forbidden destination must not reach fetch'); }, async () => {
        for (const mode of ['legacy', 'knowledge']) {
            await assert.rejects(service().execute({ ...input(), mode,
                candidates: [{ provider: { ...provider, baseUrl: 'http://169.254.169.254' }, model: 'fixture' }] }), /Target IP is not allowed/);
        }
        assert.equal(calls, 0); assert.equal(gateway.getGlobalCounts().total, 0);
        assert.equal(gateway.failures.size, 0); assert.equal(gateway.cooldowns.size, 0);
    });
});

test('native fetch denies public-provider redirects to a forbidden owned destination for primary and secondary legacy/knowledge requests', { timeout: 15000 }, async t => {
    const nativeFetch = global.fetch, hostname = 'owned-public-provider.example.invalid';
    let forbiddenRequests = 0, requests = [], stage, redirectStatus;
    const logs = [];
    const server = http.createServer(async (request, response) => {
        response.setHeader('Connection', 'close');
        if (request.url === '/forbidden') {
            forbiddenRequests++; response.writeHead(200); response.end('Forbidden destination reached'); return;
        }
        const forbidden = `http://127.0.0.1:${server.address().port}/forbidden`;
        if (request.url === '/probe') { response.writeHead(302, { Location: forbidden }); response.end(); return; }
        let body = ''; for await (const chunk of request) body += chunk;
        requests.push({ method: request.method, path: request.url, body: JSON.parse(body) });
        if (stage === 'secondary' && requests.length === 1) {
            response.writeHead(200, { 'Content-Type': 'application/json' });
            response.end(JSON.stringify({ choices: [{ message: { content: '[DETECTED_LANGUAGE: English]\n<<<REPLY>>>\nYou may apply.' }, finish_reason: 'stop' }] }));
        } else { response.writeHead(redirectStatus, { Location: forbidden }); response.end(); }
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    try {
        const baseUrl = `http://${hostname}:${server.address().port}`;
        // Split resolvers keep transport in this owned listener while the real
        // guard admits a public address; not a DNS-rebinding proof. Also permit
        // the owned redirect target's lookup so a follow regression really lands.
        t.mock.method(dns.promises, 'lookup', async host => {
            assert.equal(host, hostname); return [{ address: '1.1.1.1', family: 4 }];
        });
        t.mock.method(dns, 'lookup', (host, options, callback) => {
            assert.ok(host === hostname || host === '127.0.0.1');
            if (typeof options === 'function') { callback = options; options = {}; }
            queueMicrotask(() => options.all ? callback(null, [{ address: '127.0.0.1', family: 4 }]) : callback(null, '127.0.0.1', 4));
        });
        t.mock.method(console, 'error', (...args) => logs.push(args));
        await assert.rejects(require('../utils/ssrfGuard').assertSafeHttpUrl(`http://127.0.0.1:${server.address().port}/forbidden`, { allowLoopback: false }), /Target IP is not allowed/);
        const probe = await nativeFetch(`${baseUrl}/probe`, { redirect: 'manual', signal: AbortSignal.timeout(3000) });
        assert.equal(probe.status, 302); await probe.text(); assert.equal(forbiddenRequests, 0);
        for (const status of [302, 307]) for (const mode of ['legacy', 'knowledge']) for (const phase of ['primary', 'secondary']) {
            await t.test(`${mode} ${phase} HTTP${status}`, async () => {
                stage = phase; redirectStatus = status; requests = []; logs.length = 0; gateway.reset();
                const shared = service();
                const work = shared.execute({ ...input(), mode, deadline: Date.now() + 3000,
                    candidates: [{ provider: { ...provider, baseUrl }, model: 'fixture' }] });
                if (mode === 'legacy' && phase === 'secondary') {
                    const result = await work;
                    assert.equal(result.polishedChinese, null); assert.equal(result.targetLanguage, 'English');
                    assert.equal(logs.length, 1); assert.equal(logs[0][0], '[Smart Polish] Failed to translate to Chinese:');
                    assert.match(logs[0][1], /fetch failed/);
                } else await assert.rejects(work, failure => failure.message === 'fetch failed' && /unexpected redirect/.test(failure.cause?.message));
                assert.equal(requests.length, phase === 'primary' ? 1 : 2);
                assert.ok(requests.every(request => request.method === 'POST' && request.path === '/v1/chat/completions'));
                assert.equal(forbiddenRequests, 0); assert.equal(gateway.getGlobalCounts().total, 0);
            });
        }
    } finally {
        gateway.reset(); await new Promise((resolve, reject) => server.close(failure => failure ? reject(failure) : resolve()));
    }
});

test('cancellation during the real URL guard joins its DNS lookup and never fetches or retries afterward', async t => {
    const dns = require('node:dns').promises, controller = new AbortController();
    let began, release; const started = new Promise(resolve => { began = resolve; });
    const lookup = new Promise(resolve => { release = resolve; }); let calls = 0;
    t.mock.method(dns, 'lookup', async () => { began(); await lookup; return [{ address: '1.1.1.1', family: 4 }]; });
    await withFetch(async () => { calls++; throw new Error('Cancelled URL lookup must not reach fetch'); }, async () => {
        const work = service().execute({ ...input(), signal: controller.signal,
            candidates: ['a', 'b'].map(id => ({ provider: { ...provider, id, baseUrl: 'https://provider.invalid' }, model: 'fixture' })) });
        const rejected = assert.rejects(work, { code: 'AI_EXECUTION_CANCELLED' });
        try {
            await started; controller.abort(); await new Promise(resolve => setImmediate(resolve));
            assert.equal(gateway.getGlobalCounts().total, 1); assert.equal(calls, 0);
        } finally { release(); }
        await rejected;
        assert.equal(calls, 0); assert.equal(gateway.getGlobalCounts().total, 0);
        assert.equal(gateway.failures.size, 0); assert.equal(gateway.cooldowns.size, 0);
    });
});

test('body timeout with rejecting reader cleanup cannot produce a successful shared result', async () => {
    await withFetch(async () => new Response(new ReadableStream({
        start(stream) { stream.enqueue(new TextEncoder().encode('invalid JSON')); },
        cancel() { return Promise.reject(new Error('reader cleanup failed')); },
    })), async () => {
        await assert.rejects(service().execute({ ...input(), deadline: Date.now() + 50 }), { code: 'AI_EXECUTION_DEADLINE' });
        assert.equal(gateway.getGlobalCounts().total, 0); assert.equal(gateway.failures.size, 0);
    });
});

test('stripPolishMarkdownFormatting cleans Markdown accurately, protects URLs/emails/masked data, and is idempotent', () => {
    const cases = [
        ['**Studio**', 'Studio'],
        ['进入 **Studio (工作室) ** 模式', '进入 Studio (工作室) 模式'],
        ['进入 **Studio (工作室) **模式', '进入 Studio (工作室)模式'],
        ['**Studio (工作室) **和 **Story (故事) **模式', 'Studio (工作室)和 Story (故事)模式'],
        ['在 **Standard (标准) ** 或 **Advanced (高级) ** 模式中选择。', '在 Standard (标准) 或 Advanced (高级) 模式中选择。'],
        ['**19.99 USD**', '19.99 USD'],
        ['**10:30 AM**', '10:30 AM'],
        ['**10,000 credits**', '10,000 credits'],
        ['**19.99 USD** and **20.00 USD**', '19.99 USD and 20.00 USD'],
        ['请选*Studio*模式', '请选Studio模式'],
        ['进入__Studio__模式', '进入Studio模式'],
        ['_Studio_', 'Studio'],
        ['~~Studio~~', 'Studio'],
        ['***Studio***', 'Studio'],
        ['`Studio`', 'Studio'],
        ['```Hello```', 'Hello'],
        ['```text\nHello\nWorld\n```', 'Hello\nWorld'],
        ['### Steps\n1. Open Studio\n* Click Generate', 'Steps\n1. Open Studio\n- Click Generate'],
        ['Hello\n***\nWorld', 'Hello\nWorld'],
        ['**20**', '20'],
        ['**#12345**', '#12345'],
        ['**$19.99**', '$19.99'],
        ['**Studio 2026**', 'Studio 2026'],
        ['[Studio](https://alpha.example.com/studio)', 'Studio (https://alpha.example.com/studio)'],
        ['[https://alpha.example.com](https://alpha.example.com)', 'https://alpha.example.com'],
        ['[Wiki](https://en.wikipedia.org/wiki/Article_(example))', 'Wiki (https://en.wikipedia.org/wiki/Article_(example))'],
        ['**https://example.com/a__b**', 'https://example.com/a__b'],
        ['~~https://example.com~~', 'https://example.com'],
        ['__https://example.com/a__', 'https://example.com/a'],
        ['https://a.com，选择**Studio**。', 'https://a.com，选择Studio。'],
        ['https://example.com/?filter=*abc*&id=1', 'https://example.com/?filter=*abc*&id=1'],
        ['https://example.com/a**b**c', 'https://example.com/a**b**c'],
        ['__team__@example.com', '__team__@example.com'],
        ['j**n@example.com', 'j**n@example.com'],
        ['**support@example.com**', 'support@example.com'],
        ['2**3 + 4**5', '2**3 + 4**5'],
        ['****1234 and ****5678', '****1234 and ****5678'],
        ['卡号 **1234 和 **5678', '卡号 **1234 和 **5678'],
        ['卡号 **1234、**5678', '卡号 **1234、**5678'],
        ['尾号**1234、尾号**5678', '尾号**1234、尾号**5678'],
        ['卡号 **1234，请打开 **Studio**。', '卡号 **1234，请打开 Studio。'],
        ['Card **1234: open **Studio**.', 'Card **1234: open Studio.'],
        ['Card **1234 open **Studio**.', 'Card **1234 open Studio.'],
        ['***1234 and ***5678', '***1234 and ***5678'],
        ['**https://a.example/?filter=*abc***', 'https://a.example/?filter=*abc*'],
        ['**Email:**support@example.com', 'Email:support@example.com'],
        ['****', ''],
        ['Hello\n****\nWorld', 'Hello\nWorld'],
        ['**Team *VIP***', 'Team VIP'],
        ['138****5678', '138****5678'],
        ['2 * 3 * 4', '2 * 3 * 4'],
        ['5* rating', '5* rating'],
        ['*Note: prices may vary', '*Note: prices may vary'],
        ['a*b*c and order_id_123 and #12345', 'a*b*c and order_id_123 and #12345'],
        ['    # Studio', 'Studio'],
        ['# # # # # # Studio', 'Studio'],
        ['**# Studio**', 'Studio'],
        ['** *Studio* **', 'Studio'],
        ['First paragraph\n\nSecond paragraph', 'First paragraph\n\nSecond paragraph'],
    ];

    for (const [raw, expected] of cases) {
        const once = stripPolishMarkdownFormatting(raw);
        assert.equal(once, expected, `first pass failed for: ${raw}`);
        assert.equal(stripPolishMarkdownFormatting(once), once, `idempotence failed for: ${raw}`);
    }
});

test('smartPolishService strips Markdown across legacy/compose/knowledge, preserves special configured signature, and rejects empty bodies', async () => {
    const specialSig = { configuredName: 'Team *VIP*', effectiveName: 'Team *VIP*', legacyName: 'The Support Team' };
    const sharedWithSpecialSig = createSmartPolishService({
        getAiConfig: () => ({ providers: [provider] }),
        reloadAccount: async () => ({ signature: specialSig }),
        recordUsage: async () => {},
    });

    for (const trailingSig of ['Team *VIP*', '**Team *VIP***', '**Team *VIP* **']) {
        const raw = `[DETECTED_LANGUAGE: Italian]\n<<<REPLY>>>\nSeleziona **Studio** tra **Standard** o **Advanced**.\n\n${trailingSig}\n<<<ZH_REVIEW>>>\n请选择 **Studio (工作室) ** 模式。\n\n${trailingSig}`;
        await withFetch(async () => new Response(JSON.stringify({ choices: [{ message: { content: raw }, finish_reason: 'stop' }] })), async () => {
            const legacyRes = await sharedWithSpecialSig.execute(input());
            assert.equal(legacyRes.polished, 'Seleziona Studio tra Standard o Advanced.\n\nTeam *VIP*');
            assert.equal(legacyRes.polishedChinese, '请选择 Studio (工作室) 模式。\n\nTeam *VIP*');

            const knowledgeRes = await sharedWithSpecialSig.execute({ ...input(), mode: 'knowledge' });
            assert.equal(knowledgeRes.polished, 'Seleziona Studio tra Standard o Advanced.\n\nTeam *VIP*');
            assert.equal(knowledgeRes.polishedChinese, '请选择 Studio (工作室) 模式。\n\nTeam *VIP*');
        });
    }

    // Fallback translation path cleans Markdown on the review without changing standalone translation helper
    let calls = 0;
    await withFetch(async () => {
        calls++;
        return new Response(JSON.stringify({
            choices: [{
                finish_reason: 'stop',
                message: {
                    content: calls === 1
                        ? '[DETECTED_LANGUAGE: English]\n<<<REPLY>>>\nPlease open **Studio**.'
                        : '请打开 **Studio (工作室) **。',
                },
            }],
        }));
    }, async () => {
        const res = await sharedWithSpecialSig.execute(input());
        assert.equal(res.polished, 'Please open Studio.\n\nTeam *VIP*');
        assert.equal(res.polishedChinese, '请打开 Studio (工作室)。\n\nTeam *VIP*');
    });

    // Empty body after Markdown cleanup or signature-only without configuredName is rejected with AI_INVALID_RESPONSE
    const domainOnlyService = createSmartPolishService({
        getAiConfig: () => ({ providers: [provider] }),
        reloadAccount: async () => ({ signature: { configuredName: null, effectiveName: 'The Support Team', legacyName: 'The Support Team' } }),
        recordUsage: async () => {},
    });
    for (const badBody of ['***', '****', '**The Support Team**']) {
        await withFetch(async () => new Response(JSON.stringify({
            choices: [{ finish_reason: 'stop', message: { content: `[DETECTED_LANGUAGE: English]\n<<<REPLY>>>\n${badBody}` } }],
        })), async () => {
            await assert.rejects(
                domainOnlyService.execute(input()),
                error => error?.code === 'AI_INVALID_RESPONSE' && error?.statusCode === 502,
            );
        });
    }

    // Fenced or HR-trailed special configured signature is stripped before inline cleanup (zero duplicate Team VIP)
    for (const wrappedBody of [
        '```\nOpen **Studio**.\n\nTeam *VIP*\n```',
        'Open **Studio**.\n\nTeam *VIP*\n***',
        'Open **Studio**.\n\n**Team *VIP***\n****',
    ]) {
        await withFetch(async () => new Response(JSON.stringify({
            choices: [{ finish_reason: 'stop', message: { content: `[DETECTED_LANGUAGE: English]\n<<<REPLY>>>\n${wrappedBody}` } }],
        })), async () => {
            const res = await sharedWithSpecialSig.execute(input());
            assert.equal(res.polished, 'Open Studio.\n\nTeam *VIP*');
        });
    }

    // Compose mode strips outer fence/HR and subject BEFORE signature check, rejecting subject+signature-only output
    for (const emptyComposeReply of [
        '**Subject:** Account Notice\n\n**Team *VIP***',
        '```\nSubject: Account Notice\n\nTeam *VIP*\n```',
    ]) {
        await withFetch(async () => new Response(JSON.stringify({
            choices: [{
                finish_reason: 'stop',
                message: { content: `[DETECTED_LANGUAGE: English]\n<<<REPLY>>>\n${emptyComposeReply}\n<<<ZH_REVIEW>>>\n主题：账号通知\n\nTeam *VIP*` },
            }],
        })), async () => {
            await assert.rejects(
                sharedWithSpecialSig.execute({ ...input(), email: null, mode: 'compose', targetLanguage: 'English' }),
                error => error?.code === 'AI_INVALID_RESPONSE' && error?.statusCode === 502,
            );
        });
    }
});
