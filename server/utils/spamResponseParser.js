/**
 * Robust extraction of the spam classification JSON object from a model answer.
 *
 * Reasoning models wrap the answer in prose, fences or repeated examples, and a
 * greedy `/\{[\s\S]*\}/` match swallows everything between the first and last brace.
 * This scanner walks balanced `{…}` objects and returns the first one that parses
 * as JSON and carries a boolean `isLegitimate`.
 */

const CODE_FENCE_RE = /```[^\n`]*\n?([\s\S]*?)```/g;

/**
 * Strip Markdown code fences, keeping their inner content. Unclosed trailing fences
 * are dropped by the non-greedy match, so the text after them still gets scanned.
 */
function stripCodeFences(text) {
    const raw = String(text || '');
    if (!raw.includes('```')) return raw;
    let out = '';
    let last = 0;
    for (const match of raw.matchAll(CODE_FENCE_RE)) {
        out += `${raw.slice(last, match.index)}${match[1]}`;
        last = match.index + match[0].length;
    }
    return `${out}${raw.slice(last)}`;
}

function findBalancedObject(text, start) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < text.length; index += 1) {
        const char = text[index];
        if (inString) {
            if (escaped) escaped = false;
            else if (char === '\\') escaped = true;
            else if (char === '"') inString = false;
            continue;
        }
        if (char === '"') inString = true;
        else if (char === '{') depth += 1;
        else if (char === '}') {
            depth -= 1;
            if (depth === 0) return text.slice(start, index + 1);
            if (depth < 0) return null;
        }
    }
    return null;
}

/**
 * @param {string} content raw model answer
 * @returns {object|null} first balanced JSON object containing a boolean `isLegitimate`
 */
function extractSpamClassificationJson(content) {
    const text = stripCodeFences(content);
    if (!text.includes('{')) return null;
    for (let index = text.indexOf('{'); index !== -1; index = text.indexOf('{', index + 1)) {
        const candidate = findBalancedObject(text, index);
        if (!candidate) continue;
        let parsed;
        try {
            parsed = JSON.parse(candidate);
        } catch {
            continue;
        }
        if (parsed && typeof parsed === 'object' && typeof parsed.isLegitimate === 'boolean') return parsed;
    }
    return null;
}

module.exports = { extractSpamClassificationJson };
