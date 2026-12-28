'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSmartPolishService } = require('../services/smartPolishService');
test('background polish reloads authoritative email/account, uses knowledge candidates, Chinese language and configured signature', async () => {
    const requests = [], usage = [], scheduling = [];
    const provider = { id: 'fake', apiKey: 'synthetic', baseUrl: 'https://1.1.1.1', models: ['fake'] };
    const previous = global.fetch;
    global.fetch = async (url, request) => {
        requests.push(JSON.parse(request.body));
        return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '[DETECTED_LANGUAGE: Chinese]\n<<<REPLY>>>\n请打开 **Studio (工作室) ** 创作页面。\n\nOld Team\n<<<ZH_REVIEW>>>\n请打开 **Studio (工作室) ** 创作页面。\n\nOld Team' } }] }));
    };
    let reloads = 0;
    try {
        const service = createSmartPolishService({ getAiConfig: () => ({}), models: { MailAccount: {}, Email: { findByPk: async () => ({ id: 1, accountId: 3, from: 'real@example.invalid', body: '如何创作？', MailAccount: { id: 3, removedAt: null } }) } },
            reloadAccount: async id => { reloads++; assert.equal(id, 3); return { signature: { effectiveName: 'Fixture Team', configuredName: 'Fixture Team', legacyName: 'Old Team' } }; },
            recordUsage: async entry => usage.push(entry), scheduler: {
                resolveConfiguredFeatureCandidates: (config, feature, options) => { assert.equal(feature, 'replySuggestion'); assert.deepEqual(options.fallbackFeatureKeys, []); assert.equal(options.allowActiveFallback, false); return [{ provider, model: 'fake' }]; },
                runFeature: async (feature, options) => { scheduling.push([feature, options.disabledMode]); return options.run({ provider, model: 'fake' }); },
            } });
        const result = await service.polishForEmail({ email: { id: 1, accountId: 999, from: 'untrusted', body: 'untrusted' }, text: '请打开创作页面' });
        assert.equal(reloads, 1); assert.deepEqual(scheduling, [['reply_suggestion', 'defer']]); assert.equal(usage[0].feature, 'reply_suggestion');
        assert.equal(result.polished, '请打开 Studio (工作室) 创作页面。\n\nFixture Team');
        assert.equal(result.polishedChinese, '请打开 Studio (工作室) 创作页面。\n\nFixture Team');
        assert.match(requests[0].messages[0].content, /including Chinese/);
        assert.match(requests[0].messages[0].content, /real@example.invalid/); assert.doesNotMatch(requests[0].messages[0].content, /untrusted'/);
    } finally { global.fetch = previous; }
});

test('background polish refuses to borrow another model when the AI 建议回复 slot is empty', async () => {
    const { createSmartPolishService } = require('../services/smartPolishService');
    const service = createSmartPolishService({ getAiConfig: () => ({ providers: [{ id: 'p', models: ['m'] }], featureAssignment: { knowledge: { providerId: 'p' } } }),
        reloadAccount: async () => ({ account: {}, signature: {} }),
        models: { Email: { findByPk: async () => ({ id: 1, accountId: 1, body: 'hi', MailAccount: { removedAt: null, isActive: true } }) }, MailAccount: {} } });
    await assert.rejects(service.polishForEmail({ email: { id: 1 }, text: '你好' }), /未配置 AI 建议回复模型/);
});
