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
async function logTokenUsage({ feature, providerId, model, promptTokens = 0, completionTokens = 0, totalTokens = 0, emailId }) {
    try {
        // 如果没有精确的 token 数，用字符数估算
        const total = totalTokens || (promptTokens + completionTokens);
        if (total <= 0) return;

        await TokenUsageLog.create({
            feature: String(feature || 'unknown'),
            providerId: providerId ? String(providerId) : null,
            model: model ? String(model) : null,
            promptTokens: Math.max(0, Math.round(promptTokens)),
            completionTokens: Math.max(0, Math.round(completionTokens)),
            totalTokens: Math.max(0, Math.round(total)),
            emailId: Number.isFinite(Number(emailId)) ? Number(emailId) : null,
        });
    } catch (err) {
        // 静默失败，不影响主业务
        console.warn('[TokenUsage] Log failed:', err.message);
    }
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

module.exports = { logTokenUsage, estimateTokens };
