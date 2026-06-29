const test = require('node:test');
const assert = require('node:assert/strict');

const aiRoutes = require('../routes/ai');

test('AI config normalizes AutoReply v3 feature assignment with draftReply fallback', () => {
    const config = aiRoutes._internal.normalizeConfig({
        featureAssignment: {
            draftReply: { providerId: 'legacy-provider', model: 'legacy-model' },
            translation: { providerId: 'translation-provider', model: 'translation-model' },
        },
    });

    assert.equal(config.featureAssignment.autoReplyV3.providerId, 'legacy-provider');
    assert.equal(config.featureAssignment.autoReplyV3.model, 'legacy-model');
    assert.equal(config.featureAssignment.draftReply.providerId, 'legacy-provider');
    assert.equal(config.featureAssignment.translation.providerId, 'translation-provider');
});

test('AI config prefers explicit AutoReply v3 assignment over legacy draftReply', () => {
    const config = aiRoutes._internal.normalizeConfig({
        featureAssignment: {
            autoReplyV3: { providerId: 'v3-provider', model: 'v3-model' },
            draftReply: { providerId: 'legacy-provider', model: 'legacy-model' },
        },
    });

    assert.equal(config.featureAssignment.autoReplyV3.providerId, 'v3-provider');
    assert.equal(config.featureAssignment.autoReplyV3.model, 'v3-model');
    assert.equal(config.featureAssignment.draftReply.providerId, 'legacy-provider');
});

test('AI config preserves explicit thread summary assignment', () => {
    const config = aiRoutes._internal.normalizeConfig({
        featureAssignment: {
            translation: { providerId: 'translation-provider', model: 'translation-model' },
            threadSummary: { providerId: 'summary-provider', model: 'summary-model' },
        },
    });

    assert.equal(config.featureAssignment.threadSummary.providerId, 'summary-provider');
    assert.equal(config.featureAssignment.threadSummary.model, 'summary-model');
    assert.equal(config.featureAssignment.translation.providerId, 'translation-provider');
});

test('AI config defaults thread summary assignment without copying translation', () => {
    const config = aiRoutes._internal.normalizeConfig({
        featureAssignment: {
            translation: { providerId: 'translation-provider', model: 'translation-model' },
        },
    });

    assert.equal(config.featureAssignment.threadSummary.providerId, '');
    assert.equal(config.featureAssignment.threadSummary.model, '');
    assert.equal(config.featureAssignment.threadSummary.fallbackProviderId, '');
    assert.equal(config.featureAssignment.threadSummary.fallbackModel, '');
});
