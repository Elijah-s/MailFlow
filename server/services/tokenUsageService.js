/**
 * Token 使用量记录服务
 * 
 * 独立于路由层的工具模块，供其他 service 调用。
 * 将此逻辑从 routes/tokenUsage.js 抽离，遵循分层架构：
 *   routes → services → models
 */

const { TokenUsageLog } = require('../models');

/**
 * 记录 Token 使用量
 * 
 * @param {Object} params
 * @param {string} params.feature - 功能场景：translation / spam_filter / analytics / chat / polish
 * @param {string} [params.providerId] - 服务商 ID
 * @param {string} [params.model] - 模型名
 * @param {number} [params.promptTokens=0] - prompt token 数
 * @param {number} [params.completionTokens=0] - completion token 数
 * @param {number} [params.totalTokens=0] - 总 token 数
 * @param {number} [params.emailId] - 关联邮件 ID
 */
function usageValues(entry) {
    const { feature, providerId, model, emailId, stage, usedFallback, queueWaitMs, durationMs, usage } = entry;
    const count = value => Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
    const input = count(usage?.prompt_tokens ?? usage?.input_tokens ?? usage?.promptTokens ?? usage?.promptTokenCount);
    const output = count(usage?.completion_tokens ?? usage?.output_tokens ?? usage?.completionTokens ?? usage?.candidatesTokenCount);
    const measured = count(usage?.total_tokens ?? usage?.totalTokens ?? usage?.totalTokenCount);
    const actual = measured !== null || (input !== null && output !== null);
    const promptTokens = input ?? (actual ? 0 : count(entry.promptTokens)) ?? 0;
    const completionTokens = output ?? (actual ? 0 : count(entry.completionTokens)) ?? 0;
    const totalTokens = measured ?? (actual ? input + output : count(entry.totalTokens) ?? promptTokens + completionTokens);
    return { feature, providerId: providerId || null, model: model || null, stage: stage || feature,
        usageSource: actual ? 'actual' : totalTokens > 0 ? 'estimated' : 'unknown',
        usedFallback: typeof usedFallback === 'boolean' ? usedFallback : null,
        durationMs: count(durationMs), queueWaitMs: count(queueWaitMs), promptTokens, completionTokens, totalTokens,
        emailId: emailId != null && Number.isSafeInteger(Number(emailId)) ? Number(emailId) : null };
}

async function logTokenUsage(entry) {
    if (process.env.NODE_ENV !== 'production' || process.env.MAIL_TEST_ROOT || entry.cached || entry.simulated || entry.sent === false) return;
    try {
        await TokenUsageLog.create(usageValues(entry));
    } catch (err) {
        console.warn('[TokenUsage] Write failed', err.name);
    }
}

// One recorder per actual provider request, including fallbacks and individual chunks.
function startUsage(entry, record = logTokenUsage) {
    const start = Date.now();
    let done = false;
    return (usage, input, output) => {
        if (done) return;
        done = true;
        return record({ ...entry, usage, durationMs: Date.now() - start,
            promptTokens: estimateTokens(input), completionTokens: estimateTokens(output) });
    };
}

/**
 * 按字符数估算 token 数量
 * 粗略估算：1 token ≈ 4 个英文字符或 2 个中文字符
 */
function estimateTokens(text) {
    if (!text) return 0;
    const str = String(text);
    // 中文字符数
    const chineseChars = (str.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) || []).length;
    // 非中文字符
    const otherChars = str.length - chineseChars;
    return Math.ceil(chineseChars / 2 + otherChars / 4);
}

module.exports = { logTokenUsage, estimateTokens, usageValues, startUsage };
