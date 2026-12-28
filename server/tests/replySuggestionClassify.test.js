'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { classify } = require('../services/replySuggestions/classify');
const { classifyError } = require('../utils/errorKind');

const base = { email: { id: 1 }, context: 'How do I download the report?', answer: '可以在报表页面导出 PDF。', references: [],
    categories: [{ name: 'usage_features', displayName: '（使用）功能需求咨询' }], hasDispute: false, previousAutoReply: false };
const reply = text => async () => ({ text });

test('accepts a category echoed with its Chinese label', async () => {
    const result = await classify({ ...base, generate: reply('{"category":"usage_features（（使用）功能需求咨询）","risk":"low","confidence":0.9}') });
    assert.equal(result.predictedCategory, 'usage_features');
    assert.equal(result.riskLevel, 'low');
});

test('accepts an ASCII-bracket echo and the plain name', async () => {
    assert.equal((await classify({ ...base, generate: reply('{"category":"usage_features (usage)","risk":"low","confidence":0.5}') })).predictedCategory, 'usage_features');
    assert.equal((await classify({ ...base, generate: reply('{"category":"usage_features","risk":"low","confidence":0.5}') })).predictedCategory, 'usage_features');
});

test('still rejects unknown categories, and the failure is classified as a parse problem', async () => {
    const error = await classify({ ...base, generate: reply('{"category":"billing","risk":"low","confidence":0.5}') }).catch(e => e);
    assert.match(error.message, /建议分类结果无效/);
    assert.deepEqual(classifyError(error), { kind: 'parse', status: 422 });
    assert.equal(error.retryable, true);
});

test('分类解析会剥离 think 标签内的花括号并正确提取 JSON', async () => {
    const raw = '<think>候选里看到 {"category":"other"} 但应选功能咨询</think>\n{"category":"usage_features","risk":"low","confidence":0.85}';
    const result = await classify({ ...base, generate: reply(raw) });
    assert.equal(result.predictedCategory, 'usage_features');
    assert.equal(result.riskLevel, 'low');
});

test('分类返回 null 或坏 JSON 时均抛出可重试错误而不产生 TypeError', async () => {
    const nullErr = await classify({ ...base, generate: reply('null') }).catch(e => e);
    assert.match(nullErr.message, /建议分类结果无效/);
    assert.deepEqual(classifyError(nullErr), { kind: 'parse', status: 422 });
    assert.equal(nullErr.retryable, true);

    const badJsonErr = await classify({ ...base, generate: reply('not json at all') }).catch(e => e);
    assert.equal(badJsonErr instanceof SyntaxError, true);
    assert.equal(badJsonErr.retryable, true);

    const { parseDraft } = require('../services/replySuggestions/draftV2');
    assert.throws(() => parseDraft('{bad json'), error => error.retryable === true);
    assert.throws(() => parseDraft('{"caseType":"unknown"}'), error => error.retryable === true);
});
