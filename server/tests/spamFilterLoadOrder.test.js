/**
 * Regression: loading the AI routes before spamFilter (the production boot order) must not
 * leave spamFilter with a half-initialised route module. On 2026-11-06 a top-level require in
 * routes/ai/other.js made buildChatCompletionsEndpoint undefined, so every spam analysis failed.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

// Run in a fresh process for each order so neither can reuse cached exports.
async function verifyLoadOrder(servicesFirst) {
    const assert = require('node:assert/strict');
    const warnings = [];
    process.on('warning', warning => {
        if (/circular/i.test(warning.message)) warnings.push(warning.message);
    });
    const repository = require('../services/runtimeConfigRepository');
    let stored = { targetLanguage: 'zh-CN', customPrompts: { 3: 'initial' } };
    let failWrite = false;
    repository.readJsonConfig = (_, { normalize } = {}) => ({ value: normalize ? normalize(stored) : stored });
    repository.writeJsonConfig = (_, next) => {
        if (failWrite) throw new Error('Simulated write failure');
        stored = next;
    };

    const translation = require('../services/translationService');
    const configure = translation.configureTranslationProvider;
    let translationClient;
    translation.configureTranslationProvider = client => {
        translationClient = client;
        configure(client);
    };

    if (!servicesFirst) require('../routes/ai');
    for (const service of [
        'spamFilter', 'replySuggestions/service', 'replySuggestions/shadowJudge', 'replySuggestions/pipeline',
        'knowledgeGap', 'knowledgeAdmin', 'threadSummary', 'botNotification/analysisWorker',
        'botNotification/analysisProviderAdapter', 'botNotification/robotService', 'smartPolishService',
    ]) require('../services/' + service);
    const store = require('../services/aiConfigStore');
    if (servicesFirst) assert.equal(require.cache[require.resolve('../routes/ai')], undefined);
    const routes = require('../routes/ai');
    const config = require('../routes/ai/config');
    assert.equal(routes.getAiConfig, store.getAiConfig);
    assert.equal(config.getAiConfig, store.getAiConfig);
    assert.equal(translationClient.getAiConfig, store.getAiConfig);
    assert.equal(typeof routes.buildChatCompletionsEndpoint, 'function');
    assert.equal(routes.buildChatCompletionsEndpoint, config.buildChatCompletionsEndpoint);
    assert.equal(routes.buildChatCompletionsEndpoint, require('../services/smartPolishService').buildChatCompletionsEndpoint);

    const initial = store.getAiConfig();
    assert.equal(initial.customPrompts[3], 'initial');
    stored.customPrompts = { 3: 'updated by analytics' };
    const { findRoute } = require('./helpers/routeStack');
    const save = findRoute(routes, 'post', '/ai-config').route.stack.at(-1).handle;
    const response = { status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
    await save({ body: { targetLanguage: 'en' } }, response);
    assert.deepEqual(response.body, { success: true });
    assert.equal(stored.targetLanguage, 'en');
    assert.equal(stored.customPrompts[3], 'updated by analytics');
    assert.notEqual(store.getAiConfig(), initial);
    assert.equal(routes.getAiConfig(), store.getAiConfig());
    assert.equal(config.getAiConfig().targetLanguage, 'en');
    assert.equal(translationClient.getAiConfig().customPrompts[3], 'updated by analytics');
    failWrite = true;
    await save({ body: { targetLanguage: 'fr' } }, response);
    assert.equal(response.code, 500);
    assert.equal(translationClient.getAiConfig().targetLanguage, 'en');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(warnings, []);
}

for (const servicesFirst of [false, true]) {
    test(`AI routes and services share live config without circular warnings (${servicesFirst ? 'services' : 'routes'} first)`, () => {
        const script = `(${verifyLoadOrder.toString()})(${servicesFirst}).then(() => process.exit(0), error => { console.error(error); process.exit(1); });`;
        const run = spawnSync(process.execPath, ['-e', script], {
            cwd: __dirname, encoding: 'utf8', timeout: 60_000, env: { ...process.env, NODE_ENV: 'test' },
        });
        assert.ifError(run.error);
        assert.equal(run.status, 0, run.stderr.slice(-2000));
    });
}
