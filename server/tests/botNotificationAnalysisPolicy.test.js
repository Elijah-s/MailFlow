const test = require('node:test');
const assert = require('node:assert/strict');

const { buildAnalysisPolicy } = require('../services/botNotification/analysisPolicy');

function version(overrides = {}) {
    return {
        robotId: '1',
        configVersion: '9',
        threshold: 15,
        analysisTemplate: 'template-a',
        primaryProviderId: 'provider-a',
        primaryModel: 'model-a',
        fallbackProviderId: 'provider-b',
        fallbackModel: 'model-b',
        ...overrides,
    };
}

test('analysis policy hash ignores robot identity, config version, threshold and template', () => {
    const left = buildAnalysisPolicy(version());
    const right = buildAnalysisPolicy(version({
        robotId: '2',
        configVersion: '10',
        threshold: 99,
        analysisTemplate: 'template-b',
    }));

    assert.equal(left.analysisPolicyHash, right.analysisPolicyHash);
    assert.match(left.analysisPolicyHash, /^[0-9a-f]{64}$/);
    assert.equal(Object.hasOwn(left, 'configVersion'), false);
});

test('analysis policy hash changes when a routing or algorithm input changes', () => {
    const base = buildAnalysisPolicy(version());

    assert.notEqual(base.analysisPolicyHash, buildAnalysisPolicy(version({ fallbackProviderId: null, fallbackModel: null })).analysisPolicyHash);
    assert.notEqual(base.analysisPolicyHash, buildAnalysisPolicy(version({ primaryModel: 'model-c' })).analysisPolicyHash);
});

test('analysis policy returns the durable job route fields with null fallback preserved', () => {
    const result = buildAnalysisPolicy(version({ fallbackProviderId: null, fallbackModel: null }));

    assert.deepEqual({
        primaryProviderId: result.primaryProviderId,
        primaryModel: result.primaryModel,
        fallbackProviderId: result.fallbackProviderId,
        fallbackModel: result.fallbackModel,
        promptVersion: result.promptVersion,
        schemaVersion: result.schemaVersion,
    }, {
        primaryProviderId: 'provider-a',
        primaryModel: 'model-a',
        fallbackProviderId: null,
        fallbackModel: null,
        promptVersion: 'bot-analysis-v1',
        schemaVersion: 'bot-analysis-json-v1',
    });
});

test('analysis policy rejects incomplete primary or fallback routes', () => {
    assert.throws(
        () => buildAnalysisPolicy(version({ primaryProviderId: '', primaryModel: 'model-a' })),
        error => error.code === 'BOT_NOTIFICATION_ANALYSIS_MODEL_REQUIRED',
    );
    assert.throws(
        () => buildAnalysisPolicy(version({ fallbackProviderId: 'provider-b', fallbackModel: null })),
        error => error.code === 'BOT_NOTIFICATION_ANALYSIS_FALLBACK_INVALID',
    );
});

test('analysis policy refuses unsupported historical prompt, schema or algorithm versions', () => {
    for (const overrides of [
        { promptVersion: 'bot-analysis-v0' },
        { schemaVersion: 'bot-analysis-json-v0' },
        { analysisAlgorithmVersion: 'legacy-map-reduce/v0' },
        { algorithmVersion: 'legacy-map-reduce/v0' },
    ]) {
        assert.throws(
            () => buildAnalysisPolicy(version(overrides)),
            error => error.code === 'BOT_NOTIFICATION_ANALYSIS_POLICY_VERSION_UNSUPPORTED',
        );
    }
});
