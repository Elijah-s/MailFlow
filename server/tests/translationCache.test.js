/**
 * 翻译缓存 key + 缓存解析 测试
 *
 * 覆盖范围：
 * - buildTranslationCacheKey — 缓存 key 不绑定 provider/model
 * - parseCachedTranslation — JSON 解析与纯文本回退
 * - isMainlyChinese — 中文检测逻辑
 * - stripHtml — HTML 清理
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    buildTranslationCacheKey,
    parseCachedTranslation,
    isMainlyChinese,
    stripHtml,
} = require('../services/translationService');

// =====================================================================
// buildTranslationCacheKey — 缓存 key 策略
// =====================================================================

test('buildTranslationCacheKey 不包含 provider 和 model', () => {
    const key = buildTranslationCacheKey({
        targetLanguage: 'zh-CN',
        sourceHash: 'abc123',
    });
    assert.equal(key, 'tr:zh-CN:abc123');
    // 确认不包含 provider/model 相关字段
    assert.ok(!key.includes('openai'), '缓存 key 不应包含 provider 名');
    assert.ok(!key.includes('gpt'), '缓存 key 不应包含 model 名');
});

test('buildTranslationCacheKey 切换 provider/model 后产生相同 key', () => {
    const key1 = buildTranslationCacheKey({ targetLanguage: 'zh-CN', sourceHash: 'hash123' });
    const key2 = buildTranslationCacheKey({ targetLanguage: 'zh-CN', sourceHash: 'hash123' });
    assert.equal(key1, key2, '相同语言和内容应产生相同缓存 key');
});

test('buildTranslationCacheKey 不同语言产生不同 key', () => {
    const keyCN = buildTranslationCacheKey({ targetLanguage: 'zh-CN', sourceHash: 'hash123' });
    const keyEN = buildTranslationCacheKey({ targetLanguage: 'en', sourceHash: 'hash123' });
    assert.notEqual(keyCN, keyEN, '不同目标语言应产生不同缓存 key');
});

test('buildTranslationCacheKey 不同内容产生不同 key', () => {
    const key1 = buildTranslationCacheKey({ targetLanguage: 'zh-CN', sourceHash: 'hashAAA' });
    const key2 = buildTranslationCacheKey({ targetLanguage: 'zh-CN', sourceHash: 'hashBBB' });
    assert.notEqual(key1, key2, '不同源内容应产生不同缓存 key');
});

test('buildTranslationCacheKey 处理缺省 targetLanguage', () => {
    const key = buildTranslationCacheKey({ sourceHash: 'abc' });
    assert.equal(key, 'tr:zh-CN:abc', '缺省 targetLanguage 应回退到 zh-CN');
});

// =====================================================================
// parseCachedTranslation — 缓存解析
// =====================================================================

test('parseCachedTranslation 解析有效 JSON 数组', () => {
    const input = JSON.stringify([{ original: 'Hello', translated: '你好' }]);
    const result = parseCachedTranslation(input);
    assert.ok(Array.isArray(result));
    assert.equal(result[0].translated, '你好');
});

test('parseCachedTranslation 对非 JSON 返回原始字符串', () => {
    const input = '这是一段纯文本翻译';
    const result = parseCachedTranslation(input);
    assert.equal(result, input);
});

test('parseCachedTranslation 对空字符串返回空字符串', () => {
    assert.equal(parseCachedTranslation(''), '');
    assert.equal(parseCachedTranslation('   '), '');
});

test('parseCachedTranslation 对非字符串直接回传', () => {
    const obj = { translated: '你好' };
    const result = parseCachedTranslation(obj);
    assert.deepEqual(result, obj);
});

// =====================================================================
// isMainlyChinese — 中文检测
// =====================================================================

test('isMainlyChinese 对纯中文返回 true', () => {
    assert.equal(isMainlyChinese('你好世界这是测试'), true);
});

test('isMainlyChinese 对纯英文返回 false', () => {
    assert.equal(isMainlyChinese('Hello World'), false);
});

test('isMainlyChinese 对中英混合根据比例判断（阈值 >50%）', () => {
    // '你好世界啊Test' → 5中4英 → 5/9 ≈ 55.6% > 50% → true
    assert.equal(isMainlyChinese('你好世界啊Test'), true);
    // '你好世界Test' → 4中4英 → 4/8 = 50% 不大于 50% → false
    assert.equal(isMainlyChinese('你好世界Test'), false);
    assert.equal(isMainlyChinese('Hello World 你'), false); // 1中10英 → ~9%
});

test('isMainlyChinese 对空字符串返回 false', () => {
    assert.equal(isMainlyChinese(''), false);
    assert.equal(isMainlyChinese(null), false);
});

// =====================================================================
// stripHtml — HTML 清洗
// =====================================================================

test('stripHtml 移除 HTML 标签', () => {
    const result = stripHtml('<p>Hello <b>World</b></p>');
    assert.ok(!result.includes('<p>'));
    assert.ok(!result.includes('<b>'));
    assert.ok(result.includes('Hello'));
    assert.ok(result.includes('World'));
});

test('stripHtml 对纯文本原样返回', () => {
    const result = stripHtml('Hello World');
    assert.equal(result.trim(), 'Hello World');
});

test('stripHtml 对空输入返回空字符串', () => {
    assert.equal(stripHtml(''), '');
    assert.equal(stripHtml(null), '');
});
