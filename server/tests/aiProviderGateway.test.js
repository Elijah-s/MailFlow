const test = require('node:test');
const assert = require('node:assert/strict');

const gatewayModule = require('../services/aiProviderGateway');
const scheduler = require('../services/workloadScheduler');

const gateway = gatewayModule;
const { AiProviderBusyError } = gatewayModule;

async function withEnv(values, fn) {
    const previous = {};
    for (const key of Object.keys(values)) {
        previous[key] = process.env[key];
        if (values[key] === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = String(values[key]);
        }
    }

    try {
        return await fn();
    } finally {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
    }
}

function makeProvider(id) {
    return {
        id,
        name: id,
        apiKey: `key-${id}`,
        isActive: true,
        models: ['model-a', 'model-b'],
    };
}

test('provider errors classify fetch transport causes and preserve permanent failures', () => {
    const { isRetryableProviderError } = gatewayModule;
    for (const code of ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET']) {
        const cause = Object.assign(new Error('transport failure'), { code });
        assert.equal(isRetryableProviderError(new TypeError('fetch failed', { cause })), true, code);
    }
    assert.equal(isRetryableProviderError(new TypeError('fetch failed')), true);
    for (const status of [429, 500, 503]) {
        assert.equal(isRetryableProviderError(Object.assign(new Error('provider response'), { status })), true);
    }
    const cause = Object.assign(new Error('connect timeout'), { code: 'UND_ERR_CONNECT_TIMEOUT' });
    for (const status of [400, 401, 403, 404]) {
        assert.equal(isRetryableProviderError(Object.assign(new TypeError('fetch failed', { cause }), {
            status, retryable: true,
        })), false, String(status));
    }
    for (const message of ['Insufficient Balance', '余额不足', 'invalid_api_key', 'model_not_found']) {
        assert.equal(isRetryableProviderError(new Error(message, { cause })), false, message);
    }
    for (const properties of [{ retryable: false }, { executionTerminal: true }, { code: 'AI_EXECUTION_CANCELLED' }]) {
        assert.equal(isRetryableProviderError(Object.assign(new TypeError('fetch failed', { cause }), properties)), false);
    }
    assert.equal(isRetryableProviderError(new TypeError('fetch failed', {
        cause: Object.assign(new Error('certificate failure'), { code: 'CERT_HAS_EXPIRED' }),
    })), false);
    assert.equal(isRetryableProviderError(new Error('Failed to generate content')), false);
    assert.equal(isRetryableProviderError(null), false);
    const cyclic = new TypeError('fetch failed');
    cyclic.cause = cyclic;
    assert.equal(isRetryableProviderError(cyclic), true);
});

