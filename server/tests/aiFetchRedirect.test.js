const test = require('node:test');
const assert = require('node:assert/strict');

const { fetchWithTimeout } = require('../routes/ai/shared');
const {
    AnalysisProviderAdapter,
} = require('../services/botNotification/analysisProviderAdapter');

async function redirectProvider(t) {
    const requests = [];
    // Keep native Fetch's redirect implementation; replace only its transport.
    // A 302 response must reach Fetch, not a pre-fabricated rejection from fetch().
    const dispatcher = {
        dispatch(options, handler) {
            requests.push(options.path);
            handler.onConnect(() => {});
            if (options.path === '/target') {
                handler.onHeaders(200, [Buffer.from('content-type'), Buffer.from('application/json')], () => {}, 'OK');
                handler.onData(Buffer.from(JSON.stringify({ choices: [{ message: { content: 'unexpected success' } }] })));
            } else {
                handler.onHeaders(302, [Buffer.from('location'), Buffer.from('/target')], () => {}, 'Found');
            }
            handler.onComplete([]);
            return true;
        },
    };
    const nativeFetch = global.fetch;
    t.mock.method(global, 'fetch', (url, options) => nativeFetch(url, { ...options, dispatcher }));
    return { baseUrl: 'https://1.1.1.1', requests };
}

test('AI fetchWithTimeout rejects an actual redirect response with a provider error', async t => {
    const { baseUrl, requests } = await redirectProvider(t);
    await assert.rejects(
        fetchWithTimeout(`${baseUrl}/start`, { redirect: 'follow' }, 1000),
        error => error.code === 'AI_PROVIDER_REDIRECT' && /重定向/.test(error.message),
    );
    assert.deepEqual(requests, ['/start']);
});

test('bot analysis provider rejects an actual redirect response with a provider error', async t => {
    const { baseUrl, requests } = await redirectProvider(t);
    const adapter = new AnalysisProviderAdapter();

    await assert.rejects(
        () => adapter.complete({
            candidate: {
                provider: { id: 'fixture', apiKey: 'test-key', baseUrl },
                model: 'fixture-model',
            },
            messages: [{ role: 'user', content: 'Analyze this thread' }],
        }),
        error => error.code === 'BOT_ANALYSIS_PROVIDER_REDIRECT'
            && /redirect/.test(error.message),
    );
    assert.deepEqual(requests, ['/v1/chat/completions']);
});

for (const [moduleName, routePath] of [['chat', '/chat/stream'], ['polish', '/polish']]) {
    test(`${routePath} reports a real provider redirect through its response path`, async t => {
        const { baseUrl, requests } = await redirectProvider(t);
        const config = require('../routes/ai/config');
        t.mock.method(config, 'getAiConfig', () => ({}));
        const scheduler = require('../services/workloadScheduler');
        const candidate = {
            provider: { id: 'fixture', apiKey: 'test-key', baseUrl }, model: 'fixture-model',
        };
        t.mock.method(scheduler, 'resolveChatCandidates', () => [candidate]);
        t.mock.method(scheduler, 'resolveConfiguredFeatureCandidates', () => [candidate]);
        t.mock.method(scheduler, 'runFeature', (_feature, { run }) => run(candidate));
        t.mock.method(console, 'error', () => {});
        const router = require(`../routes/ai/${moduleName}`);
        const handler = router.stack.find(layer => layer.route?.path === routePath).route.stack.at(-1).handle;
        const response = {
            statusCode: 200, chunks: [], ended: false,
            setHeader() {},
            status(code) { this.statusCode = code; return this; },
            json(value) { this.payload = value; return this; },
            write(chunk) { this.chunks.push(chunk); },
            end() { this.ended = true; },
        };
        await handler({ body: { text: 'Polish this', messages: [{ role: 'user', content: 'Hello' }], enableTools: false } }, response);
        if (moduleName === 'chat') {
            assert.equal(response.ended, true);
            assert.match(response.chunks.join(''), /event: error\ndata: .*重定向/);
        } else {
            assert.equal(response.statusCode, 500);
            assert.match(response.payload.error, /重定向/);
        }
        assert.deepEqual(requests, ['/v1/chat/completions']);
    });
}
