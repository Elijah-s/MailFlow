/**
 * spamFilter 纯函数测试
 *
 * 覆盖范围：
 * - isSpamFolder — 垃圾文件夹判断
 * - isUnsubscribeOrStopContactEmail — 退订邮件检测
 * - buildUnsubscribeHeuristicResult — 启发式结果构建
 * - isFailoverError — 故障转移错误判断
 * - buildAnalysisPrompt — 分析提示词构建
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const workloadScheduler = require('../services/workloadScheduler');
const { AiProviderBusyError } = require('../services/aiProviderGateway');

const {
    isSpamFolder,
    analyzeEmailWithAI,
    HIGH_CONFIDENCE_THRESHOLD,
    _internal: {
        isUnsubscribeOrStopContactEmail,
        buildUnsubscribeHeuristicResult,
        isFailoverError,
        buildAnalysisPrompt,
        shouldAutoCorrectUnsubscribeEmail,
    },
} = require('../services/spamFilter');

// =====================================================================
// isSpamFolder — 垃圾文件夹判断
// =====================================================================

test('isSpamFolder 识别 spam 文件夹', () => {
    assert.equal(isSpamFolder('Spam'), true);
    assert.equal(isSpamFolder('Junk'), true);
    assert.equal(isSpamFolder('垃圾邮件'), true);
    assert.equal(isSpamFolder('[Gmail]/Spam'), true);
});

test('isSpamFolder 不误判正常文件夹', () => {
    assert.equal(isSpamFolder('INBOX'), false);
    assert.equal(isSpamFolder('Sent'), false);
    assert.equal(isSpamFolder('Drafts'), false);
});

// =====================================================================
// isUnsubscribeOrStopContactEmail — 退订邮件检测
// =====================================================================

test('isUnsubscribeOrStopContactEmail 识别退订请求', () => {
    assert.equal(isUnsubscribeOrStopContactEmail({ subject: 'Unsubscribe', from: 'user@test.com' }), true);
    assert.equal(isUnsubscribeOrStopContactEmail({ subject: '退订', from: 'user@test.com' }), true);
    assert.equal(isUnsubscribeOrStopContactEmail({ subject: '取消订阅', from: 'user@test.com' }), true);
});

test('isUnsubscribeOrStopContactEmail 识别停止联系请求', () => {
    assert.equal(isUnsubscribeOrStopContactEmail({
        subject: 'Please',
        from: 'user@test.com',
        body: 'Please stop emailing me',
    }), true);
});

test('isUnsubscribeOrStopContactEmail 不误判正常邮件', () => {
    assert.equal(isUnsubscribeOrStopContactEmail({
        subject: 'I need help with my subscription',
        from: 'user@test.com',
        body: 'Can you help me with my account?',
    }), false);
});

test('isUnsubscribeOrStopContactEmail 对空输入返回 false', () => {
    assert.equal(isUnsubscribeOrStopContactEmail(null), false);
    assert.equal(isUnsubscribeOrStopContactEmail({}), false);
});

test('shouldAutoCorrectUnsubscribeEmail only auto-corrects spam-folder unsubscribe rows', () => {
    assert.equal(shouldAutoCorrectUnsubscribeEmail({
        folder: '垃圾邮件',
        subject: 'Unsubscribe',
        category: 'spam',
        handlingStatus: 'on_hold',
        status: 'resolved',
        spamAnalysisResult: { isLegitimate: false },
    }), true);

    assert.equal(shouldAutoCorrectUnsubscribeEmail({
        folder: 'INBOX',
        subject: 'Unsubscribe',
        category: 'spam',
        handlingStatus: 'on_hold',
        status: 'resolved',
        spamAnalysisResult: { isLegitimate: false },
    }), false);

    assert.equal(shouldAutoCorrectUnsubscribeEmail({
        folder: '垃圾邮件',
        subject: 'Need help',
        category: 'spam',
        handlingStatus: 'on_hold',
        status: 'resolved',
        spamAnalysisResult: { isLegitimate: false },
    }), false);
});

// =====================================================================
// buildUnsubscribeHeuristicResult — 启发式结果
// =====================================================================

test('buildUnsubscribeHeuristicResult 返回合法判定', () => {
    const result = buildUnsubscribeHeuristicResult();
    assert.equal(result.isLegitimate, true);
    assert.equal(result.confidence, 0.99);
    assert.equal(result.model, 'heuristic-unsubscribe');
    assert.equal(result.provider, 'system');
    assert.ok(result.analyzedAt);
});

// =====================================================================
// isFailoverError — 故障转移判断
// =====================================================================

test('isFailoverError 识别超时为可转移错误', () => {
    assert.equal(isFailoverError(new Error('Request timeout')), true);
    assert.equal(isFailoverError(new Error('ETIMEDOUT')), true);
});

test('isFailoverError 识别 503/429 为可转移错误', () => {
    assert.equal(isFailoverError(new Error('Service unavailable 503')), true);
    assert.equal(isFailoverError(new Error('rate limit 429')), true);
});

test('isFailoverError 对 null 返回 false', () => {
    assert.equal(isFailoverError(null), false);
});

// =====================================================================
// buildAnalysisPrompt — 提示词构建
// =====================================================================

test('buildAnalysisPrompt 包含邮件关键信息', () => {
    const email = {
        from: 'user@example.com',
        subject: 'Refund request',
        body: 'I want a refund for my subscription',
    };
    const prompt = buildAnalysisPrompt(email);
    assert.ok(prompt.includes('user@example.com'));
    assert.ok(prompt.includes('Refund request'));
    assert.ok(prompt.includes('refund'));
    assert.ok(prompt.includes('JSON')); // 要求 JSON 格式回复
});

test('buildAnalysisPrompt 截断超长正文', () => {
    const email = {
        from: 'user@test.com',
        subject: 'Test',
        body: 'A'.repeat(1000),
    };
    const prompt = buildAnalysisPrompt(email);
    // 正文应截断到 500 字符
    assert.ok(prompt.length < 2000, '提示词不应过长');
});

// =====================================================================
// HIGH_CONFIDENCE_THRESHOLD — 常量验证
// =====================================================================

test('HIGH_CONFIDENCE_THRESHOLD 为 0.8', () => {
    assert.equal(HIGH_CONFIDENCE_THRESHOLD, 0.8);
});

test('analyzeEmailWithAI returns explicit deferred result when gateway is busy', async () => {
    const originalResolveCandidates = workloadScheduler.resolveConfiguredFeatureCandidates;
    const originalRunFeature = workloadScheduler.runFeature;

    workloadScheduler.resolveConfiguredFeatureCandidates = () => ([
        { provider: { id: 'p1', name: 'Provider 1', apiKey: 'k', isActive: true, models: ['m1'] }, model: 'm1' },
    ]);
    workloadScheduler.runFeature = async () => {
        throw new AiProviderBusyError({
            feature: 'spam_filter',
            lane: 'background_automatic',
            reason: 'busy',
        });
    };

    try {
        const result = await analyzeEmailWithAI({
            subject: 'Refund request',
            from: 'user@example.com',
            body: 'Need help with my subscription',
        });

        assert.equal(result.deferred, true);
        assert.equal(result.reasonCode, 'busy');
        assert.equal(result.code, 'AI_PROVIDER_BUSY');
    } finally {
        workloadScheduler.resolveConfiguredFeatureCandidates = originalResolveCandidates;
        workloadScheduler.runFeature = originalRunFeature;
    }
});
