'use strict';

const PLACEHOLDER_PREFIX = '\uE000MM';
const PLACEHOLDER_SUFFIX = '\uE001';
const URL_CHAR_RE = /^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]$/;
const TRAILING_URL_PUNCT_RE = /[.,;:!?]$/;
const WRAPPER_DELIMS = ['***', '**', '*', '__', '_', '~~'];
const WORD_OR_DIGIT_RE = /[\p{L}\p{N}]/u;

function normalizeUrlForCompare(value) {
    return String(value || '')
        .trim()
        .replace(/^https?:\/\//i, '')
        .replace(/\/+$/, '')
        .toLowerCase();
}

function stripOuterBlockChrome(text) {
    if (typeof text !== 'string') return text;
    let current = text.replace(/\r\n?/g, '\n').trim();
    if (!current) return '';

    for (let pass = 0; pass < 3; pass++) {
        let next = current;
        // Standalone fence delimiter lines (e.g. ``` or ```text)
        next = next.replace(/^[ \t]*```[ \t]*[A-Za-z0-9_-]*[ \t]*(?:\n|$)/gm, '');
        // Standalone horizontal rule lines (***, ****, ___, etc.)
        next = next.replace(/^[ \t]*(?:\*[ \t]*){3,}(?:\n|$)/gm, '');
        next = next.replace(/^[ \t]*(?:_[ \t]*){3,}(?:\n|$)/gm, '');
        next = next.trim();
        if (next === current) break;
        current = next;
    }

    return current;
}

function expandAndProtectMarkdownLinks(text, protect) {
    let out = '';
    let i = 0;

    while (i < text.length) {
        if (text[i] === '[') {
            let closeBracket = -1;
            for (let k = i + 1; k < text.length; k++) {
                const ch = text[k];
                if (ch === '\n' || ch === '[') break;
                if (ch === ']') {
                    closeBracket = k;
                    break;
                }
            }

            if (closeBracket > i + 1 && text[closeBracket + 1] === '(') {
                const urlStart = closeBracket + 2;
                const rest = text.slice(urlStart);
                if (/^https?:\/\//i.test(rest)) {
                    let depth = 1;
                    let urlEnd = -1;
                    for (let j = urlStart; j < text.length; j++) {
                        const ch = text[j];
                        if (ch === '\n' || /\s/.test(ch) || ch === '<' || ch === '>') {
                            break;
                        }
                        if (ch === '(') {
                            depth++;
                        } else if (ch === ')') {
                            depth--;
                            if (depth === 0) {
                                urlEnd = j;
                                break;
                            }
                        }
                    }

                    if (urlEnd > urlStart) {
                        const rawLabel = text.slice(i + 1, closeBracket).trim();
                        const url = text.slice(urlStart, urlEnd);
                        const token = protect(url);
                        const strippedLabel = rawLabel.replace(/^[*_~`]+|[*_~`]+$/g, '').trim();
                        if (!strippedLabel || normalizeUrlForCompare(strippedLabel) === normalizeUrlForCompare(url)) {
                            out += token;
                        } else {
                            out += `${rawLabel} (${token})`;
                        }
                        i = urlEnd + 1;
                        continue;
                    }
                }
            }
        }

        out += text[i];
        i++;
    }

    return out;
}

function protectStandaloneUrls(text, protect) {
    let out = '';
    let i = 0;

    while (i < text.length) {
        if ((text[i] === 'h' || text[i] === 'H') && /^https?:\/\//i.test(text.slice(i, i + 8))) {
            let end = i;
            let parenDepth = 0;
            while (end < text.length) {
                const ch = text[end];
                if (!URL_CHAR_RE.test(ch)) break;
                if (ch === '(') {
                    parenDepth++;
                } else if (ch === ')') {
                    if (parenDepth === 0) break;
                    parenDepth--;
                }
                end++;
            }

            let rawUrl = text.slice(i, end);
            // Strip trailing sentence punctuation first
            while (rawUrl.length > 0 && TRAILING_URL_PUNCT_RE.test(rawUrl)) {
                rawUrl = rawUrl.slice(0, -1);
                end--;
            }
            // Strip at most ONE longest matching outer Markdown wrapper (preserves trailing * inside ?filter=*abc*)
            for (const delim of WRAPPER_DELIMS) {
                if (out.endsWith(delim) && rawUrl.endsWith(delim) && rawUrl.length > delim.length) {
                    rawUrl = rawUrl.slice(0, -delim.length);
                    end -= delim.length;
                    break;
                }
            }
            // Trim any trailing sentence punctuation exposed inside the wrapper
            while (rawUrl.length > 0 && TRAILING_URL_PUNCT_RE.test(rawUrl)) {
                rawUrl = rawUrl.slice(0, -1);
                end--;
            }

            if (/^https?:\/\/\S/i.test(rawUrl)) {
                out += protect(rawUrl);
                i = end;
                continue;
            }
        }

        out += text[i];
        i++;
    }

    return out;
}

function protectEmailsAndMaskedTokens(text, protect) {
    let result = text;
    // Masked emails starting with 2+ stars ONLY at start of line or after whitespace (never after **Label:)
    result = result.replace(
        /(?<=^|\s)(\*{2,}[A-Za-z0-9._%*+-]*@[A-Za-z0-9.-]+\.[A-Za-z]{2,})(?![A-Za-z0-9-]|\*{2,})/g,
        match => protect(match),
    );
    // Standard, underscore, and inner-masked emails (e.g. __team__@example.com, j**n@example.com)
    result = result.replace(
        /[A-Za-z0-9._%+-][A-Za-z0-9._%*+-]*@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
        match => protect(match),
    );
    // 4+ consecutive stars (****1234, 1234****) and middle-masked / exponentiated digits (138****5678, 2**3)
    result = result.replace(
        /\*{4,}|(?<![A-Za-z0-9*])\d+\*{2,}\d+(?![A-Za-z0-9*])/g,
        match => protect(match),
    );
    // Standalone masked numbers with 2-3 leading stars followed by punctuation (not decimal/time/thousands) or EOL
    result = result.replace(
        /(?<![A-Za-z0-9*])\*{2,3}\d{2,}(?=$|[,.;:!?](?!\d)|[、，。；：！？)）\]】])/gm,
        match => protect(match),
    );
    return result;
}

function isInvalidStarPair(inner, prevChar, nextChar, hasLaterRun) {
    if (!inner || !inner.trim()) return true;
    if ((/\d/.test(prevChar) && /^\d/.test(inner)) || (/\d$/.test(inner) && /\d/.test(nextChar))) {
        return true;
    }
    // Only treat whitespace-before-closer as an opener when the span starts like a masked number
    if (/\s$/.test(inner) && /^\d+\b/.test(inner) && (/\d/.test(nextChar) || (hasLaterRun && WORD_OR_DIGIT_RE.test(nextChar)))) {
        return true;
    }
    // Two adjacent masked numbers separated by punctuation or text (e.g. **1234、**5678 or 尾号**1234、尾号**5678)
    if (/\d/.test(nextChar) && (/[\s,.;:/\\|、，；：-]$/.test(inner) || /^\d+\D/.test(inner))) {
        return true;
    }
    return false;
}

function stripStarEmphasisLine(line, starCount) {
    const runs = [];
    let i = 0;
    while (i < line.length) {
        if (line[i] === '*') {
            let end = i;
            while (end < line.length && line[end] === '*') end++;
            runs.push({ start: i, len: end - i });
            i = end;
        } else {
            i++;
        }
    }
    if (runs.length < 2) return line;

    let out = '';
    let cursor = 0;
    let r = 0;

    while (r < runs.length - 1) {
        const opener = runs[r];
        if (opener.len !== starCount) {
            r++;
            continue;
        }

        // Scan only to the next candidate closer of compatible length (strictly linear overall)
        let c = r + 1;
        while (c < runs.length && runs[c].len !== starCount && !(starCount === 2 && runs[c].len === 3)) {
            c++;
        }
        if (c >= runs.length) break;

        const closer = runs[c];
        const closeStart = closer.len === starCount ? closer.start : closer.start + 1;
        const inner = line.slice(opener.start + starCount, closeStart);
        const prevChar = opener.start > 0 ? line[opener.start - 1] : '';
        const nextChar = line[closeStart + starCount] || '';

        if ((closer.len === starCount && inner.includes('*'))
            || isInvalidStarPair(inner, prevChar, nextChar, c + 1 < runs.length)) {
            r = c;
            continue;
        }

        out += line.slice(cursor, opener.start);
        out += inner.trim();
        cursor = closeStart + starCount;
        r = c + 1;
    }

    if (cursor === 0) return line;
    out += line.slice(cursor);
    return out;
}

function stripStarEmphasis(text, starCount) {
    return text
        .split('\n')
        .map(line => stripStarEmphasisLine(line, starCount))
        .join('\n');
}

function stripPolishMarkdownFormatting(text) {
    if (typeof text !== 'string') return text;

    let current = stripOuterBlockChrome(text);
    if (!current) return '';

    const protectedTokens = [];
    const protect = (value) => {
        const key = `${PLACEHOLDER_PREFIX}${protectedTokens.length}${PLACEHOLDER_SUFFIX}`;
        protectedTokens.push(value);
        return key;
    };

    current = expandAndProtectMarkdownLinks(current, protect);
    current = protectStandaloneUrls(current, protect);
    current = protectEmailsAndMaskedTokens(current, protect);

    for (let pass = 0; pass < 5; pass++) {
        let next = current;

        // Same-line triple backtick code blocks preserve inner text
        next = next.replace(/```([^`\n]+?)```/g, '$1');
        // Standalone fence / HR lines exposed by inner cleanup
        next = stripOuterBlockChrome(next);
        // One or more repeated Markdown heading prefixes (preserves #12345 because space is required)
        next = next.replace(/^[ \t]{0,3}(?:#{1,6}[ \t]+)+/gm, '');
        // Leading asterisk bullet lists converted to plain hyphen bullets
        next = next.replace(/^([ \t]*)\*[ \t]+/gm, '$1- ');
        // Inline code
        next = next.replace(/`([^`\n]+)`/g, '$1');
        // Strikethrough
        next = next.replace(/~~([^~\n]+?)~~/g, (_, inner) => inner.trim());
        // Bold + italic (***...***) and Bold (**...**) via linear delimiter scanner
        next = stripStarEmphasis(next, 3);
        next = stripStarEmphasis(next, 2);
        // Double underscore bold (__...__) with ASCII alnum boundary
        next = next.replace(/(?<![A-Za-z0-9_\\])__([^_\n]+?)__(?![A-Za-z0-9_])/g, (_, inner) => inner.trim());
        // Single underscore italic (_..._) with ASCII alnum boundary
        next = next.replace(/(?<![A-Za-z0-9_\\])_([^\s_\n](?:[^_\n]*[^\s_\n])?)_(?![A-Za-z0-9_])/g, '$1');
        // Single asterisk italic (*...*) with ASCII alnum boundary
        next = next.replace(/(?<![A-Za-z0-9*\\])\*([^\s*\n](?:[^*\n]*[^\s*\n])?)\*(?![A-Za-z0-9*])/g, '$1');

        next = next.trim();
        if (next === current) break;
        current = next;
    }

    current = current.replace(
        new RegExp(`${PLACEHOLDER_PREFIX}(\\d+)${PLACEHOLDER_SUFFIX}`, 'g'),
        (_, idx) => protectedTokens[Number(idx)] ?? '',
    );

    return current.trim();
}

module.exports = {
    stripOuterBlockChrome,
    stripPolishMarkdownFormatting,
};
