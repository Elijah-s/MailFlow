const test = require('node:test');
const assert = require('node:assert/strict');

const aiRoutes = require('../routes/ai');

test('retired config sections are ignored by reads and writes, while stored values are preserved', () => {
    const stored = {
        kbVaultPath: '/historical-vault',
        kbAutoTrigger: true,
        kbMaxChars: 1000,
        featureAssignment: {
            draftReply: { providerId: 'retired-provider', model: 'retired-model' },
            translation: { providerId: 'current-provider', model: 'current-model' },
        },
    };
    const visible = aiRoutes._internal.normalizeConfig(stored);
    assert.equal(visible.kbVaultPath, undefined);
    assert.equal(visible.kbAutoTrigger, undefined);
    assert.equal(visible.kbMaxChars, undefined);
    assert.equal(visible.featureAssignment.draftReply, undefined);
    assert.equal(visible.featureAssignment.replySuggestion.providerId, '');
    const saved = aiRoutes._internal.mergeStoredConfig({
        ...visible, kbVaultPath: '/injected',
        featureAssignment: { ...visible.featureAssignment,
            draftReply: { providerId: 'injected' },
            translation: { providerId: 'updated-provider', model: 'updated-model' },
        },
    }, stored);
    assert.equal(saved.kbVaultPath, stored.kbVaultPath);
    assert.equal(saved.kbAutoTrigger, true);
    assert.deepEqual(saved.featureAssignment.draftReply, stored.featureAssignment.draftReply);
    assert.equal(saved.featureAssignment.translation.providerId, 'updated-provider');
    assert.equal(aiRoutes._internal.normalizeConfig(saved).featureAssignment.draftReply, undefined);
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

test('AI config persists the knowledge assignment and defaults it to blank', () => {
    const blank = aiRoutes._internal.normalizeConfig({});
    assert.equal(blank.featureAssignment.knowledge.providerId, '');

    const config = aiRoutes._internal.normalizeConfig({
        featureAssignment: { knowledge: { providerId: 'kb-provider', model: 'kb-model', fallbackProviderId: 'fb', fallbackModel: 'fb-model' } },
    });
    assert.deepEqual(config.featureAssignment.knowledge, {
        providerId: 'kb-provider', model: 'kb-model', fallbackProviderId: 'fb', fallbackModel: 'fb-model',
    });
});

test('AI config round-trips the light suggestion assignment through save and load', () => {
    const blank = aiRoutes._internal.normalizeConfig({});
    assert.deepEqual(blank.featureAssignment.replySuggestionLight,
        { providerId: '', model: '', fallbackProviderId: '', fallbackModel: '' });

    const light = { providerId: 'light-provider', model: 'light-model', fallbackProviderId: 'light-fb', fallbackModel: 'light-fb-model' };
    const saved = aiRoutes._internal.mergeStoredConfig({
        featureAssignment: { replySuggestionLight: light },
    }, {});
    const loaded = aiRoutes._internal.normalizeConfig(saved);
    assert.deepEqual(loaded.featureAssignment.replySuggestionLight, light);
    assert.equal(loaded.featureAssignment.replySuggestion.providerId, '');
});

test('saving AI config keeps the custom report prompts stored on disk, not the stale in-memory copy', () => {
    const stale = { providers: [{ id: 'p1' }], customPrompts: { 1: 'OLD ALPHA PROMPT' } };
    const next = aiRoutes._internal.withStoredCustomPrompts(stale, { customPrompts: {} });
    assert.deepEqual(next.customPrompts, {});
    assert.deepEqual(next.providers, [{ id: 'p1' }]);
    assert.deepEqual(aiRoutes._internal.withStoredCustomPrompts(stale, { customPrompts: { 3: 'GAMMA' } }).customPrompts, { 3: 'GAMMA' });
});
