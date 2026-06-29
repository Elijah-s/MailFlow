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

test('scheduler falls back to Vrace analytics default when configured model is stale', () => {
    const aiConfig = {
        providers: [
            { ...makeProvider('cliproxy'), name: 'CliProxyApi', models: ['gemini-3.1-pro-high'] },
            { ...makeProvider('vrace-id'), name: 'Vrace', models: ['gemini-3.1-pro', 'gemini-3-flash'] },
        ],
        featureAssignment: {
            analysis: {
                providerId: 'cliproxy',
                model: 'gemini-3-pro-preview',
            },
        },
    };

    const candidates = scheduler.resolveAnalyticsCandidates(aiConfig, {});

    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].provider.name, 'Vrace');
    assert.equal(candidates[0].model, 'gemini-3.1-pro');
});

test('scheduler prefers Vrace as analytics default even when another configured model is valid', () => {
    const aiConfig = {
        providers: [
            { ...makeProvider('cliproxy'), name: 'CliProxyApi', models: ['gemini-3.1-pro-high'] },
            { ...makeProvider('vrace-id'), name: 'Vrace', models: ['gemini-3.1-pro', 'gemini-3-flash'] },
        ],
        featureAssignment: {
            analysis: {
                providerId: 'cliproxy',
                model: 'gemini-3.1-pro-high',
            },
        },
    };

    const candidates = scheduler.resolveAnalyticsCandidates(aiConfig, {});

    assert.equal(candidates[0].provider.name, 'Vrace');
    assert.equal(candidates[0].model, 'gemini-3.1-pro');
    assert.equal(candidates[1].provider.name, 'CliProxyApi');
    assert.equal(candidates[1].model, 'gemini-3.1-pro-high');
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
