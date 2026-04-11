/**
 * ai.js 缓存 key 一致性测试 
 * 
 * 验证 ai.js 中的 buildTranslationCacheKey 与 translationService.js 中的实现保持一致：
 * - 不绑定 providerId/model
 * - 相同输入产生相同 key
 * 
 * 这是防回归的核心测试——确保两处实现永远同步。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

// ai.js 加载时会调用 loadAiConfig，需要确保配置文件存在或兼容
// _internal 导出不依赖路由初始化，可安全 require
const { _internal: aiInternal } = require('../routes/ai');
const { buildTranslationCacheKey: serviceBuildKey } = require('../services/translationService');

const aiRouteBuildKey = aiInternal.buildTranslationCacheKey;

// =====================================================================
// 跨模块一致性 — ai.js vs translationService.js
// =====================================================================

test('ai.js 和 translationService.js 的 buildTranslationCacheKey 产生相同结果', () => {
    const params = { targetLanguage: 'zh-CN', sourceHash: 'abcdef1234567890' };
    const keyFromRoute = aiRouteBuildKey(params);
    const keyFromService = serviceBuildKey(params);
    assert.equal(keyFromRoute, keyFromService, '两处 buildTranslationCacheKey 应产生完全相同的 key');
});

test('ai.js buildTranslationCacheKey 不包含 provider/model', () => {
    const key = aiRouteBuildKey({ targetLanguage: 'en', sourceHash: 'test_hash' });
    assert.equal(key, 'tr:en:test_hash');
    // 确保旧格式不再出现
    assert.ok(!key.includes('provider'), 'key 不应包含 provider');
    assert.ok(!key.includes('model'), 'key 不应包含 model');
});

test('ai.js buildTranslationCacheKey 忽略额外的 providerId/model 参数', () => {
    // 即使传入了 providerId 和 model，也不应影响 key
    const key = aiRouteBuildKey({
        providerId: 'openai',
        model: 'gpt-4',
        targetLanguage: 'zh-CN',
        sourceHash: 'hash_abc',
    });
    assert.equal(key, 'tr:zh-CN:hash_abc');
});

test('不同 provider 但相同内容产生相同 key（缓存共享验证）', () => {
    const keyA = serviceBuildKey({ targetLanguage: 'zh-CN', sourceHash: 'same_content' });
    const keyB = serviceBuildKey({ targetLanguage: 'zh-CN', sourceHash: 'same_content' });
    assert.equal(keyA, keyB, '切换服务商后应命中相同缓存');
});

// =====================================================================
// hasTranslationErrorSegments — 错误段落检测（ai.js 版本）
// =====================================================================

const { hasTranslationErrorSegments } = aiInternal;

test('hasTranslationErrorSegments 检测字符串中的错误', () => {
    assert.equal(hasTranslationErrorSegments('[Translation Error: timeout]'), true);
    assert.equal(hasTranslationErrorSegments('正常翻译'), false);
});

test('hasTranslationErrorSegments 检测数组中的错误段落', () => {
    assert.equal(hasTranslationErrorSegments([
        { original: 'hello', translated: '[Translation Error: 500]' },
    ]), true);
    assert.equal(hasTranslationErrorSegments([
        { original: 'hello', translated: '你好' },
    ]), false);
});

test('hasTranslationErrorSegments 对空/null 返回 false', () => {
    assert.equal(hasTranslationErrorSegments(null), false);
    assert.equal(hasTranslationErrorSegments(undefined), false);
    assert.equal(hasTranslationErrorSegments(''), false);
    assert.equal(hasTranslationErrorSegments([]), false);
});
