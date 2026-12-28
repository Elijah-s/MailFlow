const PLACEHOLDER_PREFIX = '\uE000MM';
const PLACEHOLDER_SUFFIX = '\uE001';
const URL_CHAR_RE = /^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]$/;
const TRAILING_URL_PUNCT_RE = /[.,;:!?]$/;
const WRAPPER_DELIMS = ['***', '**', '*', '__', '_', '~~'] as const;
const WORD_OR_DIGIT_RE = /[\p{L}\p{N}]/u;
const DETECTED_LANG_PREFIX = '[DETECTED_LANGUAGE:';
const REPLY_MARKER = '<<<REPLY>>>';
const ZH_REVIEW_MARKER = '<<<ZH_REVIEW>>>';

function normalizeUrlForCompare(value: string): string {
    return value
        .trim()
        .replace(/^https?:\/\//i, '')
        .replace(/\/+$/, '')
        .toLowerCase();
}

function stripOuterBlockChrome(text: string): string {
    let current = String(text || '').replace(/\r\n?/g, '\n').trim();
    if (!current) return '';

    for (let pass = 0; pass < 3; pass++) {
        let next = current;
        next = next.replace(/^[ \t]*```[ \t]*[A-Za-z0-9_-]*[ \t]*(?:\n|$)/gm, '');
        next = next.replace(/^[ \t]*(?:\*[ \t]*){3,}(?:\n|$)/gm, '');
        next = next.replace(/^[ \t]*(?:_[ \t]*){3,}(?:\n|$)/gm, '');
        next = next.trim();
        if (next === current) break;
        current = next;
    }

    return current;
}

function expandAndProtectMarkdownLinks(text: string, protect: (value: string) => string): string {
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

function protectStandaloneUrls(text: string, protect: (value: string) => string): string {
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
            while (rawUrl.length > 0 && TRAILING_URL_PUNCT_RE.test(rawUrl)) {
                rawUrl = rawUrl.slice(0, -1);
                end--;
            }
            for (const delim of WRAPPER_DELIMS) {
                if (out.endsWith(delim) && rawUrl.endsWith(delim) && rawUrl.length > delim.length) {
                    rawUrl = rawUrl.slice(0, -delim.length);
                    end -= delim.length;
                    break;
                }
            }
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

function protectEmailsAndMaskedTokens(text: string, protect: (value: string) => string): string {
    let result = text;
    result = result.replace(
        /(?<=^|\s)(\*{2,}[A-Za-z0-9._%*+-]*@[A-Za-z0-9.-]+\.[A-Za-z]{2,})(?![A-Za-z0-9-]|\*{2,})/g,
        match => protect(match),
    );
    result = result.replace(
        /[A-Za-z0-9._%+-][A-Za-z0-9._%*+-]*@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
        match => protect(match),
    );
    result = result.replace(
        /\*{4,}|(?<![A-Za-z0-9*])\d+\*{2,}\d+(?![A-Za-z0-9*])/g,
        match => protect(match),
    );
    result = result.replace(
        /(?<![A-Za-z0-9*])\*{2,3}\d{2,}(?=$|[,.;:!?](?!\d)|[、，。；：！？)）\]】])/gm,
        match => protect(match),
    );
    return result;
}

function isInvalidStarPair(inner: string, prevChar: string, nextChar: string, hasLaterRun: boolean): boolean {
    if (!inner || !inner.trim()) return true;
    if ((/\d/.test(prevChar) && /^\d/.test(inner)) || (/\d$/.test(inner) && /\d/.test(nextChar))) {
        return true;
    }
    if (/\s$/.test(inner) && /^\d+\b/.test(inner) && (/\d/.test(nextChar) || (hasLaterRun && WORD_OR_DIGIT_RE.test(nextChar)))) {
        return true;
    }
    if (/\d/.test(nextChar) && (/[\s,.;:/\\|、，；：-]$/.test(inner) || /^\d+\D/.test(inner))) {
        return true;
    }
    return false;
}

function stripStarEmphasisLine(line: string, starCount: number): string {
    const runs: Array<{ start: number; len: number }> = [];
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

function stripStarEmphasis(text: string, starCount: number): string {
    return text
        .split('\n')
        .map(line => stripStarEmphasisLine(line, starCount))
        .join('\n');
}

function hideUnclosedStreamingTail(text: string): string {
    const lastNewline = text.lastIndexOf('\n');
    const prefix = lastNewline >= 0 ? text.slice(0, lastNewline + 1) : '';
    let tailLine = lastNewline >= 0 ? text.slice(lastNewline + 1) : text;

    // Handle mid-token **Team *VIP** just before the final closing * arrives
    tailLine = tailLine.replace(/(?<!\*)\*\*(?!\*)([^*\n]*\*[^*\n]*)\*\*$/, (_, inner: string) => inner.trim());

    // Hide explicit unclosed ** or *** prefix on the active streaming line (keep masked digits like **1234)
    const starMatches = Array.from(tailLine.matchAll(/(?<!\*)\*{2,3}(?!\*)/g));
    if (starMatches.length > 0) {
        const lastMatch = starMatches[starMatches.length - 1];
        const idx = lastMatch.index ?? -1;
        const marker = lastMatch[0];
        const prevChar = idx > 0 ? tailLine[idx - 1] : '';
        const after = tailLine.slice(idx + marker.length);
        const firstAfter = after[0] || '';
        const isDigitContext = /\d/.test(firstAfter) || (/\d/.test(prevChar) && !after);
        if (!isDigitContext) {
            let cleanedAfter = after;
            if (cleanedAfter.endsWith('*') && !cleanedAfter.endsWith('**')) {
                cleanedAfter = cleanedAfter.slice(0, -1);
            }
            tailLine = `${tailLine.slice(0, idx)}${cleanedAfter.trimStart()}`;
        }
    }

    const tildeIdx = tailLine.lastIndexOf('~~');
    if (tildeIdx >= 0) {
        let after = tailLine.slice(tildeIdx + 2);
        if (after.endsWith('~') && !after.endsWith('~~')) {
            after = after.slice(0, -1);
        }
        tailLine = `${tailLine.slice(0, tildeIdx)}${after.trimStart()}`;
    }

    const underMatches = Array.from(tailLine.matchAll(/(?<![A-Za-z0-9_\\])__(?!_)/g));
    if (underMatches.length > 0) {
        const lastMatch = underMatches[underMatches.length - 1];
        const idx = lastMatch.index ?? -1;
        let after = tailLine.slice(idx + 2);
        if (after.endsWith('_') && !after.endsWith('__')) {
            after = after.slice(0, -1);
        }
        tailLine = `${tailLine.slice(0, idx)}${after.trimStart()}`;
    }

    return `${prefix}${tailLine}`;
}

function stripLeadingSubjectLine(text: string): string {
    return text
        .replace(/^\s*(?:\*{0,2})(?:subject|主题|主題|件名|제목|betreff|objet|asunto|тема)(?:\*{0,2})\s*[:：][^\r\n]*(?:\r?\n+|$)/i, '')
        .trim();
}

export function stripPolishMarkdownPreview(
    text: string,
    options: { streaming?: boolean } = {},
): string {
    const streaming = options.streaming === true;
    let current = stripOuterBlockChrome(text);
    if (!current) return '';

    const protectedTokens: string[] = [];
    const protect = (value: string) => {
        const key = `${PLACEHOLDER_PREFIX}${protectedTokens.length}${PLACEHOLDER_SUFFIX}`;
        protectedTokens.push(value);
        return key;
    };

    current = expandAndProtectMarkdownLinks(current, protect);
    current = protectStandaloneUrls(current, protect);
    current = protectEmailsAndMaskedTokens(current, protect);

    for (let pass = 0; pass < 5; pass++) {
        let next = current;

        next = next.replace(/```([^`\n]+?)```/g, '$1');
        next = stripOuterBlockChrome(next);
        next = next.replace(/^[ \t]{0,3}(?:#{1,6}[ \t]+)+/gm, '');
        next = next.replace(/^([ \t]*)\*[ \t]+/gm, '$1- ');
        next = next.replace(/`([^`\n]+)`/g, '$1');
        next = next.replace(/~~([^~\n]+?)~~/g, (_, inner: string) => inner.trim());
        next = stripStarEmphasis(next, 3);
        next = stripStarEmphasis(next, 2);
        next = next.replace(/(?<![A-Za-z0-9_\\])__([^_\n]+?)__(?![A-Za-z0-9_])/g, (_, inner: string) => inner.trim());
        next = next.replace(/(?<![A-Za-z0-9_\\])_([^\s_\n](?:[^_\n]*[^\s_\n])?)_(?![A-Za-z0-9_])/g, '$1');
        next = next.replace(/(?<![A-Za-z0-9*\\])\*([^\s*\n](?:[^*\n]*[^\s*\n])?)\*(?![A-Za-z0-9*])/g, '$1');

        next = next.trim();
        if (next === current) break;
        current = next;
    }

    if (streaming) {
        current = hideUnclosedStreamingTail(current);
    }

    current = current.replace(
        new RegExp(`${PLACEHOLDER_PREFIX}(\\d+)${PLACEHOLDER_SUFFIX}`, 'g'),
        (_, idx: string) => protectedTokens[Number(idx)] ?? '',
    );

    return current.trim();
}

function stripTrailingMarkerPrefix(text: string, markers: string[]): string {
    const maxLen = Math.max(...markers.map(marker => marker.length)) - 1;
    const limit = Math.min(maxLen, text.length);
    for (let len = limit; len >= 1; len--) {
        const tail = text.slice(text.length - len);
        if (markers.some(marker => marker.startsWith(tail))) {
            return text.slice(0, text.length - len);
        }
    }
    return text;
}

export function parseSmartPolishStreamPreview(
    rawText: string,
    options: { stripLeadingSubject?: boolean; streaming?: boolean } = {},
): { reply: string; zhReview: string } {
    const streaming = options.streaming === true;
    const stripSubject = options.stripLeadingSubject === true;
    const normalized = String(rawText || '').replace(/\r\n?/g, '\n');

    const trimmedStart = normalized.trimStart();
    if (streaming && trimmedStart.startsWith('[') && !trimmedStart.includes(']')) {
        const upper = trimmedStart.toUpperCase();
        if (DETECTED_LANG_PREFIX.startsWith(upper) || upper.startsWith(DETECTED_LANG_PREFIX)) {
            return { reply: '', zhReview: '' };
        }
    }

    const cleaned = normalized.replace(/^\s*\[DETECTED_LANGUAGE:\s*[^\]]*\]\s*/i, '');
    const replyIdx = cleaned.indexOf(REPLY_MARKER);
    const zhIdx = cleaned.indexOf(ZH_REVIEW_MARKER);

    let replyRaw = '';
    let zhRaw = '';
    let replyStreaming = streaming;
    let zhStreaming = false;

    if (replyIdx >= 0 && zhIdx >= 0 && zhIdx > replyIdx) {
        replyRaw = cleaned.slice(replyIdx + REPLY_MARKER.length, zhIdx);
        zhRaw = cleaned.slice(zhIdx + ZH_REVIEW_MARKER.length);
        replyStreaming = false;
        zhStreaming = streaming;
    } else if (zhIdx >= 0) {
        replyRaw = cleaned.slice(0, zhIdx).replace(REPLY_MARKER, '');
        zhRaw = cleaned.slice(zhIdx + ZH_REVIEW_MARKER.length);
        replyStreaming = false;
        zhStreaming = streaming;
    } else if (replyIdx >= 0) {
        const afterReply = cleaned.slice(replyIdx + REPLY_MARKER.length);
        replyRaw = streaming ? stripTrailingMarkerPrefix(afterReply, [ZH_REVIEW_MARKER]) : afterReply;
        replyStreaming = streaming;
    } else {
        replyRaw = streaming ? stripTrailingMarkerPrefix(cleaned, [REPLY_MARKER, ZH_REVIEW_MARKER]) : cleaned;
        replyStreaming = streaming;
    }

    const finalizeSection = (raw: string, isSectionStreaming: boolean) => {
        let out = stripPolishMarkdownPreview(raw, { streaming: isSectionStreaming });
        if (stripSubject) {
            out = stripLeadingSubjectLine(out);
        }
        return out;
    };

    return {
        reply: finalizeSection(replyRaw, replyStreaming),
        zhReview: zhRaw ? finalizeSection(zhRaw, zhStreaming) : '',
    };
}
