'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    isEnabled,
    isAutoEnqueueEnabled,
    isShadowJudgeEnabled,
    isSimilarCasesEnabled,
} = require('../services/replySuggestions/config');
const { createEnqueue } = require('../services/replySuggestions/enqueue');
const { prepareRepeatedContact } = require('../services/replySuggestions/repeatedContact');
const { buildReasoningControlParams } = require('../services/smartPolishService');
const { fixtures, NOW } = require('./helpers/replySuggestions');

test('reply suggestions auto-enqueue and shadow judge default off even when feature is enabled', () => {
    const enabledEnv = {
        KNOWLEDGE_ENABLED: 'true',
        AI_REPLY_SUGGESTIONS_ENABLED: 'true',
    };
    assert.equal(isEnabled(enabledEnv), true);
    assert.equal(isAutoEnqueueEnabled(enabledEnv), false);
    assert.equal(isShadowJudgeEnabled(enabledEnv), false);

    assert.equal(
        isAutoEnqueueEnabled({ ...enabledEnv, AI_REPLY_SUGGESTIONS_AUTO_ENQUEUE: 'true' }),
        true
    );
    assert.equal(
        isShadowJudgeEnabled({ ...enabledEnv, AI_REPLY_SUGGESTIONS_SHADOW_JUDGE_ENABLED: 'true' }),
        true
    );
    assert.equal(
        isAutoEnqueueEnabled({ KNOWLEDGE_ENABLED: 'false', AI_REPLY_SUGGESTIONS_AUTO_ENQUEUE: 'true' }),
        false
    );
});

test('manual reply suggestion enqueue runs immediately without 10-minute settle delay', async () => {
    const models = fixtures();
    let triggered = 0;

    const email = await models.Email.create({
        id: 501,
        body: 'Could you send my invoice?',
        receivedAt: new Date(NOW.getTime() - 30_000),
    });

    const enqueueForEmail = createEnqueue({
        models,
        now: () => NOW,
        enabled: () => true,
        onEnqueued: () => { triggered += 1; },
    });

    const row = await enqueueForEmail(email, { regenerate: true, manual: true });
    assert.equal(triggered, 1);
    assert.equal(row.status, 'pending');
    assert.equal(row.notBefore.getTime(), 0);

    const ctx = await prepareRepeatedContact({
        models,
        row,
        email,
        now: new Date(NOW.getTime() + 500),
        transaction: {},
    });
    assert.equal(ctx.done, false, 'manual immediate row must not be deferred by settle window');
    assert.equal(row.notBefore.getTime(), 0);
});

test('thread summary reasoning control disables thinking on verified reasoning models', () => {
    assert.deepEqual(
        buildReasoningControlParams('volcengine-deepseek-v4.1-flash', 'disabled'),
        { thinking: { type: 'disabled' } }
    );
    assert.deepEqual(
        buildReasoningControlParams('gemini-2.5-flash', 'disabled'),
        { reasoning_effort: 'none' }
    );
});

test('similar cases default off unless explicitly enabled and callProvider supports per-model reasoningMode callback', async () => {
    assert.equal(isSimilarCasesEnabled({}), false);
    assert.equal(isSimilarCasesEnabled({ AI_REPLY_SUGGESTIONS_SIMILAR_CASES_ENABLED: '' }), false);
    assert.equal(isSimilarCasesEnabled({ AI_REPLY_SUGGESTIONS_SIMILAR_CASES_ENABLED: 'false' }), false);
    assert.equal(isSimilarCasesEnabled({ AI_REPLY_SUGGESTIONS_SIMILAR_CASES_ENABLED: '1' }), false);
    assert.equal(isSimilarCasesEnabled({ AI_REPLY_SUGGESTIONS_SIMILAR_CASES_ENABLED: 'true' }), true);

    const smartPolish = require('../services/smartPolishService');
    const { callProvider } = require('../services/knowledgeProvider');
    const origRequest = smartPolish._internal.providerRequest;
    const origReadBody = smartPolish._internal.readProviderBody;
    const payloads = [];
    smartPolish._internal.providerRequest = async (_provider, payload, onResponse) => {
        payloads.push(payload);
        return onResponse({ ok: true, status: 200 }, new AbortController().signal);
    };
    smartPolish._internal.readProviderBody = async () => JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] });
    try {
        const modeFn = ({ model }) => (/^volcengine-deepseek/i.test(model) ? 'disabled' : 'low');
        await callProvider({
            provider: { id: 'p1', baseUrl: 'https://example.test/v1', apiKey: 'k' },
            model: 'volcengine-deepseek-v4.1-flash',
            messages: [{ role: 'user', content: 'hi' }],
            reasoningMode: modeFn,
            stage: 'draft',
        });
        await callProvider({
            provider: { id: 'p2', baseUrl: 'https://example.test/v1', apiKey: 'k', sendMaxTokens: false },
            model: 'gemini-3.8-flash-tx',
            messages: [{ role: 'user', content: 'hi' }],
            reasoningMode: modeFn,
            stage: 'draft',
        });
    } finally {
        smartPolish._internal.providerRequest = origRequest;
        smartPolish._internal.readProviderBody = origReadBody;
    }
    assert.deepEqual(payloads[0].thinking, { type: 'disabled' });
    assert.equal(payloads[0].reasoning_effort, undefined);
    assert.equal(payloads[0].max_tokens, 4096);
    assert.equal(payloads[1].reasoning_effort, 'low');
    assert.equal(payloads[1].thinking, undefined);
    assert.equal('max_tokens' in payloads[1], false);
});
