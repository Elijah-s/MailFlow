/**
 * sendGuard.js — 输出扫描（禁用短语 + 长度检查）
 *
 * Layer 1.2 输出扫描的一部分：
 * - 扫描回复文本中的禁用短语（多语言）
 * - 检查回复长度是否超限
 */

const FORBIDDEN_PHRASES = {
    en: [
        'guarantee',
        'promise',
        'definitely',
        'absolutely',
        '100%',
        'refund approved',
        'subscription cancelled',
        'we will refund',
        'money back',
        'no questions asked',
        'risk free',
        'you won\'t be charged',
        'free trial forever',
    ],
    zh: [
        '保证',
        '一定',
        '绝对',
        '百分百',
        '退款已批准',
        '订阅已取消',
        '我们会退款',
        '全额退款',
        '无条件退款',
        '零风险',
        '不会收费',
        '永久免费试用',
    ],
};

const DEFAULT_MAX_LENGTH = 1500;

/**
 * 检查回复文本是否包含禁用短语
 * @param {string} replyText - 回复文本
 * @param {object} options - 选项
 * @param {number} options.maxLength - 最大长度，默认 1500
 * @returns {{ passed: boolean, issues: Array<{ type: string, phrase?: string, length?: number }> }}
 */
function checkOutput(replyText, options = {}) {
    const { maxLength = DEFAULT_MAX_LENGTH } = options;
    const issues = [];

    // 检查禁用短语
    for (const [lang, phrases] of Object.entries(FORBIDDEN_PHRASES)) {
        for (const phrase of phrases) {
            if (replyText.toLowerCase().includes(phrase.toLowerCase())) {
                issues.push({ type: 'forbidden_phrase', phrase, language: lang });
            }
        }
    }

    // 检查长度
    if (replyText.length > maxLength) {
        issues.push({ type: 'reply_too_long', length: replyText.length, maxLength });
    }

    return {
        passed: issues.length === 0,
        issues,
    };
}

/**
 * 获取所有禁用短语（用于测试）
 * @returns {object} 多语言禁用短语
 */
function getForbiddenPhrases() {
    return FORBIDDEN_PHRASES;
}

module.exports = {
    checkOutput,
    getForbiddenPhrases,
    FORBIDDEN_PHRASES,
    DEFAULT_MAX_LENGTH,
};
