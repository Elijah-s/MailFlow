const test = require('node:test');
const assert = require('node:assert/strict');

const aiRoutes = require('../routes/ai');
const workloadScheduler = require('../services/workloadScheduler');
const {
    _internal: {
        generateAnalysisAiResponse,
    },
} = require('../routes/analytics');
const {
    _internal: {
        tryAnalyzeWithProvider,
    },
} = require('../services/spamFilter');
const {
    _internal: {
        callSummaryModel,
    },
} = require('../services/threadSummary');

test('AI fetchWithTimeout rejects unsafe provider endpoints before fetch', async () => {
    const originalFetch = global.fetch;
    let called = false;
    global.fetch = async () => {
        called = true;
        return { ok: true };
    };

    try {
        await assert.rejects(
            () => aiRoutes.fetchWithTimeout('https://127.0.0.1/v1/chat/completions', {}, 1000),
            /Target IP is not allowed/,
        );
        assert.equal(called, false);
    } finally {
        global.fetch = originalFetch;
    }
});

test('analytics report rejects unsafe provider endpoints before fetch', async () => {
    const originalFetch = global.fetch;
    let called = false;
    global.fetch = async () => {
        called = true;
        return { ok: true };
    };

    try {
        const response = await generateAnalysisAiResponse({
            candidates: [{
                provider: {
                    id: 'unsafe',
                    apiKey: 'k',
                    baseUrl: 'https://127.0.0.1',
                    models: ['m1'],
                },
                model: 'm1',
            }],
            aiPrompt: 'prompt',
            accountLabel: 'ACCOUNT_A',
            periodLabel: '06.01-06.07',
            currentTotal: 1,
            previousTotal: 1,
            changeRateStr: '0.00%',
            categoryList: [],
            reportSnapshot: {},
            snapshotMeta: {},
            runFeature: async (_feature, { candidates, run }) => run(candidates[0]),
        });

        assert.equal(response.aiGenerated, false);
        assert.match(response.error, /Target IP is not allowed/);
        assert.equal(called, false);
    } finally {
        global.fetch = originalFetch;
    }
});

test('spam filter rejects unsafe provider endpoints before fetch', async () => {
    const originalFetch = global.fetch;
    let called = false;
    global.fetch = async () => {
        called = true;
        return { ok: true };
    };

    try {
        await assert.rejects(
            () => tryAnalyzeWithProvider(
                {
                    id: 1,
                    from: 'user@example.com',
                    subject: 'Need help',
                    body: 'I need support with my subscription.',
                },
                {
                    id: 'unsafe',
                    name: 'Unsafe',
                    apiKey: 'k',
                    baseUrl: 'https://127.0.0.1',
                },
                'm1',
            ),
            /Target IP is not allowed/,
        );
        assert.equal(called, false);
    } finally {
        global.fetch = originalFetch;
    }
});

test('thread summary rejects unsafe provider endpoints before fetch', async () => {
    const originalFetch = global.fetch;
    const originalGetAiConfig = aiRoutes.getAiConfig;
    const originalResolveCandidates = workloadScheduler.resolveConfiguredFeatureCandidates;
    const originalRunFeature = workloadScheduler.runFeature;
    let called = false;

    global.fetch = async () => {
        called = true;
        return { ok: true };
    };
    aiRoutes.getAiConfig = () => ({
        providers: [{
            id: 'unsafe',
            name: 'Unsafe',
            apiKey: 'k',
            baseUrl: 'https://127.0.0.1',
            models: ['m1'],
            isActive: true,
        }],
        featureAssignment: {
            threadSummary: { providerId: 'unsafe', model: 'm1' },
        },
    });
    workloadScheduler.resolveConfiguredFeatureCandidates = config => ([
        { provider: config.providers[0], model: 'm1' },
    ]);
    workloadScheduler.runFeature = async (_feature, { candidates, run }) => run(candidates[0]);

    try {
        await assert.rejects(
            () => callSummaryModel([
                {
                    id: 1,
                    direction: 'incoming',
                    receivedAt: '2026-06-01T00:00:00.000Z',
                    from: 'user@example.com',
                    to: 'support@example.com',
                    subject: 'Need help',
                    text: 'I need support with my subscription.',
                },
            ], 1),
            /Target IP is not allowed/,
        );
        assert.equal(called, false);
    } finally {
        global.fetch = originalFetch;
        aiRoutes.getAiConfig = originalGetAiConfig;
        workloadScheduler.resolveConfiguredFeatureCandidates = originalResolveCandidates;
        workloadScheduler.runFeature = originalRunFeature;
    }
});