test('gateway uses only the configured fallback after fetch failed', async () => {
    gateway.reset();
    const calls = [];
    const result = await gateway.execute({
        feature: 'translation', lane: 'background_automatic', waitBudgetMs: 0,
        candidates: [
            { provider: makeProvider('primary'), model: 'model-a' },
            { provider: makeProvider('fallback'), model: 'model-b' },
        ],
        run: async ({ provider }) => {
            calls.push(provider.id);
            if (provider.id === 'primary') throw new TypeError('fetch failed', {
                cause: Object.assign(new Error('TLS connect timed out'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
            });
            return { translation: 'translated' };
        },
    });
    assert.deepEqual(calls, ['primary', 'fallback']);
    assert.equal(result.translation, 'translated');
    assert.equal(result.usedFallback, true);
});

test('gateway allows foreground requests up to design capacity when provider capacity allows it', async () => {
    gateway.reset();

    await withEnv({
        AI_PROVIDER_DEFAULT_CONCURRENCY: '40',
        AI_FOREGROUND_GUARANTEE: '30',
        AI_FOREGROUND_CAPACITY: '40',
    }, async () => {
        const provider = makeProvider('primary');
        const runs = Array.from({ length: 30 }, () => gateway.execute({
            feature: 'translation_manual',
            lane: 'customer_foreground',
            candidates: [{ provider, model: 'model-a' }],
            waitBudgetMs: 0,
            run: async () => {
                await new Promise(resolve => setTimeout(resolve, 10));
                return { ok: true };
            },
        }));

        const results = await Promise.all(runs);
        assert.equal(results.length, 30);
        assert.ok(results.every(item => item.ok === true));
    });
});

test('gateway can use configured fallback after retryable primary failure', async () => {
    gateway.reset();

    const primary = makeProvider('primary');
    const fallback = makeProvider('fallback');
    let primaryCalls = 0;
    let fallbackCalls = 0;

    const result = await gateway.execute({
        feature: 'polish',
        lane: 'customer_foreground',
        candidates: [
            { provider: primary, model: 'model-a' },
            { provider: fallback, model: 'model-a' },
        ],
        waitBudgetMs: 0,
        run: async ({ provider }) => {
            if (provider.id === 'primary') {
                primaryCalls += 1;
                throw new Error('rate limit 429');
            }
            fallbackCalls += 1;
            return { ok: true };
        },
    });

    assert.equal(primaryCalls, 1);
    assert.equal(fallbackCalls, 1);
    assert.equal(result.ok, true);
    assert.equal(result.usedFallback, true);
});

test('gateway can use configured fallback for an explicitly retryable invalid model response', async () => {
    gateway.reset();

    const primary = makeProvider('primary');
    const fallback = makeProvider('fallback');
    const calls = [];
    const invalidResponse = new Error('AI returned no usable reply body');
    invalidResponse.code = 'AI_INVALID_RESPONSE';
    invalidResponse.retryable = true;

    const result = await gateway.execute({
        feature: 'smart_polish',
        lane: 'customer_foreground',
        candidates: [
            { provider: primary, model: 'model-a' },
            { provider: fallback, model: 'model-a' },
        ],
        waitBudgetMs: 0,
        run: async ({ provider }) => {
            calls.push(provider.id);
            if (provider.id === 'primary') throw invalidResponse;
            return { polished: 'usable' };
        },
    });

    assert.deepEqual(calls, ['primary', 'fallback']);
    assert.equal(result.polished, 'usable');
    assert.equal(result.usedFallback, true);
});

test('gateway returns busy when foreground wait budget expires', async () => {
    gateway.reset();

    await withEnv({
        AI_PROVIDER_DEFAULT_CONCURRENCY: '1',
        AI_FOREGROUND_GUARANTEE: '1',
        AI_FOREGROUND_CAPACITY: '1',
        AI_PROVIDER_WAIT_POLL_MS: '20',
    }, async () => {
        const provider = makeProvider('primary');

        const first = gateway.execute({
            feature: 'polish',
            lane: 'customer_foreground',
            candidates: [{ provider, model: 'model-a' }],
            waitBudgetMs: 0,
            run: async () => new Promise(resolve => setTimeout(() => resolve({ ok: true }), 80)),
        });

        await assert.rejects(
            () => gateway.execute({
                feature: 'polish',
                lane: 'customer_foreground',
                candidates: [{ provider, model: 'model-a' }],
                waitBudgetMs: 30,
                run: async () => ({ ok: true }),
            }),
            err => {
                assert.equal(err instanceof AiProviderBusyError, true);
                assert.equal(err.code, 'AI_PROVIDER_BUSY');
                return true;
            }
        );

        await first;
    });
});

test('gateway applies cooldown after repeated retryable failures', async () => {
    gateway.reset();

    await withEnv({
        AI_PROVIDER_COOLDOWN_FAILURE_THRESHOLD: '2',
        AI_PROVIDER_COOLDOWN_MS: '1000',
    }, async () => {
        const provider = makeProvider('primary');

        await assert.rejects(
            () => gateway.execute({
                feature: 'chat',
                lane: 'customer_foreground',
                candidates: [{ provider, model: 'model-a' }],
                waitBudgetMs: 0,
                run: async () => {
                    throw new Error('503');
                },
            }),
            /503/
        );

        await assert.rejects(
            () => gateway.execute({
                feature: 'chat',
                lane: 'customer_foreground',
                candidates: [{ provider, model: 'model-a' }],
                waitBudgetMs: 0,
                run: async () => {
                    throw new Error('503');
                },
            }),
            /503/
        );

        await assert.rejects(
            () => gateway.execute({
                feature: 'chat',
                lane: 'customer_foreground',
                candidates: [{ provider, model: 'model-a' }],
                waitBudgetMs: 0,
                run: async () => ({ ok: true }),
            }),
            err => {
                assert.equal(err.code, 'AI_PROVIDER_BUSY');
                assert.equal(err.reason, 'cooldown');
                return true;
            }
        );
    });
});

test('real transport failures still cool down a shared model while its configured fallback succeeds', async () => {
    gateway.reset();
    await withEnv({ AI_PROVIDER_COOLDOWN_FAILURE_THRESHOLD: '2', AI_PROVIDER_COOLDOWN_MS: '1000' }, async () => {
        const provider = makeProvider('shared-transport');
        const calls = [];
        for (let index = 0; index < 2; index++) {
            const result = await gateway.execute({
                feature: 'spam_filter', lane: 'background_automatic', waitBudgetMs: 0,
                candidates: [{ provider, model: 'model-a' }, { provider, model: 'model-b' }],
                run: async ({ model }) => {
                    calls.push(model);
                    if (model === 'model-a') throw new TypeError('fetch failed', {
                        cause: Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }),
                    });
                    return { classified: true };
                },
            });
            assert.equal(result.classified, true);
            assert.equal(result.usedFallback, true);
        }
        assert.deepEqual(calls, ['model-a', 'model-b', 'model-a', 'model-b']);
        assert.equal(gateway.isCoolingDown(provider, 'model-a'), true);
        assert.equal(gateway.isCoolingDown(provider, 'model-b'), false);
        let translated = false;
        await assert.rejects(() => gateway.execute({
            feature: 'translation_manual', lane: 'customer_foreground', waitBudgetMs: 0,
            candidates: [{ provider, model: 'model-a' }],
            run: async () => { translated = true; return { translation: 'fixture' }; },
        }), error => error instanceof AiProviderBusyError && error.reason === 'cooldown');
        assert.equal(translated, false);
    });
});

