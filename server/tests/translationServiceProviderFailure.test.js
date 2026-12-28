const test = require('node:test');
const assert = require('node:assert/strict');
const service = require('../services/translationService');
const gateway = require('../services/aiProviderGateway');
const { TranslationCache, TokenUsageLog } = require('../models');

async function translateWithFailure(error, calls = []) {
    const previous = { findOne: TranslationCache.findOne, upsert: TranslationCache.upsert, log: TokenUsageLog.create };
    TranslationCache.findOne = async () => null;
    TranslationCache.upsert = async value => value;
    TokenUsageLog.create = async value => value;
    gateway.reset();
    const providers = ['primary', 'fallback'].map(id => ({ id, name: id, baseUrl: id, apiKey: 'fixture-key', isActive: true }));
    service.configureTranslationProvider({
        getAiConfig: () => ({ providers, targetLanguage: 'zh-CN', featureAssignment: {
            translation: { providerId: 'primary', model: 'primary-model', fallbackProviderId: 'fallback', fallbackModel: 'fallback-model' },
        } }),
        resolveBaseUrl: value => value,
        translateWithOpenAICompatible: async () => { throw new Error('Unexpected simple translation'); },
        translateStructureWithOpenAICompatible: async (text, provider) => {
            calls.push('structure:' + provider);
            if (provider === 'primary') throw error;
            return [{ original: text, translated: '已翻译' }];
        },
        translateByParagraphsWithOpenAICompatible: async (text, provider) => {
            calls.push('paragraphs:' + provider);
            return [{ original: text, translated: '已翻译' }];
        },
    });
    try {
        const result = await service.translateEmail({ text: 'Please help me', force: true });
        return { result, calls };
    } finally {
        TranslationCache.findOne = previous.findOne;
        TranslationCache.upsert = previous.upsert;
        TokenUsageLog.create = previous.log;
        gateway.reset();
    }
}

test('structured translation fetch failure goes directly to the configured provider fallback', async () => {
    const failure = new TypeError('fetch failed', {
        cause: Object.assign(new Error('connect timeout'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
    });
    const { result, calls } = await translateWithFailure(failure);
    assert.deepEqual(calls, ['structure:primary', 'structure:fallback']);
    assert.equal(result.usedFallback, true);
    assert.equal(result.providerId, 'fallback');
});

test('structured content parsing failures retain the paragraph translation path', async () => {
    const { result, calls } = await translateWithFailure(service.translationFormatError('Invalid structured JSON response'));
    assert.deepEqual(calls, ['structure:primary', 'paragraphs:primary']);
    assert.equal(result.usedFallback, false);
    assert.equal(result.providerId, 'primary');
});

test('permanent provider and execution failures do not retry another format or provider', async () => {
    for (const failure of [
        Object.assign(new Error('API request failed: 401'), { status: 401 }),
        Object.assign(new Error('certificate expired'), { code: 'CERT_HAS_EXPIRED' }),
        Object.assign(new Error('execution cancelled'), { code: 'AI_EXECUTION_CANCELLED', executionTerminal: true }),
        Object.assign(new Error('fetch failed'), { retryable: false }),
    ]) {
        const calls = [];
        await assert.rejects(() => translateWithFailure(failure, calls), error => error === failure);
        assert.deepEqual(calls, ['structure:primary']);
    }
});

test('空响应标记可回退时自动切换备用模型且不污染主供应商健康状态', async () => {
    const emptyFailure = Object.assign(new Error('Empty response from AI'), {
        retryable: true,
        affectsProviderHealth: false,
    });
    const { result, calls } = await translateWithFailure(emptyFailure);
    assert.deepEqual(calls, ['structure:primary', 'structure:fallback']);
    assert.equal(result.usedFallback, true);
    assert.equal(result.providerId, 'fallback');
});
