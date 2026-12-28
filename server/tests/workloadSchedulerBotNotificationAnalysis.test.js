const test = require('node:test');
const assert = require('node:assert/strict');

const scheduler = require('../services/workloadScheduler');

async function withEnv(values, callback) {
    const previous = {};
    for (const [key, value] of Object.entries(values)) {
        previous[key] = process.env[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = String(value);
    }
    try {
        return await callback();
    } finally {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
}

test('bot notification analysis is a deferred background workload with no foreground wait budget', () => {
    assert.deepEqual(scheduler.FEATURE_RUNTIME.bot_notification_analysis, {
        lane: 'background_automatic',
        waitBudgetMs: 0,
        flag: 'AI_GATEWAY_BOT_NOTIFICATION_ANALYSIS_ENABLED',
        deferred: true,
    });
});

test('disabled bot analysis uses recognizable deferred busy semantics and never direct-runs', async () => {
    await withEnv({
        AI_PROVIDER_GATEWAY_ENABLED: '0',
        AI_GATEWAY_BOT_NOTIFICATION_ANALYSIS_ENABLED: '1',
    }, async () => {
        let directRunCalls = 0;
        await assert.rejects(() => scheduler.runFeature('bot_notification_analysis', {
            candidates: [{ provider: { id: 'primary' }, model: 'analysis-model' }],
            disabledMode: 'defer',
            run: async () => {
                directRunCalls += 1;
                return { shouldNotRun: true };
            },
        }), error => {
            assert.equal(scheduler.isBusyError(error), true);
            assert.equal(error.code, 'AI_PROVIDER_BUSY');
            assert.equal(error.deferred, true);
            assert.equal(error.disabled, true);
            assert.equal(error.reason, 'disabled');
            return true;
        });
        assert.equal(directRunCalls, 0);
    });
});

test('disabledMode remains backward compatible for existing direct-run callers', async () => {
    await withEnv({
        AI_PROVIDER_GATEWAY_ENABLED: '0',
        AI_GATEWAY_BOT_NOTIFICATION_ANALYSIS_ENABLED: '1',
    }, async () => {
        const result = await scheduler.runFeature('bot_notification_analysis', {
            candidates: [{ provider: { id: 'primary' }, model: 'analysis-model' }],
            run: async ({ provider, model }) => ({ provider: provider.id, model }),
        });
        assert.deepEqual(result, { provider: 'primary', model: 'analysis-model' });
    });
});
