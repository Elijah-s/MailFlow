const { logTokenUsage, estimateTokens } = require('../tokenUsageService');
const workloadScheduler = require('../workloadScheduler');
const { extractSpamClassificationJson } = require('../../utils/spamResponseParser');
// 复用 ai.js 中已验证的 endpoint 构建逻辑，避免各服务商 baseUrl 格式差异导致 404
const { buildChatCompletionsEndpoint } = require('../smartPolishService');
const { assertSafeHttpUrl, getSafeAllowLoopback } = require('../../utils/ssrfGuard');
const { SPAM_MAX_TOKENS, loadConfig } = require('./configAndQueue');
const {
    isUnsubscribeOrStopContactEmail,
    buildUnsubscribeHeuristicResult,
} = require('./unsubscribeHeuristics');

function getProviderFailureDetails(error) {
    const responseErrors = {
        SPAM_AI_EMPTY_RESPONSE: 'empty_response',
        SPAM_AI_NO_JSON: 'invalid_response',
        SPAM_AI_INVALID_JSON: 'invalid_json',
        SPAM_AI_INVALID_CLASSIFICATION: 'invalid_classification',
        SPAM_AI_OUTPUT_LIMIT: 'output_limit',
    };
    if (responseErrors[error?.code]) {
        return {
            failureKind: responseErrors[error.code],
            errorCode: error.code,
            providerId: error.providerId,
            model: error.model,
            ...(error.finishReason ? { finishReason: error.finishReason } : {}),
        };
    }
    const message = String(error?.message || '');
    const httpStatus = /^AI API error: (\d{3})$/.exec(message);
    if (httpStatus) return {
        failureKind: 'http_error', httpStatus: Number(httpStatus[1]),
        ...(error?.providerId ? { providerId: error.providerId, model: error.model } : {}),
    };
    if (message === 'No content in AI response') return { failureKind: 'empty_response' };
    if (message.startsWith('No JSON found in AI response')) return { failureKind: 'invalid_response' };
    if (error instanceof SyntaxError) return { failureKind: 'invalid_json' };
    if (error?.name === 'TimeoutError' || /timeout|timed out|ETIMEDOUT/i.test(message)) {
        return { failureKind: 'timeout' };
    }
    return { failureKind: 'provider_error' };
}

function invalidSpamResponse(code, email, provider, model, finishReason) {
    if (finishReason === 'length' || finishReason === 'MAX_TOKENS') code = 'SPAM_AI_OUTPUT_LIMIT';
    const details = {
        code,
        retryable: true,
        affectsProviderHealth: false,
        providerId: provider.id || null,
        model,
        ...(finishReason ? { finishReason } : {}),
    };
    console.warn('[Spam Filter] Invalid provider response', { emailId: email.id, ...getProviderFailureDetails(details) });
    return Object.assign(new Error(code), details);
}

/**
 * 判断是否应该触发故障转移
 * 网络超时、连接错误等可重试错误应该切换到备用服务商
 */
function isFailoverError(err) {
    if (!err) return false;
    const msg = String(err.message || err || '');
    return (
        msg.includes('terminated') ||
        msg.includes('中断') ||
        msg.includes('超时') ||
        msg.includes('AbortError') ||
        msg.includes('ETIMEDOUT') ||
        msg.includes('ECONNRESET') ||
        msg.includes('ECONN') ||
        msg.includes('socket') ||
        msg.includes('503') ||
        msg.includes('502') ||
        msg.includes('504') ||
        msg.includes('429') ||
        msg.includes('rate') ||
        msg.includes('timeout')
    );
}

/**
 * 构建 AI 分析提示词
 */
function buildAnalysisPrompt(email) {
    const bodyPreview = (email.body || email.preview || '').substring(0, 500);

    return `你是一个邮件分类助手，专门为在线产品与客服支持团队判断邮件是否为合法用户咨询。

请分析以下邮件：
- 发件人：${email.from}
- 主题：${email.subject}
- 正文摘要：${bodyPreview}

判断标准：
- 合法邮件：订阅咨询、支付问题、账户问题、功能反馈、技术支持请求、用户投诉、退款请求、**退订/停止联系/不要再发送邮件**（用户明确要求停止联系属于合法诉求，需要人工处理）
- 垃圾邮件：广告推销、钓鱼邮件、营销邮件、诈骗邮件、自动化批量发送、无意义内容

请严格以 JSON 格式回复（不要包含其他内容）：
{"isLegitimate": true, "confidence": 0.85, "reason": "这是一封用户咨询订阅服务的邮件"}

或

{"isLegitimate": false, "confidence": 0.95, "reason": "这是一封广告推销邮件"}`;
}

/**
 * 封装单次 AI 调用逻辑
 */
