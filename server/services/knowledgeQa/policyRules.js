'use strict';

// Shared support-policy judgment rules used by both sidebar Knowledge QA and AI Reply Suggestions
// so policy priorities, deprecated-document boundaries and handling order stay in sync across both entry points.

const OFFICIAL_SITE_PREFIX = /^官网[-—–:：\s]/;
const DEPRECATED_TITLE_TAG = /(?:^|[\s_—–·/|([{【（-])(?:已废弃|已作废|已停用|废弃|作废|deprecated|obsolete)(?:$|[\s_—–·/|)\]}】）-])/i;
const DEPRECATED_STATUS_FIELD = /^(?:文档状态|状态|status)\s*[:：]\s*(?:已废弃|已作废|已停用|废弃|作废|deprecated|obsolete)(?:$|[\s(（[【,，。.;；/])/i;
const REPLACEMENT_SENTENCE = /(?:本文档|本手册|本规则|本流程|此文档|此手册|该文档)\s*(?:用于|旨在)?(?:替代|取代|替换|接替|更新自)|this\s+(?:document|manual|guide|policy)\s+(?:replaces|supersedes)\b/i;
const NEGATED_DEPRECATED = /(?:未|不|非)(?:废弃|作废|停用|下线)|\bnot\s+(?:deprecated|obsolete)\b/i;
const SELF_DEPRECATED_STATEMENT = /(?:(?:本文档|本手册|本规则|本流程|此文档|此手册|该文档)[^。；\n]{0,24}(?:已废弃|已作废|已停用|已下线|不再使用|不再适用)|this\s+(?:document|manual|guide|policy)\b[^.;\n]{0,30}\b(?:is\s+deprecated|has\s+been\s+deprecated|is\s+obsolete|deprecated|obsolete)\b)/i;

const HEADER_MAX_LINES = 15;
const HEADER_MAX_CHARS = 600;

function isOfficialSiteTitle(title) {
    return OFFICIAL_SITE_PREFIX.test(String(title || '').trim());
}

function isDeprecatedTitle(title) {
    const stripped = String(title || '').replace(/\.md$/i, '').trim();
    if (!stripped) return false;
    return DEPRECATED_TITLE_TAG.test(stripped);
}

function isDeprecatedDocHeader(markdown) {
    const normalized = String(markdown || '').replace(/\r\n?/g, '\n');
    if (!normalized.trim()) return false;
    const rawLines = normalized.split('\n');
    let charCount = 0;
    for (let i = 0; i < rawLines.length && i < HEADER_MAX_LINES && charCount < HEADER_MAX_CHARS; i += 1) {
        const rawLine = rawLines[i];
        if (/^##\s/.test(rawLine)) break;
        const slice = rawLine.slice(0, Math.max(0, HEADER_MAX_CHARS - charCount));
        charCount += slice.length + 1;
        const line = slice.replace(/^\s*(?:>\s*|[-*]\s*|\*\*|__)+/, '').replace(/(?:\*\*|__)+/g, '').trim();
        if (!line) continue;
        if (NEGATED_DEPRECATED.test(line)) continue;
        if (DEPRECATED_STATUS_FIELD.test(line)) return true;
        if (REPLACEMENT_SENTENCE.test(line)) continue;
        if (SELF_DEPRECATED_STATEMENT.test(line)) return true;
    }
    return false;
}

function isDeprecatedDocument(fileName, markdown) {
    return isDeprecatedTitle(fileName) || isDeprecatedDocHeader(markdown);
}

const SHARED_POLICY_RULES = [
    '标题以“官网-”开头的摘录是官网资料，只作补充；与其他摘录（客服处理手册）说法不一致时，以手册为准。',
    '以“客户这封邮件的原文”为准：逐一回应其中提出的每个具体问题，并补齐影响结论成立的前提条件、适用渠道、例外情况和必要操作步骤，不要为了凑短而删掉关键条件或步骤。',
    '手册规定了处理顺序时（例如先挽留、再降级/退款），按顺序判断当前该走哪一步：只有客户在原文中明确拒绝了上一步的方案，才进入下一步；客户表示可以接受、在犹豫或追问方案细节时，停留在当前方案，先确认细节，不要主动提出下一步方案。',
    '绝不编造退款、政策、价格、时效或承诺；绝不把未经后台核实的账户、订阅、付款、订单或退款状态当作事实。',
    '标注为“已废弃/已作废/已停用/deprecated/obsolete”的文档或规则不得采信，即使出现在摘录中也不得作为依据。',
];

module.exports = {
    isOfficialSiteTitle,
    isDeprecatedTitle,
    isDeprecatedDocHeader,
    isDeprecatedDocument,
    SHARED_POLICY_RULES,
};
