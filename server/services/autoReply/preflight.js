const { AutoReplyPolicy } = require('../../models');
const { loadConfig } = require('./config');

const HIGH_RISK_KEYWORDS = {
    en: [
        'refund', 'chargeback', 'dispute', 'lawsuit', 'attorney', 'lawyer',
        'legal', 'password', 'verification code', '2fa', 'cancel subscription',
        'stop contacting', 'unsubscribe', 'gdpr', 'data deletion', 'copyright',
        'license', 'unsubscribe payment',
    ],
    zh: [
        '退款', '退钱', '投诉', '起诉', '版权', '授权', '取消订阅',
        '注销账号', '争议', '律师', '法律', '验证码', '密码', '停止联系',
    ],
};

const HIGH_RISK_PATTERNS = [
    /\brefund\b/i,
    /\bchargeback\b/i,
    /\bdispute\b/i,
    /\blawsuit\b/i,
    /\battorney\b/i,
    /\blawyer\b/i,
    /\blegal\b/i,
    /\bpassword\b/i,
    /\bverification code\b/i,
    /\b2fa\b/i,
    /\bcancel subscription\b/i,
    /\bstop contacting\b/i,
    /\bunsubscribe\b/i,
    /退款|争议|律师|法律|验证码|密码|取消订阅|停止联系/,
];

function getEmailText(email) {
    return `${email.subject || ''}\n${email.body || ''}\n${email.preview || ''}`;
}

/**
 * 检测高风险关键词（多语言）
 * @param {string} emailText - 邮件文本
 * @param {string} language - 语言代码（en/zh），可选
 * @returns {{ blocked: boolean, reason?: string, keyword?: string }}
 */
function detectHighRisk(emailText, language = 'en') {
    const text = emailText.toLowerCase();
    const langKeywords = HIGH_RISK_KEYWORDS[language] || HIGH_RISK_KEYWORDS.en;
    const allKeywords = [...new Set([...HIGH_RISK_KEYWORDS.en, ...langKeywords])];

    for (const keyword of allKeywords) {
        if (text.includes(keyword.toLowerCase())) {
            return { blocked: true, reason: 'high_risk_keyword', keyword };
        }
    }
    return { blocked: false };
}

async function runPreflight(email) {
    const config = loadConfig();
    const policy = await AutoReplyPolicy.findOne({ where: { accountId: email.accountId } });
    const reasons = [];

    if (config.killSwitch) reasons.push('global_kill_switch');
    if (!config.enabled) reasons.push('global_disabled');
    if (!policy?.enabled) reasons.push('account_policy_disabled');
    if (email.direction && email.direction !== 'incoming') reasons.push('not_incoming_email');
    if (!String(email.folder || '').toLowerCase().includes('inbox') && !String(email.folder || '').includes('收件')) reasons.push('not_inbox');
    if (email.isReplied) reasons.push('already_replied');
    if (email.isForwarded) reasons.push('already_forwarded');
    if (email.assignedTo) reasons.push('assigned_to_human');
    if (email.hasAttachment && !policy?.allowAttachmentEmails) reasons.push('attachment_requires_human');

    const text = getEmailText(email);
    if (HIGH_RISK_PATTERNS.some(pattern => pattern.test(text))) {
        reasons.push('high_risk_intent');
    }

    return {
        allowed: reasons.length === 0,
        reasons,
        policy,
        config,
        riskLevel: reasons.includes('high_risk_intent') ? 'high' : reasons.length ? 'medium' : 'low',
    };
}

module.exports = {
    HIGH_RISK_KEYWORDS,
    HIGH_RISK_PATTERNS,
    runPreflight,
    getEmailText,
    detectHighRisk,
};