async function tryAnalyzeWithProvider(email, provider, model, meta = {}) {
    const started = Date.now();
    if (!provider || !provider.apiKey) {
        throw new Error('Provider not configured or missing API key');
    }

    const prompt = buildAnalysisPrompt(email);

    // 复用 ai.js 中的 endpoint 构建逻辑（处理 Docker 环境 + 各类 baseUrl 格式）
    const endpoint = buildChatCompletionsEndpoint(provider.baseUrl);
    await assertSafeHttpUrl(endpoint, { allowLoopback: getSafeAllowLoopback() });

    const requestBody = {
        model: model,
        messages: [
            { role: 'user', content: prompt },
        ],
        temperature: 0.1, // 低温度以获得更一致的结果
    };

    // 根据服务商配置决定是否发送 max_tokens
    if (provider.sendMaxTokens !== false) {
        requestBody.max_tokens = SPAM_MAX_TOKENS;
    }

    const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${provider.apiKey}`,
        },
        body: JSON.stringify(requestBody),
        redirect: 'error',
        signal: AbortSignal.timeout(30000), // 30秒超时
    });

    if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw Object.assign(new Error(`AI API error: ${response.status}`), {
            status: response.status, providerId: provider.id || null, model,
        });
    }

    let data;
    try {
        data = await response.json();
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw invalidSpamResponse('SPAM_AI_INVALID_JSON', email, provider, model);
    }

    const rawFinishReason = data?.choices?.[0]?.finish_reason || data?.response?.candidates?.[0]?.finishReason;
    const finishReason = ['stop', 'length', 'MAX_TOKENS', 'STOP', 'content_filter', 'tool_calls', 'function_call']
        .includes(rawFinishReason) ? rawFinishReason : undefined;
    // 提取回复内容（支持 OpenAI 和 Gemini 格式）
    let content = data?.choices?.[0]?.message?.content;
    if (!content) {
        // Gemini 格式
        content = data?.response?.candidates?.[0]?.content?.parts?.[0]?.text;
    }

    if (typeof content !== 'string' || !content.trim()) {
        throw invalidSpamResponse('SPAM_AI_EMPTY_RESPONSE', email, provider, model, finishReason);
    }

    // 解析 JSON 结果：跳过散文与示例，取第一个含 isLegitimate 的平衡对象
    const result = extractSpamClassificationJson(content);
    if (!result) {
        throw invalidSpamResponse('SPAM_AI_NO_JSON', email, provider, model, finishReason);
    }
    if (typeof result.confidence !== 'number'
        || !Number.isFinite(result.confidence) || result.confidence < 0 || result.confidence > 1) {
        throw invalidSpamResponse('SPAM_AI_INVALID_CLASSIFICATION', email, provider, model, finishReason);
    }

    // 记录 token 消耗
    const promptEst = estimateTokens(prompt);
    const completionEst = estimateTokens(content);
    logTokenUsage({
        feature: 'spam_filter', ...meta, durationMs: Date.now()-started, usage: data.usage || data.usageMetadata,
        providerId: provider.id || provider.name,
        model,
        promptTokens: promptEst,
        completionTokens: completionEst,
        totalTokens: promptEst + completionEst,
        emailId: email.id,
    });

    return {
        isLegitimate: result.isLegitimate,
        confidence: result.confidence,
        reason: String(result.reason || ''),
        analyzedAt: new Date().toISOString(),
        model: model,
        provider: provider.name,
    };
}

/**
 * 调用 AI 分析邮件
 */
async function analyzeEmailWithAI(email) {
    // Deterministic heuristic override to reduce cross-model inconsistency.
    // If the user clearly requests unsubscribe/stop-contact, treat as legitimate.
    if (isUnsubscribeOrStopContactEmail(email)) {
        return buildUnsubscribeHeuristicResult();
    }

    const aiConfig = loadConfig();
    const candidates = workloadScheduler.resolveConfiguredFeatureCandidates(aiConfig, 'spamFilter', {
        fallbackFeatureKeys: ['analysis', 'translation'],
    });
    if (!candidates.length) {
        console.log('[Spam Filter] No AI provider configured, skipping analysis');
        return { deferred: true, reasonCode: 'not_configured' };
    }

    try {
        return await workloadScheduler.runFeature('spam_filter', {
            candidates,
            // A disabled background feature must defer instead of using the scheduler's
            // backward-compatible direct-run path.
            disabledMode: 'defer',
            run: async ({ provider, model, usedFallback, queueWaitMs }) => tryAnalyzeWithProvider(email, provider, model, { usedFallback, queueWaitMs }),
        });
    } catch (err) {
        if (workloadScheduler.isBusyError(err)) {
            return {
                deferred: true,
                reasonCode: err.reason || 'busy',
                code: err.code,
                providerId: err.providerId || null,
                model: err.model || null,
            };
        }
        const failureDetails = getProviderFailureDetails(err);
        console.error('[Spam Filter] Provider execution failed', failureDetails);
        return {
            deferred: true,
            reasonCode: 'provider_failure',
            ...failureDetails,
        };
    }
}

module.exports = {
    getProviderFailureDetails,
    isFailoverError,
    buildAnalysisPrompt,
    analyzeEmailWithAI,
};
