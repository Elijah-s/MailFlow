'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const gateway = require('../services/aiProviderGateway');
const scheduler = require('../services/workloadScheduler');
const candidates = ['primary', 'fallback'].map(id => ({ provider: { id, apiKey: 'synthetic', models: ['fixture'], workloadConcurrency: 1 }, model: 'fixture' }));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const tick = () => new Promise(resolve => setImmediate(resolve));

for (const enabled of [true, false]) {
    test(`scheduler ${enabled ? 'enabled' : 'disabled'} propagates cancellation, joins worker and never retries`, async () => {
        const previous = process.env.AI_PROVIDER_GATEWAY_ENABLED;
        process.env.AI_PROVIDER_GATEWAY_ENABLED = String(enabled);
        gateway.reset();
        const started = deferred(), join = deferred(), controller = new AbortController();
        let calls = 0, settled = false;
        try {
            const work = scheduler.runFeature('smart_polish', { candidates, signal: controller.signal,
                deadline: Date.now() + 2000, run: async ({ signal }) => {
                    calls++; started.resolve();
                    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
                    await join.promise;
                    throw signal.reason;
                } });
            const rejected = assert.rejects(work, failure => failure.code === 'KNOWLEDGE_FORBIDDEN');
            rejected.then(() => { settled = true; });
            await started.promise;
            controller.abort(Object.assign(new Error('permission lost'), { code: 'KNOWLEDGE_FORBIDDEN', retryable: true }));
            await tick();
            assert.equal(settled, false);
            if (enabled) assert.equal(gateway.getGlobalCounts().total, 1);
            assert.equal(calls, 1);
            assert.equal(gateway.cooldowns.size, 0); assert.equal(gateway.failures.size, 0);
            join.resolve(); await rejected;
            assert.equal(gateway.getGlobalCounts().total, 0);
        } finally {
            join.resolve();
            previous === undefined ? delete process.env.AI_PROVIDER_GATEWAY_ENABLED : process.env.AI_PROVIDER_GATEWAY_ENABLED = previous;
            gateway.reset();
        }
    });
}

test('gateway aborts a queued waiter without acquiring or recording provider failure', async () => {
    gateway.reset();
    const token = gateway.tryAcquire({ lane: 'customer_foreground', ...candidates[0] });
    const controller = new AbortController(); let calls = 0;
    const work = gateway.execute({ feature: 'smart_polish', lane: 'customer_foreground', candidates: [candidates[0]],
        waitBudgetMs: 2000, signal: controller.signal, run: async () => { calls++; } });
    controller.abort();
    await assert.rejects(work, failure => failure.code === 'AI_EXECUTION_CANCELLED');
    assert.equal(calls, 0); assert.equal(gateway.getGlobalCounts().total, 1);
    gateway.release(token); assert.equal(gateway.failures.size, 0);
});

test('absolute deadline spans fallback and suppresses cooldown even after worker returns late', async () => {
    gateway.reset(); const calls = [], deadlines = [];
    const deadline = Date.now() + 60;
    await assert.rejects(gateway.execute({ feature: 'smart_polish', lane: 'customer_foreground', candidates, deadline,
        run: async ({ provider, signal, deadline: received }) => {
            calls.push(provider.id); deadlines.push(received);
            if (provider.id === 'primary') throw Object.assign(new Error('503'), { retryable: true });
            await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
            return { polished: 'late' };
        } }), failure => failure.code === 'AI_EXECUTION_DEADLINE');
    assert.deepEqual(calls, ['primary', 'fallback']); assert.deepEqual(deadlines, [deadline, deadline]);
    assert.equal(gateway.failures.has('fallback::fixture'), false); assert.equal(gateway.cooldowns.size, 0);
    assert.equal(gateway.getGlobalCounts().total, 0);
});

test('expired admission has no worker and execution errors are nonretryable regardless of message', async () => {
    let calls = 0;
    await assert.rejects(scheduler.runFeature('smart_polish', { candidates, deadline: Date.now() - 1,
        run: async () => { calls++; } }), failure => failure.code === 'AI_EXECUTION_DEADLINE');
    assert.equal(calls, 0);
    assert.equal(gateway.isRetryableProviderError({ code: 'AI_EXECUTION_CANCELLED', retryable: true, message: 'timeout 503' }), false);
});

test('native AbortError numeric DOM code is normalized to the stable nonretryable execution code', () => {
    const controller = new AbortController(); controller.abort();
    const control = gateway.createExecutionControl({ signal: controller.signal });
    try {
        assert.throws(() => control.check(), { code: 'AI_EXECUTION_CANCELLED', executionTerminal: true, retryable: false });
    } finally { control.dispose(); }
});

test('disabled deferred lane still honors a pre-aborted signal and leaves legacy no-signal behavior intact', async () => {
    const previous = process.env.AI_PROVIDER_GATEWAY_ENABLED;
    process.env.AI_PROVIDER_GATEWAY_ENABLED = 'false';
    try {
        const controller = new AbortController(); controller.abort();
        await assert.rejects(scheduler.runFeature('smart_polish', { candidates, signal: controller.signal,
            disabledMode: 'defer', run: async () => { throw new Error('must not execute'); } }), { code: 'AI_EXECUTION_CANCELLED' });
        await assert.rejects(scheduler.runFeature('smart_polish', { candidates, disabledMode: 'defer', run: async () => {} }), { code: 'AI_PROVIDER_BUSY' });
        let calls = 0;
        const result = await scheduler.runFeature('smart_polish', { candidates, run: async () => { calls++; return 'legacy'; } });
        assert.equal(result, 'legacy'); assert.equal(calls, 1);
    } finally { previous === undefined ? delete process.env.AI_PROVIDER_GATEWAY_ENABLED : process.env.AI_PROVIDER_GATEWAY_ENABLED = previous; }
});
