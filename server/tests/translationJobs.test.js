const test = require('node:test');
const assert = require('node:assert/strict');

const { _internal } = require('../services/translationJobs');
const { isRetryableError, computeBackoffMs, containsTranslationErrorMarkers, clamp } = _internal;

// =====================================================================
// isRetryableError — 不可恢复错误检测
// =====================================================================

test('isRetryableError 识别 Insufficient Balance 为不可恢复错误', () => {
    const err = new Error('Insufficient Balance');
    assert.equal(isRetryableError(err), false);
});

test('isRetryableError 识别余额不足（中文）为不可恢复错误', () => {
    const err = new Error('调用失败：余额不足，请充值后重试');
    assert.equal(isRetryableError(err), false);
});

test('isRetryableError 识别 invalid_api_key 为不可恢复错误', () => {
    const err = new Error('invalid_api_key: The API key provided is invalid');
    assert.equal(isRetryableError(err), false);
});

test('isRetryableError 识别 Incorrect API key 为不可恢复错误', () => {
    const err = new Error('Incorrect API key provided');
    assert.equal(isRetryableError(err), false);
});

test('isRetryableError 识别 model_not_found 为不可恢复错误', () => {
    const err = new Error('model_not_found: gpt-99 does not exist');
    assert.equal(isRetryableError(err), false);
});

test('isRetryableError 识别 timeout 为可重试错误', () => {
    const err = new Error('Request timeout after 90s');
    assert.equal(isRetryableError(err), true);
});

test('isRetryableError 识别 terminated 为可重试错误', () => {
    const err = new Error('上游翻译请求被中断（terminated），将自动重试/回退');
    assert.equal(isRetryableError(err), true);
});

test('isRetryableError 识别 503 为可重试错误', () => {
    const err = new Error('Service temporarily unavailable (503)');
    assert.equal(isRetryableError(err), true);
});

test('isRetryableError 识别 429 限流为可重试错误', () => {
    const err = new Error('rate limit exceeded (429)');
    assert.equal(isRetryableError(err), true);
});

test('isRetryableError 对 null 输入返回 true（兜底可重试）', () => {
    assert.equal(isRetryableError(null), true);
});

test('isRetryableError 对普通未知错误返回 false', () => {
    const err = new Error('Some unknown error happened');
    assert.equal(isRetryableError(err), false);
});

// =====================================================================
// computeBackoffMs — 退避延迟计算
// =====================================================================

test('computeBackoffMs 返回合理范围内的延迟（attempt=1）', () => {
    const delay = computeBackoffMs(1);
    // base=30000, 2^0=1, jitter 0~5000 → 30000~35000
    assert.ok(delay >= 30000, `delay=${delay} should be >= 30000`);
    assert.ok(delay <= 35000, `delay=${delay} should be <= 35000`);
});

test('computeBackoffMs 随 attempt 指数增长', () => {
    const delay1 = computeBackoffMs(1);
    const delay3 = computeBackoffMs(3);
    // attempt=3: base*2^2 = 120000, +jitter → 120000~125000
    // 由于 jitter 的随机性，只验证 delay3 的基础值大于 delay1 的基础值
    assert.ok(delay3 >= 120000, `delay3=${delay3} should be >= 120000`);
});

test('computeBackoffMs 不超过最大延迟', () => {
    const delay = computeBackoffMs(20); // 超大 attempt
    assert.ok(delay <= 600000 + 5000, `delay=${delay} should be <= maxDelay + jitter`);
});

// =====================================================================
// containsTranslationErrorMarkers — 错误段落检测
// =====================================================================

test('containsTranslationErrorMarkers 检测字符串中的错误标记', () => {
    assert.equal(containsTranslationErrorMarkers('[Translation Error: timeout]'), true);
});

test('containsTranslationErrorMarkers 检测数组中的错误段落', () => {
    const segments = [
        { original: 'Hello', translated: '你好' },
        { original: 'World', translated: '[Translation Error: terminated]' },
    ];
    assert.equal(containsTranslationErrorMarkers(segments), true);
});

test('containsTranslationErrorMarkers 对正常数组返回 false', () => {
    const segments = [
        { original: 'Hello', translated: '你好' },
        { original: 'World', translated: '世界' },
    ];
    assert.equal(containsTranslationErrorMarkers(segments), false);
});

test('containsTranslationErrorMarkers 对 null/undefined 返回 false', () => {
    assert.equal(containsTranslationErrorMarkers(null), false);
    assert.equal(containsTranslationErrorMarkers(undefined), false);
});

test('containsTranslationErrorMarkers 对空字符串返回 false', () => {
    assert.equal(containsTranslationErrorMarkers(''), false);
});

// =====================================================================
// clamp — 值域钳制
// =====================================================================

test('clamp 将过小值钳制到 min', () => {
    assert.equal(clamp(5, 10, 100), 10);
});

test('clamp 将过大值钳制到 max', () => {
    assert.equal(clamp(200, 10, 100), 100);
});

test('clamp 保持范围内的值不变', () => {
    assert.equal(clamp(50, 10, 100), 50);
});
