'use strict';

const { isOfficialSiteTitle, isDeprecatedTitle, isDeprecatedDocHeader } = require('./policyRules');

// A short table of contents (document names and their question headings) plus a memory-bounded section index
// per knowledge base, so question extraction can phrase searches in the manual's words and retrieval can
// restore full policy sections (including contiguous multi-section spans and shared parent ## preconditions)
// without extra network downloads.
const TTL_MS = 5 * 60 * 1000;
const PARTIAL_TTL_MS = 60 * 1000;
const MAX_CATALOG_CHARS = 12000;
const MAX_LINE_CHARS = 600;
const MAX_SECTION_CHARS = 2000;
const MAX_IMAGES_PER_REFERENCE = 4;
const MAX_CACHED_DOC_CHARS = 200000;
const MAX_CACHED_KB_CHARS = 2000000;
const EMPTY_PARSED = Object.freeze({ cleaned: '', docHeader: null, blocks: [], preambles: [], sections: [], totalChars: 0 });
const DATA_IMAGE_MARKDOWN = /!\[[^\]]*\]\(data:[^)]+\)/gi;
const ANY_IMAGE_MARKDOWN = /!\[[^\]]*\]\([^)]*\)/g;
const IMAGE_REF = /!\[[^\]]*\]\((resource:\/\/[0-9A-Za-z_-]{22})\)/g;
const IMPORTANT_PARAGRAPH_HINT = /注意|例外|前提|条件|仅限|不适用|不支持|限制|步骤|操作|入口|通道|渠道|免费|付费|订阅|取消|有效期|永久|apple|google|app\s*store|web|网页|^[0-9]+[.、)]|^[-*]\s/im;
const DOC_HEADER_META_LINE = /^(?:#\s+|>\s*(?:来源|适用|产品|更新|版本|说明|注意|分类|标签|渠道|范围)[:：]?|[-*]\s*(?:适用|产品|来源)[:：])/;

function cleanSectionMarkdown(text) {
    return String(text || '').replace(/\r\n?/g, '\n').replace(DATA_IMAGE_MARKDOWN, '').replace(/\n{3,}/g, '\n\n').trim();
}

function normalizeForMatch(text) {
    return String(text || '')
        .replace(ANY_IMAGE_MARKDOWN, ' ')
        .replace(/^#+\s*/gm, '')
        .replace(/[*_`~>|]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
}

function extractImageRefs(text) {
    return [...new Set([...String(text || '').matchAll(IMAGE_REF)].map(match => match[1]))];
}

function matchLines(text, minLength = 10) {
    return String(text || '')
        .replace(ANY_IMAGE_MARKDOWN, ' ')
        .split('\n')
        .map(line => normalizeForMatch(line))
        .filter(line => line.length >= minLength);
}

function stripExt(name) {
    return String(name || '').replace(/\.md$/i, '').trim().toLowerCase();
}

// Build a normalized string for contiguous substring search while keeping exact character offsets back to source text.
// Preserves all words, heading titles, negation clauses, numbers, and line order; normalizes whitespace, image markdown,
// line-leading heading hashes, and inline emphasis markers.
function normalizeWithOffsets(text) {
    const src = String(text || '');
    const mask = new Uint8Array(src.length);
    for (const match of src.matchAll(ANY_IMAGE_MARKDOWN)) {
        const start = match.index ?? 0;
        for (let i = start; i < start + match[0].length; i += 1) mask[i] = 1;
    }
    const chars = [];
    const offsets = [];
    let atLineStart = true;
    let inHeadingPrefix = false;
    let lastWasSpace = true;

    for (let i = 0; i < src.length; i += 1) {
        if (mask[i]) {
            if (!lastWasSpace) {
                chars.push(' ');
                offsets.push(i);
                lastWasSpace = true;
            }
            continue;
        }
        const ch = src[i];
        if (ch === '\n' || ch === '\r') {
            atLineStart = true;
            inHeadingPrefix = false;
            if (!lastWasSpace) {
                chars.push(' ');
                offsets.push(i);
                lastWasSpace = true;
            }
            continue;
        }
        if (atLineStart) {
            if (ch === ' ' || ch === '\t') continue;
            if (ch === '#') {
                inHeadingPrefix = true;
                atLineStart = false;
                continue;
            }
            atLineStart = false;
        } else if (inHeadingPrefix) {
            if (ch === '#') continue;
            if (ch === ' ' || ch === '\t') {
                inHeadingPrefix = false;
                continue;
            }
            inHeadingPrefix = false;
        }
        if (ch === '*' || ch === '_' || ch === '`' || ch === '~' || ch === '>' || ch === '|' || /\s/.test(ch)) {
            if (!lastWasSpace) {
                chars.push(' ');
                offsets.push(i);
                lastWasSpace = true;
            }
            continue;
        }
        chars.push(ch.toLowerCase());
        offsets.push(i);
        lastWasSpace = false;
    }
    while (chars.length && chars[chars.length - 1] === ' ') {
        chars.pop();
        offsets.pop();
    }
    return { norm: chars.join(''), offsets };
}

function findUniqueSpanInText(normDoc, docOffsets, queryText) {
    const { norm: normQuery } = normalizeWithOffsets(queryText);
    if (normQuery.length < 12) return null;
    const first = normDoc.indexOf(normQuery);
    if (first < 0) return null;
    const second = normDoc.indexOf(normQuery, first + 1);
    if (second >= 0) return null;
    const origStart = docOffsets[first];
    const origEnd = docOffsets[first + normQuery.length - 1] + 1;
    if (!Number.isFinite(origStart) || !Number.isFinite(origEnd) || origEnd <= origStart) return null;
    return { origStart, origEnd };
}

function parseSections(fileName, markdown) {
    const cleaned = cleanSectionMarkdown(markdown);
    if (!cleaned || cleaned.length > MAX_CACHED_DOC_CHARS) {
        return { cleaned: '', docHeader: null, blocks: [], preambles: [], sections: [], totalChars: 0 };
    }

    const rawLines = cleaned.split('\n');
    const lineSpans = [];
    let cursor = 0;
    for (let i = 0; i < rawLines.length; i += 1) {
        const text = rawLines[i];
        const start = cursor;
        const end = start + text.length;
        lineSpans.push({ text, start, end });
        cursor = end + 1;
    }

    const preambles = [];
    const sections = [];
    const blocks = [];
    let totalChars = cleaned.length;
    let docHeader = null;
    let currentH2 = null;
    let currentH3 = null;
    let inFence = false;
    let fenceChar = '';
    let firstH2Start = -1;

    const ensureH2PreambleBlock = (h2, preambleEnd) => {
        if (h2.preambleBlockIndex !== null) return h2.preambleBlockIndex;
        const preambleText = h2.preambleLines.join('\n').trim();
        if (preambleText) {
            h2.preambleIndex = preambles.length;
            preambles.push({ text: preambleText, normalized: normalizeForMatch(preambleText) });
            totalChars += preambleText.length;
        } else {
            h2.preambleIndex = -1;
        }
        const blockIdx = blocks.length;
        blocks.push({
            blockIndex: blockIdx,
            kind: 'h2Preamble',
            start: h2.start,
            end: preambleEnd,
            heading: h2.heading,
            parentHeading: '',
            parentBlockIndex: -1,
            preambleIndex: h2.preambleIndex,
            excluded: h2.excluded,
        });
        h2.preambleBlockIndex = blockIdx;
        return blockIdx;
    };

    const pushH3 = (endOffset) => {
        if (!currentH3 || !currentH2) return;
        const body = currentH3.lines.join('\n').trim();
        const excluded = currentH2.excluded || currentH3.heading.toLowerCase() === 'summary';
        const blockIdx = blocks.length;
        blocks.push({
            blockIndex: blockIdx,
            kind: 'h3',
            start: currentH3.start,
            end: endOffset,
            heading: currentH3.heading,
            parentHeading: currentH2.heading,
            parentBlockIndex: currentH2.preambleBlockIndex,
            preambleIndex: currentH2.preambleIndex,
            excluded,
        });
        if (!excluded && body) {
            const normalized = normalizeForMatch(`${currentH3.heading}\n${body}`);
            sections.push({
                index: sections.length,
                blockIndex: blockIdx,
                heading: currentH3.heading,
                parentHeading: currentH2.heading,
                preambleIndex: currentH2.preambleIndex,
                body,
                normalized,
            });
            totalChars += body.length + currentH3.heading.length;
        }
        currentH3 = null;
    };

    const pushH2 = (endOffset) => {
        if (!currentH2) return;
        if (currentH3) {
            pushH3(endOffset);
        }
        const preamble = currentH2.preambleLines.join('\n').trim();
        if (!currentH2.hasH3) {
            const blockIdx = blocks.length;
            blocks.push({
                blockIndex: blockIdx,
                kind: 'h2',
                start: currentH2.start,
                end: endOffset,
                heading: currentH2.heading,
                parentHeading: '',
                parentBlockIndex: -1,
                preambleIndex: -1,
                excluded: currentH2.excluded,
            });
            if (!currentH2.excluded && preamble) {
                const normalized = normalizeForMatch(`${currentH2.heading}\n${preamble}`);
                sections.push({
                    index: sections.length,
                    blockIndex: blockIdx,
                    heading: currentH2.heading,
                    parentHeading: '',
                    preambleIndex: -1,
                    body: preamble,
                    normalized,
                });
                totalChars += preamble.length + currentH2.heading.length;
            }
        } else if (!currentH2.excluded && preamble) {
            // Keep parent preamble accessible as a standalone section for single-section fallback if chunk hits only preamble.
            const normalized = normalizeForMatch(`${currentH2.heading}\n${preamble}`);
            sections.push({
                index: sections.length,
                blockIndex: currentH2.preambleBlockIndex,
                heading: currentH2.heading,
                parentHeading: '',
                preambleIndex: -1,
                body: preamble,
                normalized,
            });
            totalChars += preamble.length + currentH2.heading.length;
        }
        currentH2 = null;
    };

    for (let i = 0; i < lineSpans.length; i += 1) {
        const { text: line, start, end } = lineSpans[i];
        const fence = line.match(/^\s*(`{3,}|~{3,})/);
        if (fence) {
            const ch = fence[1][0];
            if (!inFence) { inFence = true; fenceChar = ch; }
            else if (ch === fenceChar) { inFence = false; fenceChar = ''; }
            if (currentH3) currentH3.lines.push(line);
            else if (currentH2) currentH2.preambleLines.push(line);
            continue;
        }
        if (!inFence) {
            const h2 = line.match(/^##\s+(.+?)\s*$/);
            if (h2) {
                const prevEnd = i > 0 ? lineSpans[i - 1].end : start;
                if (firstH2Start < 0) firstH2Start = start;
                pushH2(prevEnd);
                const heading = h2[1].trim();
                currentH2 = {
                    heading,
                    start,
                    preambleLines: [],
                    preambleIndex: -1,
                    preambleBlockIndex: null,
                    hasH3: false,
                    excluded: heading.toLowerCase() === 'summary',
                };
                continue;
            }
            const h3 = line.match(/^###\s+(.+?)\s*$/);
            if (h3 && currentH2) {
                const prevEnd = i > 0 ? lineSpans[i - 1].end : start;
                if (!currentH2.hasH3) {
                    currentH2.hasH3 = true;
                    ensureH2PreambleBlock(currentH2, prevEnd);
                } else {
                    pushH3(prevEnd);
                }
                currentH3 = { heading: h3[1].trim(), start, lines: [] };
                continue;
            }
        }
        if (currentH3) currentH3.lines.push(line);
        else if (currentH2) currentH2.preambleLines.push(line);
        void end;
    }
    pushH2(cleaned.length);

    if (firstH2Start > 0) {
        const headerText = cleaned.slice(0, firstH2Start).trim();
        if (headerText) {
            const headerLines = headerText.split('\n').map(l => l.trim()).filter(Boolean);
            docHeader = {
                start: 0,
                end: firstH2Start,
                text: headerText,
                lines: headerLines,
                normalizedLines: headerLines.map(l => normalizeForMatch(l)),
                hasApplicabilityCondition: headerLines.some(l => IMPORTANT_PARAGRAPH_HINT.test(l) && !/^#\s+/.test(l)),
            };
        }
    }

    if (!sections.length && !blocks.length && cleaned.length <= MAX_SECTION_CHARS) {
        const title = String(fileName || '').replace(/\.md$/i, '').trim() || '文档内容';
        blocks.push({
            blockIndex: 0,
            kind: 'h2',
            start: 0,
            end: cleaned.length,
            heading: title,
            parentHeading: '',
            parentBlockIndex: -1,
            preambleIndex: -1,
            excluded: false,
        });
        sections.push({
            index: 0,
            blockIndex: 0,
            heading: title,
            parentHeading: '',
            preambleIndex: -1,
            body: cleaned,
            normalized: normalizeForMatch(cleaned),
        });
        totalChars += cleaned.length;
    }

    return { cleaned, docHeader, blocks, preambles, sections, totalChars, _normCache: null };
}

function getNormIndex(parsed) {
    if (!parsed || !parsed.cleaned) return null;
    if (!parsed._normCache) {
        parsed._normCache = normalizeWithOffsets(parsed.cleaned);
    }
    return parsed._normCache;
}

function sectionFullText(section, preambles) {
    const parentPreamble = section.preambleIndex >= 0 ? (preambles[section.preambleIndex]?.text || '') : '';
    if (section.parentHeading) {
        return [
            `## ${section.parentHeading}`,
            parentPreamble,
            `### ${section.heading}`,
            section.body,
        ].filter(Boolean).join('\n\n');
    }
    return `## ${section.heading}\n\n${section.body}`;
}

function sectionNormalizedFull(section, preambles) {
    const preambleNorm = section.preambleIndex >= 0 ? (preambles[section.preambleIndex]?.normalized || '') : '';
    return [normalizeForMatch(section.parentHeading), preambleNorm, section.normalized].filter(Boolean).join(' ');
}

function allMeaningfulLinesPresent(chunkContent, targetNormalized) {
    // Guard against cross-section chunks: even short critical clauses (e.g. "不允许退款", 5 chars) must survive.
    const lines = matchLines(chunkContent, 4);
    if (!lines.length) return true;
    return lines.every(line => targetNormalized.includes(line));
}

function stripProvableDocHeaderPrefix(chunkContent, docHeader) {
    if (!docHeader || !docHeader.lines?.length) return null;
    const rawLines = String(chunkContent || '').replace(/\r\n?/g, '\n').split('\n');
    const stripped = [];
    let headerCursor = 0;
    let idx = 0;
    while (idx < rawLines.length) {
        const trimmed = rawLines[idx].trim();
        if (!trimmed) {
            idx += 1;
            continue;
        }
        const normLine = normalizeForMatch(trimmed);
        // Only strip leading lines that provably match this document's own header lines in order,
        // and look like known document title / metadata prefix lines (never strip arbitrary body quote lines).
        let matchedAt = -1;
        for (let h = headerCursor; h < docHeader.normalizedLines.length; h += 1) {
            if (docHeader.normalizedLines[h] === normLine && DOC_HEADER_META_LINE.test(docHeader.lines[h])) {
                matchedAt = h;
                break;
            }
        }
        if (matchedAt >= 0) {
            stripped.push(docHeader.lines[matchedAt]);
            headerCursor = matchedAt + 1;
            idx += 1;
            continue;
        }
        break;
    }
    if (!stripped.length) return null;
    const remainder = rawLines.slice(idx).join('\n').trim();
    if (!remainder) return null;
    return { strippedLines: stripped, remainder };
}

function buildSpanExpansion(parsed, origStart, origEnd, injectedHeaderLines = null) {
    const blocks = parsed?.blocks || [];
    if (!blocks.length) return null;

    const overlapping = [];
    for (let i = 0; i < blocks.length; i += 1) {
        const block = blocks[i];
        if (block.end > origStart && block.start < origEnd) {
            overlapping.push(i);
        }
    }
    if (!overlapping.length) return null;

    const firstIdx = overlapping[0];
    const lastIdx = overlapping[overlapping.length - 1];
    // Never expand across an excluded section (such as ## Summary).
    for (let i = firstIdx; i <= lastIdx; i += 1) {
        if (blocks[i].excluded) return null;
    }

    const firstBlock = blocks[firstIdx];
    const lastBlock = blocks[lastIdx];
    const spanStart = firstBlock.start;
    const spanEnd = lastBlock.end;

    // Reject if the chunk matched only a bare heading line with no actual content body inside the touched blocks.
    const matchedRaw = parsed.cleaned.slice(origStart, origEnd).trim();
    const matchedNonHeadingLines = matchedRaw
        .split('\n')
        .map(l => l.trim())
        .filter(l => l && !/^#{1,6}\s+/.test(l));
    if (!matchedNonHeadingLines.length) return null;

    const parts = [];
    // Keep doc header when the chunk starts at the document header, or re-attach provable stripped header / doc-level conditions once.
    const includesDocStart = origStart < firstBlock.start && parsed.docHeader;
    if (includesDocStart) {
        parts.push(parsed.docHeader.text);
    } else if (injectedHeaderLines?.length) {
        const headerBlock = parsed.docHeader?.hasApplicabilityCondition && parsed.docHeader.text.length <= 350
            ? parsed.docHeader.text
            : injectedHeaderLines.join('\n');
        if (headerBlock) parts.push(headerBlock);
    }

    // If the first touched block is an h3 whose parent h2Preamble is outside [firstIdx..lastIdx], prepend full parent heading + preamble once.
    if (firstBlock.kind === 'h3' && firstBlock.parentBlockIndex >= 0 && firstBlock.parentBlockIndex < firstIdx) {
        const parentBlock = blocks[firstBlock.parentBlockIndex];
        if (parentBlock && !parentBlock.excluded) {
            const parentText = parsed.cleaned.slice(parentBlock.start, parentBlock.end).trim();
            if (parentText) parts.push(parentText);
        }
    }

    const bodySpanText = parsed.cleaned.slice(spanStart, spanEnd).trim();
    if (!bodySpanText) return null;
    parts.push(bodySpanText);

    const fullText = parts.join('\n\n').trim();
    const touchedHeadings = [];
    for (let i = firstIdx; i <= lastIdx; i += 1) {
        const b = blocks[i];
        if (b.kind === 'h3' && b.parentHeading) {
            const label = `${b.parentHeading} / ${b.heading}`;
            if (!touchedHeadings.includes(label)) touchedHeadings.push(label);
        } else if (b.heading) {
            if (!touchedHeadings.includes(b.heading)) touchedHeadings.push(b.heading);
        }
    }
    const sectionHeading = touchedHeadings.length <= 2
        ? touchedHeadings.join(' + ')
        : `${touchedHeadings[0]} 等 ${touchedHeadings.length} 节`;

    const singleSection = firstIdx === lastIdx
        ? parsed.sections.find(sec => sec.blockIndex === firstBlock.blockIndex) || null
        : null;

    const effectiveSpanStart = includesDocStart ? 0 : spanStart;
    return {
        spanKey: `${effectiveSpanStart}:${spanEnd}${injectedHeaderLines?.length ? ':hdr' : ''}`,
        spanStart: effectiveSpanStart,
        spanEnd,
        firstIdx,
        lastIdx,
        fullText,
        sectionHeading,
        singleSection,
        isMultiBlock: firstIdx !== lastIdx,
    };
}

function locateSection(parsed, chunkContent) {
    const sections = parsed?.sections;
    const preambles = parsed?.preambles || [];
    if (!Array.isArray(sections) || !sections.length) return null;
    const normChunk = normalizeForMatch(chunkContent);
    if (normChunk.length < 12) return null;

    const exactMatches = sections.filter(sec => {
        const normFull = sectionNormalizedFull(sec, preambles);
        return sec.normalized.includes(normChunk) || normFull.includes(normChunk);
    });
    if (exactMatches.length === 1) {
        const candidate = exactMatches[0];
        return allMeaningfulLinesPresent(chunkContent, sectionNormalizedFull(candidate, preambles)) ? candidate : null;
    }

    const chunkLines = matchLines(chunkContent, 10);
    const pool = exactMatches.length > 1 ? exactMatches : sections;
    if (!chunkLines.length) return null;

    const scored = pool.map(sec => {
        const normFull = sectionNormalizedFull(sec, preambles);
        let hits = 0;
        let hitChars = 0;
        let totalChars = 0;
        for (const line of chunkLines) {
            totalChars += line.length;
            if (normFull.includes(line)) {
                hits += 1;
                hitChars += line.length;
            }
        }
        const ratio = totalChars ? hitChars / totalChars : 0;
        const lineRatio = hits / chunkLines.length;
        return { sec, normFull, score: (ratio + lineRatio) / 2, hits };
    }).filter(item => item.score >= 0.6 && item.hits >= 1).sort((a, b) => b.score - a.score);

    if (!scored.length) return null;
    if (scored.length > 1 && scored[0].score - scored[1].score < 0.15) return null;
    const winner = scored[0];
    if (!allMeaningfulLinesPresent(chunkContent, winner.normFull)) return null;
    return winner.sec;
}

function locateChunkInDoc(parsed, chunkContent) {
    if (!parsed?.cleaned || !parsed.blocks?.length) return null;
    const normIndex = getNormIndex(parsed);
    if (!normIndex) return null;

    // 1) Primary path: unique contiguous substring match directly in source document text.
    const direct = findUniqueSpanInText(normIndex.norm, normIndex.offsets, chunkContent);
    if (direct) {
        const expansion = buildSpanExpansion(parsed, direct.origStart, direct.origEnd, null);
        if (expansion && allMeaningfulLinesPresent(chunkContent, normalizeForMatch(expansion.fullText))) {
            return expansion;
        }
    }

    // 2) Secondary path: chunk had this document's own provable header lines prepended to a mid-doc slice.
    const stripped = stripProvableDocHeaderPrefix(chunkContent, parsed.docHeader);
    if (stripped) {
        const afterStrip = findUniqueSpanInText(normIndex.norm, normIndex.offsets, stripped.remainder);
        if (afterStrip) {
            const expansion = buildSpanExpansion(parsed, afterStrip.origStart, afterStrip.origEnd, stripped.strippedLines);
            if (expansion && allMeaningfulLinesPresent(stripped.remainder, normalizeForMatch(expansion.fullText))) {
                return expansion;
            }
        }
    }

    // 3) Fallback path: original strict single-section matcher (only when unambiguous and all >=4-char lines belong to that section).
    const single = locateSection(parsed, chunkContent);
    if (!single) return null;
    const fullText = sectionFullText(single, parsed.preambles);
    if (!allMeaningfulLinesPresent(chunkContent, normalizeForMatch(fullText))) return null;
    const sectionHeading = single.parentHeading ? `${single.parentHeading} / ${single.heading}` : single.heading;
    const block = Number.isInteger(single.blockIndex) ? parsed.blocks[single.blockIndex] : null;
    return {
        spanKey: block ? `${block.start}:${block.end}` : `sec:${single.index}`,
        spanStart: block ? block.start : -1,
        spanEnd: block ? block.end : -1,
        firstIdx: block ? block.blockIndex : -1,
        lastIdx: block ? block.blockIndex : -1,
        fullText,
        sectionHeading,
        singleSection: single,
        isMultiBlock: false,
    };
}

function trimAtSentenceBoundary(text, maxChars) {
    if (text.length <= maxChars) return text;
    const slice = text.slice(0, maxChars);
    const lastStop = Math.max(slice.lastIndexOf('。'), slice.lastIndexOf('！'), slice.lastIndexOf('？'),
        slice.lastIndexOf('. '), slice.lastIndexOf('\n'), slice.lastIndexOf('；'));
    if (lastStop >= Math.floor(maxChars * 0.45)) return slice.slice(0, lastStop + 1).trim();
    return slice.trim();
}

function extractWindowAroundAnchor(paragraph, anchorContent, budget) {
    if (paragraph.length <= budget) return paragraph;
    const lines = matchLines(anchorContent, 4);
    const lowerPara = paragraph.toLowerCase();
    let hitPos = -1;
    let hitLen = 0;
    for (const line of lines) {
        const probe = line.slice(0, 60);
        const pos = lowerPara.indexOf(probe);
        if (pos >= 0) {
            hitPos = pos;
            hitLen = Math.min(line.length, paragraph.length - pos);
            break;
        }
    }
    if (hitPos < 0) return trimAtSentenceBoundary(paragraph, budget);
    const halfPadding = Math.max(0, Math.floor((budget - hitLen) / 2));
    let start = Math.max(0, hitPos - halfPadding);
    let end = Math.min(paragraph.length, start + budget);
    if (end - start < budget) start = Math.max(0, end - budget);
    if (start > 0) {
        const boundary = paragraph.slice(start, Math.min(hitPos, start + 120)).search(/[。！？；.\n]/);
        if (boundary >= 0) start += boundary + 1;
    }
    if (end < paragraph.length) {
        const tail = paragraph.slice(Math.max(hitPos + hitLen, end - 120), end);
        const lastStop = Math.max(tail.lastIndexOf('。'), tail.lastIndexOf('！'), tail.lastIndexOf('？'),
            tail.lastIndexOf('. '), tail.lastIndexOf('；'), tail.lastIndexOf('\n'));
        if (lastStop >= 0) end = Math.max(hitPos + hitLen, end - 120) + lastStop + 1;
    }
    const windowText = paragraph.slice(start, end).trim();
    return `${start > 0 ? '…' : ''}${windowText}${end < paragraph.length ? '…' : ''}`;
}

function anchorPreserved(outputText, anchorContent) {
    const normOut = normalizeForMatch(outputText);
    const lines = matchLines(anchorContent, 4);
    if (!lines.length) {
        const norm = normalizeForMatch(anchorContent);
        return !norm || normOut.includes(norm);
    }
    // Every meaningful line (>=4 chars, including short negation clauses like "不允许退款") AND both head+tail of long lines must survive.
    return lines.every(line => {
        if (normOut.includes(line)) return true;
        if (line.length > 80) {
            return normOut.includes(line.slice(0, 40)) && normOut.includes(line.slice(-40));
        }
        return false;
    });
}

function trimSectionSmart(section, preamblesOrChunk, anchorContentsArg, maxCharsArg) {
    // Support both signature (section, preambles, anchorContents, maxChars) and direct test signature (section, chunkContent, maxChars).
    let preambles = [];
    let anchorContents = [];
    let maxChars = MAX_SECTION_CHARS;
    if (Array.isArray(preamblesOrChunk)) {
        preambles = preamblesOrChunk;
        anchorContents = Array.isArray(anchorContentsArg) ? anchorContentsArg : [anchorContentsArg].filter(Boolean);
        maxChars = Number.isFinite(maxCharsArg) ? maxCharsArg : MAX_SECTION_CHARS;
    } else {
        anchorContents = preamblesOrChunk ? [preamblesOrChunk] : [];
        maxChars = Number.isFinite(anchorContentsArg) ? anchorContentsArg : MAX_SECTION_CHARS;
    }

    const fullText = sectionFullText(section, preambles);
    if (fullText.length <= maxChars) return { text: fullText, truncated: false };

    const parentPreamble = section.preambleIndex >= 0 ? (preambles[section.preambleIndex]?.text || '') : '';
    const headerParts = [];
    if (section.parentHeading) {
        headerParts.push(`## ${section.parentHeading}`);
        if (parentPreamble) {
            const preambleCap = Math.floor(maxChars * 0.45);
            if (parentPreamble.length > preambleCap) return null;
            headerParts.push(parentPreamble);
        }
        headerParts.push(`### ${section.heading}`);
    } else {
        headerParts.push(`## ${section.heading}`);
    }
    const header = headerParts.join('\n\n');
    const budget = Math.max(200, maxChars - header.length - 2);
    const paragraphs = section.body.split(/\n{2,}/).map(p => p.trim()).filter(Boolean);
    if (!paragraphs.length) return null;

    // Identify best matching paragraph for every anchor chunk hitting this section.
    const anchorHits = anchorContents.map(anchor => {
        const lines = matchLines(anchor, 4);
        let bestIdx = 0;
        let bestScore = -1;
        for (let i = 0; i < paragraphs.length; i += 1) {
            const norm = normalizeForMatch(paragraphs[i]);
            const score = lines.reduce((acc, line) => acc + (norm.includes(line) ? line.length : 0), 0);
            if (score > bestScore) { bestScore = score; bestIdx = i; }
        }
        return { anchor, index: bestIdx, score: bestScore };
    });

    const selectedTextByIndex = new Map();
    let used = 0;
    const perAnchorShare = Math.max(260, Math.floor(budget / Math.max(1, new Set(anchorHits.map(a => a.index)).size)));

    // First, reserve every matched anchor paragraph (windowing only if a single paragraph exceeds budget).
    for (const hit of anchorHits) {
        if (selectedTextByIndex.has(hit.index)) continue;
        const para = paragraphs[hit.index];
        const candidate = para.length <= budget - used
            ? para
            : extractWindowAroundAnchor(para, hit.anchor, Math.min(perAnchorShare, budget - used));
        const cost = candidate.length + (selectedTextByIndex.size ? 2 : 0);
        if (used + cost > budget) return null;
        selectedTextByIndex.set(hit.index, candidate);
        used += cost;
    }

    // Fill remaining budget with opening rule paragraph, then condition/exception/step paragraphs, then neighbors.
    const anchorIndices = [...selectedTextByIndex.keys()];
    const scoredRest = paragraphs
        .map((text, index) => ({
            index,
            text,
            isOpening: index === 0 ? 1 : 0,
            important: IMPORTANT_PARAGRAPH_HINT.test(text) ? 1 : 0,
            distance: Math.min(...anchorIndices.map(a => Math.abs(index - a))),
        }))
        .filter(item => !selectedTextByIndex.has(item.index))
        .sort((a, b) => {
            if (b.isOpening !== a.isOpening) return b.isOpening - a.isOpening;
            if (b.important !== a.important) return b.important - a.important;
            return a.distance - b.distance;
        });

    for (const item of scoredRest) {
        const cost = item.text.length + (selectedTextByIndex.size ? 2 : 0);
        if (used + cost > budget) continue;
        selectedTextByIndex.set(item.index, item.text);
        used += cost;
    }

    const body = [...selectedTextByIndex.keys()].sort((a, b) => a - b).map(i => selectedTextByIndex.get(i)).join('\n\n');
    const text = `${header}\n\n${body}`;
    // Guarantee no original hit (including short negation clauses and long line tails) was dropped by trimming.
    if (anchorContents.some(anchor => !anchorPreserved(text, anchor))) return null;
    return { text, truncated: true };
}

function outline(fileName, markdown) {
    const headings = [];
    let inFence = false;
    let fenceChar = '';
    for (const line of String(markdown || '').replace(/\r\n?/g, '\n').split('\n')) {
        const fence = line.match(/^\s*(`{3,}|~{3,})/);
        if (fence) {
            const ch = fence[1][0];
            if (!inFence) { inFence = true; fenceChar = ch; }
            else if (ch === fenceChar) { inFence = false; fenceChar = ''; }
            continue;
        }
        if (inFence) continue;
        if (/^#{2,3} /.test(line)) {
            const heading = line.replace(/^#+\s*/, '').trim();
            if (heading && heading.toLowerCase() !== 'summary') headings.push(heading);
        }
    }
    const name = String(fileName || '').replace(/\.md$/i, '');
    return `${name}：${headings.join('；')}`.slice(0, MAX_LINE_CHARS);
}

function createAbortError(reason) {
    if (reason instanceof Error && reason.name === 'AbortError') return reason;
    const error = new Error('The operation was aborted');
    error.name = 'AbortError';
    return error;
}

function assembleCatalogText(manualLines, officialLines, limit = MAX_CATALOG_CHARS) {
    const picked = [];
    let used = 0;
    for (const line of manualLines) {
        if (!line) continue;
        const cost = line.length + (picked.length ? 1 : 0);
        if (used + cost > limit) return picked.join('\n');
        picked.push(line);
        used += cost;
    }
    for (const line of officialLines) {
        if (!line) continue;
        const cost = line.length + (picked.length ? 1 : 0);
        if (used + cost > limit) break;
        picked.push(line);
        used += cost;
    }
    return picked.join('\n');
}

function renameOutlineLine(fileName, previousLine) {
    const name = String(fileName || '').replace(/\.md$/i, '');
    const sepIndex = String(previousLine || '').indexOf('：');
    const tail = sepIndex >= 0 ? String(previousLine).slice(sepIndex + 1) : '';
    return `${name}：${tail}`.slice(0, MAX_LINE_CHARS);
}

function createCatalog({ client = require('../knowledgeAdmin/weknoraWriteClient'), now = Date.now, logger = console } = {}) {
    const cache = new Map();
    const waiting = [];
    let active = 0;
    async function download(knowledgeId, signal) {
        if (signal?.aborted) throw createAbortError(signal.reason);
        if (active >= 3) {
            await new Promise((resolve, reject) => {
                const waiter = {
                    wake: () => {
                        signal?.removeEventListener('abort', onAbort);
                        resolve();
                    },
                };
                const onAbort = () => {
                    const idx = waiting.indexOf(waiter);
                    if (idx >= 0) waiting.splice(idx, 1);
                    reject(createAbortError(signal?.reason));
                };
                waiting.push(waiter);
                signal?.addEventListener('abort', onAbort, { once: true });
            });
        } else {
            active += 1;
        }
        try {
            if (signal?.aborted) throw createAbortError(signal.reason);
            const content = await client.downloadDocument({ knowledgeId, signal });
            if (signal?.aborted) throw createAbortError(signal.reason);
            return content;
        } finally {
            const next = waiting.shift();
            if (next) next.wake();
            else active -= 1;
        }
    }
    async function build(id, old, signal) {
        const docs = await client.listDocuments({ knowledgeBaseId: id, signal });
        if (signal?.aborted) throw createAbortError(signal.reason);
        const sorted = docs.filter(doc => !doc.parseStatus || doc.parseStatus === 'completed')
            .sort((a, b) => String(a.fileName).localeCompare(String(b.fileName)));
        const entries = await Promise.all(sorted.map(async doc => {
            const previous = old?.get(doc.knowledgeId);
            // 1) Unchanged healthy cache hit -> reuse directly.
            if (previous && !previous.downloadFailed && !previous.stale
                && doc.updatedAt && previous.version === doc.updatedAt && previous.name === doc.fileName) {
                return previous;
            }
            try {
                const markdown = await download(doc.knowledgeId, signal);
                const isOfficialSite = isOfficialSiteTitle(doc.fileName);
                const headerDeprecated = isDeprecatedDocHeader(markdown);
                const isDeprecated = isDeprecatedTitle(doc.fileName) || headerDeprecated;
                const parsed = (!isOfficialSite && !isDeprecated)
                    ? parseSections(doc.fileName, markdown)
                    : EMPTY_PARSED;
                return {
                    knowledgeBaseId: id,
                    knowledgeId: doc.knowledgeId,
                    version: doc.updatedAt || '',
                    latestVersion: doc.updatedAt || '',
                    name: doc.fileName,
                    line: outline(doc.fileName, markdown),
                    parsed,
                    isOfficialSite,
                    headerDeprecated,
                    isDeprecated,
                    stale: false,
                    downloadFailed: false,
                };
            } catch {
                if (signal?.aborted) throw createAbortError(signal.reason);
                // 2 & 3) Same (kb, knowledgeId) healthy previous -> reuse previous.parsed as stale.
                if (previous && !previous.downloadFailed
                    && previous.knowledgeBaseId === id && previous.knowledgeId === doc.knowledgeId) {
                    const renamed = previous.name !== doc.fileName;
                    const isOfficialSite = renamed ? isOfficialSiteTitle(doc.fileName) : Boolean(previous.isOfficialSite);
                    const isDeprecated = renamed
                        ? (isDeprecatedTitle(doc.fileName) || Boolean(previous.headerDeprecated))
                        : Boolean(previous.isDeprecated);
                    return {
                        ...previous,
                        name: doc.fileName,
                        line: renamed ? renameOutlineLine(doc.fileName, previous.line) : previous.line,
                        isOfficialSite,
                        isDeprecated,
                        latestVersion: doc.updatedAt || '',
                        stale: true,
                        downloadFailed: false,
                    };
                }
                // 5) New doc download failure -> isolated placeholder, never enters manualLines/officialLines/manualDocIds.
                return {
                    knowledgeBaseId: id,
                    knowledgeId: doc.knowledgeId,
                    version: '',
                    latestVersion: doc.updatedAt || '',
                    name: doc.fileName,
                    line: '',
                    parsed: EMPTY_PARSED,
                    isOfficialSite: isOfficialSiteTitle(doc.fileName),
                    headerDeprecated: false,
                    isDeprecated: isDeprecatedTitle(doc.fileName),
                    stale: true,
                    downloadFailed: true,
                };
            }
        }));
        if (signal?.aborted) throw createAbortError(signal.reason);

        const usableCount = entries.filter(entry => !entry.downloadFailed).length;
        if (sorted.length > 0 && usableCount === 0) {
            return null;
        }

        let cachedChars = 0;
        const docsMap = new Map();
        const manualLines = [];
        const officialLines = [];
        const manualDocIds = [];
        const manualDocs = [];
        const deprecatedIds = new Set();
        let staleDocCount = 0;
        let failedDocCount = 0;
        const stampParts = [];

        // 4) Deleted docs are excluded because docsMap is rebuilt strictly from current listDocuments output.
        for (let i = 0; i < sorted.length; i += 1) {
            const entry = entries[i];
            const docId = String(sorted[i].knowledgeId);
            const sectionSize = entry.parsed?.totalChars || 0;
            const storedEntry = (!entry.downloadFailed && cachedChars + sectionSize > MAX_CACHED_KB_CHARS)
                ? { ...entry, parsed: EMPTY_PARSED }
                : entry;
            if (!storedEntry.downloadFailed && storedEntry.parsed !== EMPTY_PARSED) {
                cachedChars += sectionSize;
            }
            docsMap.set(sorted[i].knowledgeId, storedEntry);

            if (storedEntry.downloadFailed) {
                failedDocCount += 1;
                stampParts.push(`${docId}@failed:${storedEntry.latestVersion || ''}`);
            } else if (storedEntry.stale) {
                staleDocCount += 1;
                stampParts.push(`${docId}@stale:${storedEntry.version || ''}->${storedEntry.latestVersion || ''}`);
            } else {
                stampParts.push(`${docId}@${storedEntry.version || ''}`);
            }

            if (storedEntry.isDeprecated) {
                deprecatedIds.add(docId);
                continue;
            }
            if (storedEntry.downloadFailed) continue;

            if (storedEntry.isOfficialSite) {
                officialLines.push(storedEntry.line);
            } else {
                manualLines.push(storedEntry.line);
                manualDocIds.push(docId);
                manualDocs.push({
                    knowledgeBaseId: id,
                    knowledgeId: docId,
                    fileName: storedEntry.name,
                    line: storedEntry.line,
                });
            }
        }

        const partialFailure = staleDocCount > 0 || failedDocCount > 0;
        const ttlMs = partialFailure ? PARTIAL_TTL_MS : TTL_MS;
        return {
            docs: docsMap,
            manualLines,
            officialLines,
            manualDocIds,
            manualDocs,
            deprecatedIds,
            staleDocCount,
            failedDocCount,
            partialFailure,
            ttlMs,
            versionStamp: stampParts.join(','),
            text: assembleCatalogText(manualLines, officialLines, MAX_CATALOG_CHARS),
        };
    }
    function loadKnowledgeBase(id, signal) {
        if (signal?.aborted) return Promise.reject(createAbortError(signal.reason));
        let entry = cache.get(id);
        if (entry?.result && now() - entry.at < (entry.result.ttlMs || TTL_MS)) return Promise.resolve(entry.result);
        if (!entry?.pending) {
            const old = entry?.result?.docs;
            entry = { controller: new AbortController(), users: 0 };
            cache.set(id, entry);
            entry.pending = build(id, old, entry.controller.signal).then(result => {
                if (cache.get(id) !== entry) return null;
                if (!result) {
                    cache.delete(id);
                    return null;
                }
                entry.at = now(); entry.result = result;
                return result;
            }).catch(() => {
                if (!entry.controller.signal.aborted) logger.warn?.('[Knowledge QA] Catalog unavailable');
                if (cache.get(id) === entry) cache.delete(id);
                entry.controller.abort();
                return null;
            }).finally(() => { entry.pending = null; });
        }
        entry.users++;
        return new Promise((resolve, reject) => {
            let done = false;
            const release = () => {
                done = true;
                signal?.removeEventListener('abort', abort);
                entry.users--;
                if (!entry.users && entry.pending && cache.get(id) === entry) {
                    cache.delete(id);
                    entry.controller.abort();
                }
            };
            const abort = () => { if (!done) { release(); reject(createAbortError(signal?.reason)); } };
            signal?.addEventListener('abort', abort, { once: true });
            entry.pending.then(result => { if (!done) { release(); resolve(result); } });
        });
    }
    let revision;
    async function syncRevision() {
        const shared = require('../sharedState');
        if (shared.split()) {
            const current = await shared.get('catalog-revision');
            if (current !== revision) { clear(); revision = current; }
        }
    }
    async function get(knowledgeBaseIds = [], signal) {
        await syncRevision();
        const ids = [...new Set((knowledgeBaseIds || []).filter(Boolean))];
        if (!ids.length) return '';
        const loaded = await Promise.all(ids.map(id => loadKnowledgeBase(id, signal)));
        const manualLines = [];
        const officialLines = [];
        for (const res of loaded) {
            if (!res) continue;
            if (Array.isArray(res.manualLines)) manualLines.push(...res.manualLines);
            if (Array.isArray(res.officialLines)) officialLines.push(...res.officialLines);
        }
        return assembleCatalogText(manualLines, officialLines, MAX_CATALOG_CHARS);
    }
    async function getMetadata(knowledgeBaseIds = [], signal) {
        await syncRevision();
        const ids = [...new Set((knowledgeBaseIds || []).filter(Boolean).map(String))];
        const manualDocIdsByKb = new Map();
        const manualDocsByKb = new Map();
        const deprecatedIds = new Set();
        let staleKbCount = 0;
        let staleDocCount = 0;
        let failedDocCount = 0;
        if (!ids.length) {
            return { manualDocIdsByKb, manualDocsByKb, deprecatedIds, staleKbCount, staleDocCount, failedDocCount };
        }
        const loaded = await Promise.all(ids.map(id => loadKnowledgeBase(id, signal).catch(error => {
            if (signal?.aborted) throw error;
            return null;
        })));
        for (let i = 0; i < ids.length; i += 1) {
            const kbId = ids[i];
            const kb = loaded[i];
            if (!kb) continue;
            manualDocIdsByKb.set(kbId, [...(kb.manualDocIds || [])]);
            manualDocsByKb.set(kbId, [...(kb.manualDocs || [])]);
            if (kb.deprecatedIds) {
                for (const docId of kb.deprecatedIds) deprecatedIds.add(String(docId));
            }
            if (kb.partialFailure) staleKbCount += 1;
            staleDocCount += kb.staleDocCount || 0;
            failedDocCount += kb.failedDocCount || 0;
        }
        return { manualDocIdsByKb, manualDocsByKb, deprecatedIds, staleKbCount, staleDocCount, failedDocCount };
    }
    async function getVersion(knowledgeBaseIds = [], signal) {
        await syncRevision();
        const ids = [...new Set(knowledgeBaseIds)].filter(Boolean);
        if (!ids.length) return '';
        const loaded = await Promise.all(ids.map(id => loadKnowledgeBase(id, signal).catch(() => null)));
        return ids.map((id, i) => `${id}:${loaded[i]?.versionStamp || ''}`).join('|');
    }
    async function expandChunks(chunks = [], knowledgeBaseIds = [], signal, { maxSectionChars = MAX_SECTION_CHARS } = {}) {
        if (!chunks.length) return [];
        await syncRevision();
        // Strictly bound to the mailbox's configured knowledgeBaseIds — never load unbound KBs from untrusted chunk fields.
        const boundKbIds = [...new Set((knowledgeBaseIds || []).filter(Boolean).map(String))];
        const boundKbSet = new Set(boundKbIds);
        const loaded = boundKbIds.length
            ? await Promise.all(boundKbIds.map(id => loadKnowledgeBase(id, signal).catch(error => {
                if (signal?.aborted) throw error;
                return null;
            })))
            : [];
        const byKbDoc = new Map();
        const byDocId = new Map();
        const byKbName = new Map();
        const byName = new Map();
        const deprecatedIds = new Set();
        for (let i = 0; i < boundKbIds.length; i += 1) {
            const kbId = boundKbIds[i];
            const kb = loaded[i];
            if (!kb) continue;
            if (kb.deprecatedIds) {
                for (const depId of kb.deprecatedIds) deprecatedIds.add(String(depId));
            }
            if (!kb.docs) continue;
            for (const [docId, doc] of kb.docs) {
                byKbDoc.set(`${kbId}::${docId}`, doc);
                if (byDocId.has(String(docId))) byDocId.set(String(docId), null);
                else byDocId.set(String(docId), doc);
                const key = stripExt(doc.name);
                if (key) {
                    const kbKey = `${kbId}::${key}`;
                    if (byKbName.has(kbKey)) byKbName.set(kbKey, null);
                    else byKbName.set(kbKey, doc);
                    if (byName.has(key)) byName.set(key, null);
                    else byName.set(key, doc);
                }
            }
        }

        // Group expandable chunks by exact (kb, docId, docVersion, spanKey) unless merging would crowd out original chunk images.
        const resultEntries = [];
        const groups = new Map();
        for (const chunk of chunks) {
            const chunkKb = chunk.knowledgeBaseId != null ? String(chunk.knowledgeBaseId).trim() : '';
            const chunkDocId = chunk.knowledgeId != null ? String(chunk.knowledgeId).trim() : '';
            // Defense-in-depth allowlist: when boundKbSet is present, drop chunks missing knowledgeBaseId,
            // belonging to another KB, or matching deprecated document IDs/titles rather than passing them as raw.
            if (boundKbSet.size > 0) {
                if (!chunkKb || !boundKbSet.has(chunkKb)) continue;
                if (isDeprecatedTitle(chunk.title) || (chunkDocId && deprecatedIds.has(chunkDocId)) || isDeprecatedDocHeader(chunk.content)) continue;
            }
            const official = isOfficialSiteTitle(chunk.title);
            const originalImages = extractImageRefs(chunk.content);
            if (official) {
                resultEntries.push({ type: 'raw', chunk: { ...chunk, isOfficialSite: true, expanded: false, extraImages: originalImages } });
                continue;
            }
            let doc = null;
            if (chunkDocId !== '') {
                doc = chunkKb
                    ? byKbDoc.get(`${chunkKb}::${chunkDocId}`) || null
                    : byDocId.get(chunkDocId) || null;
                // Do NOT fall back to filename when an explicit knowledgeId does not match (avoids version mismatch).
            } else {
                const nameKey = stripExt(chunk.title);
                doc = chunkKb
                    ? byKbName.get(`${chunkKb}::${nameKey}`) || null
                    : byName.get(nameKey) || null;
            }
            if (doc?.isDeprecated) continue;
            const matched = doc?.parsed?.blocks?.length ? locateChunkInDoc(doc.parsed, chunk.content) : null;
            if (!matched) {
                resultEntries.push({ type: 'raw', chunk: { ...chunk, isOfficialSite: false, expanded: false, extraImages: originalImages } });
                continue;
            }
            const baseKey = `${doc.knowledgeBaseId}::${doc.knowledgeId}::${doc.version || 'unversioned'}::${matched.spanKey}`;
            const existingGroup = groups.get(baseKey);
            let groupKey = baseKey;
            if (existingGroup && existingGroup.images.size > 0 && originalImages.length > 0) {
                const unionSize = new Set([...existingGroup.images, ...originalImages]).size;
                if (unionSize > MAX_IMAGES_PER_REFERENCE) {
                    // Do not merge if doing so would evict any chunk's original resource:// images past the 4-image display cap.
                    groupKey = `${baseKey}::img-${resultEntries.length}`;
                }
            }
            if (!groups.has(groupKey)) {
                const group = { doc, matched, chunks: [], images: new Set() };
                groups.set(groupKey, group);
                resultEntries.push({ type: 'group', groupKey });
            }
            const group = groups.get(groupKey);
            group.chunks.push(chunk);
            for (const ref of originalImages) group.images.add(ref);
        }

        const out = [];
        for (const entry of resultEntries) {
            if (entry.type === 'raw') {
                out.push(entry.chunk);
                continue;
            }
            const group = groups.get(entry.groupKey);
            const { matched, doc } = group;
            let finalText = null;
            let expanded = false;
            let sectionTruncated = false;

            if (matched.fullText.length <= maxSectionChars) {
                if (group.chunks.every(c => anchorPreserved(matched.fullText, stripProvableDocHeaderPrefix(c.content, doc.parsed.docHeader)?.remainder || c.content))) {
                    finalText = matched.fullText;
                    expanded = true;
                }
            } else if (!matched.isMultiBlock && matched.singleSection) {
                const anchorContents = group.chunks.map(c => stripProvableDocHeaderPrefix(c.content, doc.parsed.docHeader)?.remainder || c.content);
                const trimmed = trimSectionSmart(matched.singleSection, doc.parsed.preambles, anchorContents, maxSectionChars);
                if (trimmed) {
                    finalText = trimmed.text;
                    expanded = !trimmed.truncated;
                    sectionTruncated = trimmed.truncated;
                }
            }

            if (!finalText) {
                // Multi-section span exceeded budget or trimming would drop a hit — fall back safely to unmerged raw chunks.
                for (const c of group.chunks) {
                    out.push({ ...c, isOfficialSite: false, expanded: false, extraImages: extractImageRefs(c.content) });
                }
                continue;
            }

            const bestChunk = group.chunks.reduce((best, cur) => ((cur.score || 0) > (best.score || 0) ? cur : best), group.chunks[0]);
            const mergedQIds = [...new Set(group.chunks.flatMap(c => c.matchedQuestionIds || []))];
            const isSupplemental = group.chunks.every(c => c.isSupplemental === true);
            out.push({
                ...bestChunk,
                content: finalText,
                rawFallbackChunks: group.chunks.map(c => ({ ...c, isOfficialSite: false, expanded: false, extraImages: extractImageRefs(c.content) })),
                expanded,
                sectionTruncated,
                isOfficialSite: false,
                isSupplemental,
                sectionKey: entry.groupKey,
                sectionHeading: matched.sectionHeading,
                matchedQuestionIds: mergedQIds,
                extraImages: [...group.images],
            });
        }
        return out;
    }
    function clear(id) {
        for (const [key, entry] of cache) if (id === undefined || key === id) {
            cache.delete(key);
            entry.controller.abort();
        }
    }
    return { get, getMetadata, getVersion, expandChunks, clear };
}
let shared;
function defaultCatalog() { return shared ||= createCatalog(); }
function invalidateCatalog(id) { shared?.clear(id); }
module.exports = { createCatalog, outline, parseSections, trimSectionSmart, defaultCatalog, invalidateCatalog };
