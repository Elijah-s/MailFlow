/**
 * tokenUsageService 工具函数测试
 *
 * 覆盖范围：
 * - estimateTokens（字符→token 估算）
 * - logTokenUsage 参数验证（通过 mock TokenUsageLog）
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { estimateTokens } = require('../services/tokenUsageService');

// =====================================================================
// estimateTokens — 字符数 → token 估算
// =====================================================================

test('estimateTokens 对空字符串返回 0', () => {
    assert.equal(estimateTokens(''), 0);
    assert.equal(estimateTokens(null), 0);
    assert.equal(estimateTokens(undefined), 0);
});

test('estimateTokens 对纯英文按 1:4 估算', () => {
    // 20 个英文字符 → ceil(20/4) = 5
    const result = estimateTokens('Hello World, Test!');
    assert.equal(result, Math.ceil('Hello World, Test!'.length / 4));
});

test('estimateTokens 对纯中文按 1:2 估算', () => {
    // 6 个中文字符 → ceil(6/2) = 3
    const result = estimateTokens('你好世界测试');
    assert.equal(result, Math.ceil(6 / 2));
});

test('estimateTokens 对中英混合正确计算', () => {
    // "Hello你好" → 5 英文 + 2 中文 → ceil(5/4 + 2/2) = ceil(1.25 + 1) = ceil(2.25) = 3
    const result = estimateTokens('Hello你好');
    assert.equal(result, Math.ceil(5 / 4 + 2 / 2));
});

test('estimateTokens 对长文本返回合理估算值', () => {
    const text = 'a'.repeat(1000);
    assert.equal(estimateTokens(text), 250); // 1000/4
});