test('scheduler accepts explicit analytics selection from any active configured provider model', () => {
    const aiConfig = {
        providers: [
            makeProvider('primary'),
            { ...makeProvider('Vrace'), name: 'Vrace', models: ['gemini-3.1-pro', 'model-b'] },
        ],
        featureAssignment: {
            analysis: {
                providerId: 'primary',
                model: 'model-a',
            },
        },
    };

    const allowed = scheduler.resolveAnalyticsCandidates(aiConfig, {
        requestedProviderId: 'Vrace',
        requestedModel: 'gemini-3.1-pro',
    });

    assert.equal(allowed.length, 1);
    assert.equal(allowed[0].provider.id, 'Vrace');
    assert.equal(allowed[0].model, 'gemini-3.1-pro');

    assert.throws(
        () => scheduler.resolveAnalyticsCandidates(aiConfig, {
            requestedProviderId: 'Vrace',
            requestedModel: 'missing-model',
        }),
        /不可用/
    );
});

test('analysis honors assignment, backup and unconfigured provider order', () => {
    const providers = [makeProvider('first'), makeProvider('second'), makeProvider('third')];
    const analysis = { providerId:'third', model:'model-a', fallbackProviderId:'second', fallbackModel:'model-b' };
    const chosen = () => scheduler.resolveAnalyticsCandidates({providers, featureAssignment:{analysis}}).map(c => c.provider.id);
    assert.deepEqual(chosen(), ['third','second']);
    analysis.model = 'stale';
    assert.deepEqual(chosen(), ['second']);
    providers[1].isActive = false;
    assert.deepEqual(chosen(), ['first']);
    assert.equal(scheduler.resolveAnalyticsCandidates({providers})[0].provider.id, 'first');
});

test('manual analysis concurrency limit is global across different providers', async () => {
    gateway.reset();

    await withEnv({
        AI_PROVIDER_DEFAULT_CONCURRENCY: '40',
        AI_MANUAL_ANALYSIS_CONCURRENCY: '1',
    }, async () => {
        const firstProvider = makeProvider('p1');
        const secondProvider = makeProvider('p2');

        const first = gateway.execute({
            feature: 'analytics_report',
            lane: 'manual_analysis',
            candidates: [{ provider: firstProvider, model: 'model-a' }],
            waitBudgetMs: 0,
            run: async () => new Promise(resolve => setTimeout(() => resolve({ ok: true }), 80)),
        });

        await assert.rejects(
            () => gateway.execute({
                feature: 'analytics_report',
                lane: 'manual_analysis',
                candidates: [{ provider: secondProvider, model: 'model-a' }],
                waitBudgetMs: 0,
                run: async () => ({ ok: true }),
            }),
            err => {
                assert.equal(err.code, 'AI_PROVIDER_BUSY');
                assert.equal(err.reason, 'busy');
                return true;
            }
        );

        await first;
    });
});

test('gateway treats provider 500 as retryable and can fail over', async () => {
    gateway.reset();

    const primary = makeProvider('primary');
    const fallback = makeProvider('fallback');

    const result = await gateway.execute({
        feature: 'analytics_report',
        lane: 'manual_analysis',
        candidates: [
            { provider: primary, model: 'model-a' },
            { provider: fallback, model: 'model-a' },
        ],
        waitBudgetMs: 0,
        run: async ({ provider }) => {
            if (provider.id === 'primary') {
                throw new Error('AI API error: 500');
            }
            return { ok: true };
        },
    });

    assert.equal(result.ok, true);
    assert.equal(result.usedFallback, true);
});
