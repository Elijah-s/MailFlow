'use strict';

// 剥离模型直接写在正文中的成对或开头未闭合 <think> 推理标签，避免污染译文或破坏 JSON 截取
function stripThinkingBlocks(text) {
    return String(text || '')
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .replace(/^\s*<think>[\s\S]*$/i, '')
        .trim();
}

// Providers often wrap JSON in a code fence or add a sentence around it.
function extractJson(text) {
    const rawTrimmed = String(text || '').trim();
    // 优先直接解析原始合法 JSON，避免误改字段值中本就合法的 <think> 字面量
    try { return JSON.parse(rawTrimmed); } catch { /* 原始文本非纯 JSON，再剥离思考块后容错提取 */ }
    const trimmed = stripThinkingBlocks(rawTrimmed);
    try { return JSON.parse(trimmed); } catch { /* try the tolerant forms below */ }
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) { try { return JSON.parse(fenced[1]); } catch { /* fall through */ } }
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(trimmed.slice(start, end + 1));
    throw new SyntaxError('no JSON object');
}

module.exports = { extractJson, stripThinkingBlocks };
