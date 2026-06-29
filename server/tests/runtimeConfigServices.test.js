const test = require('node:test');
const assert = require('node:assert/strict');

const { normalizeAnnouncement } = require('../services/announcementConfig');
const { normalizeAnalyticsAiConfig } = require('../services/analyticsPromptConfig');

test('normalizeAnnouncement keeps announcement shape bounded', () => {
    const value = normalizeAnnouncement({
        enabled: 'yes',
        title: 123,
        popupRule: 'once',
        sections: 'bad',
        updatedAt: '2026-05-26T00:00:00.000Z',
    });

    assert.deepEqual(value, {
        enabled: false,
        title: '',
        popupRule: 'once',
        startDate: undefined,
        endDate: undefined,
        sections: [],
        updatedAt: '2026-05-26T00:00:00.000Z',
    });
});

test('normalizeAnalyticsAiConfig preserves existing config while normalizing customPrompts', () => {
    const value = normalizeAnalyticsAiConfig({
        providers: [{ id: 'openai' }],
        featureAssignment: null,
        customPrompts: null,
        targetLanguage: 'zh-CN',
    });

    assert.deepEqual(value, {
        providers: [{ id: 'openai' }],
        featureAssignment: {},
        customPrompts: {},
        targetLanguage: 'zh-CN',
    });
});
