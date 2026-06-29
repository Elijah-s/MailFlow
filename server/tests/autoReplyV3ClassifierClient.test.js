const test = require('node:test');
const assert = require('node:assert/strict');

const aiClassifierClient = require('../services/autoReplyV3/aiClassifierClient');

const baseConfig = {
    providers: [
        {
            id: 'openai-compatible',
            name: 'OpenAI Compatible',
            isActive: true,
            apiKey: 'sk-test',
            baseUrl: 'https://llm.example.com/v1',
        },
    ],
    featureAssignment: {
        autoReplyV3: { providerId: 'openai-compatible', model: 'gpt-test' },
    },
};

function createResponse({ ok = true, status = 200, payload }) {
    return {
        ok,
        status,
        async json() {
            return payload;
        },
    };
}

test('AutoReply v3 AI classifier returns parsed OpenAI-compatible JSON', async () => {
    const safeUrls = [];
    const calls = [];
    const result = await aiClassifierClient.classify({ id: 1, subject: 'Refund', body: 'I need help.' }, {
        aiConfig: baseConfig,
        categories: [{ name: 'account_refund', isActive: true }],
        allowedHandlingStatuses: ['pending_verification'],
        assertSafeHttpUrl: async url => safeUrls.push(url),
        buildChatCompletionsEndpoint: baseUrl => `${baseUrl}/chat/completions`,
        fetchWithTimeout: async (url, options, timeoutMs) => {
            calls.push({ url, options, timeoutMs });
            return createResponse({
                payload: {
                    choices: [{
                        message: {
                            content: JSON.stringify({
                                categorySuggestion: 'account_refund',
                                handlingStatusSuggestion: 'pending_verification',
                                scenario: 'refund_request',
                                riskLevel: 'medium',
                                confidence: 0.82,
                                reasonCodes: ['refund_detected'],
                            }),
                        },
                    }],
                    usage: { total_tokens: 123 },
                },
            });
        },
    });

    assert.equal(result.categorySuggestion, 'account_refund');
    assert.equal(result.model, 'gpt-test');
    assert.equal(result.providerId, 'openai-compatible');
    assert.equal(result.usage.total_tokens, 123);
    assert.deepEqual(safeUrls, ['https://llm.example.com/v1/chat/completions']);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].timeoutMs, 45000);
});

test('AutoReply v3 AI classifier reports missing config without calling provider', async () => {
    let called = false;
    const result = await aiClassifierClient.classify({ id: 1 }, {
        aiConfig: { providers: [], featureAssignment: {} },
        fetchWithTimeout: async () => {
            called = true;
        },
    });

    assert.equal(called, false);
    assert.deepEqual(result.reasonCodes, ['classifier_not_configured']);
});

test('AutoReply v3 AI classifier rejects disabled or masked providers', async () => {
    const disabled = await aiClassifierClient.classify({ id: 1 }, {
        aiConfig: {
            providers: [{ ...baseConfig.providers[0], isActive: false }],
            featureAssignment: baseConfig.featureAssignment,
        },
    });
    assert.deepEqual(disabled.reasonCodes, ['classifier_provider_disabled']);

    const masked = await aiClassifierClient.classify({ id: 1 }, {
        aiConfig: {
            providers: [{ ...baseConfig.providers[0], apiKey: '***test' }],
            featureAssignment: baseConfig.featureAssignment,
        },
    });
    assert.deepEqual(masked.reasonCodes, ['classifier_api_key_unavailable']);
});

test('AutoReply v3 AI classifier rejects unsafe provider URL before fetch', async () => {
    let called = false;
    const result = await aiClassifierClient.classify({ id: 1 }, {
        aiConfig: baseConfig,
        assertSafeHttpUrl: async () => {
            throw new Error('Resolved IP is not allowed');
        },
        fetchWithTimeout: async () => {
            called = true;
        },
    });

    assert.equal(called, false);
    assert.deepEqual(result.reasonCodes, ['classifier_unsafe_provider_url']);
    assert.equal(result.error, 'Resolved IP is not allowed');
});

test('AutoReply v3 AI classifier converts invalid JSON into manual-required reason', async () => {
    const result = await aiClassifierClient.classify({ id: 1 }, {
        aiConfig: baseConfig,
        assertSafeHttpUrl: async () => {},
        fetchWithTimeout: async () => createResponse({
            payload: { choices: [{ message: { content: 'not-json' } }] },
        }),
    });

    assert.deepEqual(result.reasonCodes, ['classifier_invalid_json']);
    assert.match(result.error, /JSON/);
});

test('AutoReply v3 AI classifier converts HTTP errors into manual-required reason', async () => {
    const result = await aiClassifierClient.classify({ id: 1 }, {
        aiConfig: baseConfig,
        assertSafeHttpUrl: async () => {},
        fetchWithTimeout: async () => createResponse({ ok: false, status: 502, payload: {} }),
    });

    assert.deepEqual(result.reasonCodes, ['classifier_http_error']);
    assert.equal(result.status, 502);
});
