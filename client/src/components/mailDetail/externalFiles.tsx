import type { ReactNode } from 'react';
import { ExternalLink, FileAudio, FileText, FileVideo, Link2 } from 'lucide-react';
import { stripHtmlToText } from '../../utils/htmlText';
import { sanitizeMailHtml } from '../../utils/sanitizeHtml';
import type { TranslationSegment } from './types';
import {
    isHostMismatchLabel,
    normalizeComparableTarget,
    parseSafeHref,
} from './urlSafety';

const EXTERNAL_FILE_EXTENSIONS = new Set([
    'mp4', 'mov', 'webm', 'mkv', 'avi',
    'mp3', 'wav', 'm4a', 'aac',
    'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
    'zip', 'rar', '7z',
]);
export const INLINE_PREVIEW_IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp']);

export interface AuthoritativeLinkOccurrence {
    id: string;
    source: 'anchor' | 'plain';
    label: string;
    href: string;
    normalizedTarget: string;
    kind: 'http' | 'mailto';
    host: string;
    displayTarget: string;
    isFile: boolean;
    isImageOnly: boolean;
    inQuotedHistory: boolean;
    beforeContext: string;
    afterContext: string;
    textOffset: number;
}

export interface BilingualLinkContext {
    occurrences: AuthoritativeLinkOccurrence[];
    authoritativeFullText: string;
    bodyBoundaryOffset: number | null;
}

interface VerifiedAnchorChip {
    id: string;
    label: string;
    href: string;
    host: string;
    displayTarget: string;
    inQuotedHistory: boolean;
    hostMismatch: boolean;
}

interface ComparisonRowRenderPlan {
    scope: 'body' | 'quoted' | 'mixed';
    originalSpans: InlineSegmentSpan[];
    translatedAllowedTargets: Set<string>;
    translatedChips: VerifiedAnchorChip[];
    suppressTranslatedLinks: boolean;
}

interface InlineSegmentSpan {
    start: number;
    end: number;
    text: string;
    href: string;
    host: string;
    displayTarget: string;
    kind: 'http' | 'mailto';
    isFile: boolean;
    isAnchor: boolean;
    hostMismatch: boolean;
    inQuotedHistory: boolean;
    occurrenceId: string;
}

interface ComparisonLinkPlan {
    rows: ComparisonRowRenderPlan[];
    unmatchedBodyLinks: AuthoritativeLinkOccurrence[];
    unmatchedQuotedLinks: AuthoritativeLinkOccurrence[];
}

export function getFileExtension(filename: string): string {
    const match = String(filename || '').trim().match(/\.([a-z0-9]{2,8})(?:\?.*)?$/i);
    return match ? match[1].toLowerCase() : '';
}

function isExternalFileName(value: string): boolean {
    const trimmed = String(value || '').trim();
    if (!trimmed || /https?:\/\//i.test(trimmed)) return false;
    return EXTERNAL_FILE_EXTENSIONS.has(getFileExtension(trimmed));
}

function normalizeContextSnippet(value: string): string {
    return String(value || '')
        .replace(/\u00a0/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
}

const TRAILING_PUNCT_RE = /[.,;:!?。，；：！？、》」』】"'`]+$/;

interface PlainUrlToken {
    start: number;
    end: number;
    raw: string;
    displayText: string;
    href: string;
    normalizedTarget: string;
    kind: 'http' | 'mailto';
    host: string;
    displayTarget: string;
}

function trimTrailingUrlPunctuation(candidate: string): string {
    let value = candidate;
    let prev = '';
    while (value && value !== prev) {
        prev = value;
        value = value.replace(TRAILING_PUNCT_RE, '');
        const pairs: Array<[string, string]> = [['(', ')'], ['[', ']'], ['{', '}']];
        for (const [open, close] of pairs) {
            while (value.endsWith(close)) {
                const opens = value.split(open).length - 1;
                const closes = value.split(close).length - 1;
                if (closes > opens) {
                    value = value.slice(0, -1);
                } else {
                    break;
                }
            }
        }
    }
    return value;
}

/**
 * Scan plain text for `https?://...`, `<https?://...>`, `www.domain.tld/...`,
 * and email addresses (`mailto:`), preserving balanced parentheses and trimming
 * trailing ASCII/CJK punctuation.
 */
export function scanPlainTextUrlTokens(text: string): PlainUrlToken[] {
    if (!text) return [];
    const tokens: PlainUrlToken[] = [];
    const pattern = /<https?:\/\/[^>\s]+>|https?:\/\/[^\s<>]+|\bwww\.[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\s<>]*)?|\b[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi;
    let match: RegExpExecArray | null;

    while ((match = pattern.exec(text)) !== null) {
        const rawMatch = match[0];
        const matchStart = match.index;
        let displayText = rawMatch;
        let end = matchStart + rawMatch.length;

        if (rawMatch.startsWith('<') && rawMatch.endsWith('>')) {
            displayText = rawMatch.slice(1, -1);
        } else {
            const trimmed = trimTrailingUrlPunctuation(rawMatch);
            if (!trimmed) continue;
            displayText = trimmed;
            end = matchStart + trimmed.length;
        }

        // Skip `www.` or email matches directly preceded by `/` or `@` (part of larger token)
        if (matchStart > 0 && !rawMatch.startsWith('<') && !/^https?:\/\//i.test(rawMatch)) {
            const prevChar = text[matchStart - 1];
            if (prevChar === '/' || prevChar === '@' || prevChar === '.') continue;
        }

        let candidateHref = displayText;
        if (/^www\./i.test(displayText)) {
            candidateHref = `https://${displayText}`;
        } else if (!/^https?:\/\//i.test(displayText) && displayText.includes('@')) {
            candidateHref = `mailto:${displayText}`;
        }

        const safe = parseSafeHref(candidateHref);
        if (!safe || safe.kind === 'upload') continue;

        tokens.push({
            start: matchStart,
            end,
            raw: text.slice(matchStart, end),
            displayText,
            href: safe.href,
            normalizedTarget: safe.href,
            kind: safe.kind,
            host: safe.host,
            displayTarget: safe.displayTarget,
        });
    }

    return tokens;
}

export function enhanceExternalFileLinks(html: string): string {
    if (!html || typeof DOMParser === 'undefined') return html;

    try {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        doc.querySelectorAll('a[href]').forEach(anchor => {
            const safe = parseSafeHref(anchor.getAttribute('href') || '');
            if (!safe || safe.kind !== 'http') return;
            const filename = (anchor.textContent || '').replace(/\s+/g, ' ').trim();
            if (!isExternalFileName(filename)) return;

            anchor.querySelectorAll('[title]').forEach(el => el.removeAttribute('title'));
            anchor.classList.add('external-file-link-card');
            anchor.setAttribute('target', '_blank');
            anchor.setAttribute('rel', 'noopener noreferrer');
            anchor.setAttribute('title', `${filename} — ${safe.href}`);
        });
        return doc.body.innerHTML;
    } catch {
        return html;
    }
}

function findBodyBoundaryOffset(fullText: string, visibleText: string | null): number | null {
    if (!fullText || !visibleText) return null;
    const normFull = fullText.replace(/\r\n?/g, '\n').trim();
    const normVisible = visibleText.replace(/\r\n?/g, '\n').trim();
    if (!normVisible || normVisible.length >= normFull.length) return null;

    if (normFull.startsWith(normVisible)) {
        return normVisible.length;
    }

    // Check normalized whitespace prefix alignment
    const visibleLines = normVisible.split('\n').map(l => l.trim()).filter(Boolean);
    if (visibleLines.length === 0) return null;
    const lastVisibleLine = visibleLines[visibleLines.length - 1];
    const firstVisibleLine = visibleLines[0];
    const startIdx = normFull.indexOf(firstVisibleLine);
    if (startIdx !== 0 && startIdx > 80) return null;
    const endIdx = normFull.indexOf(lastVisibleLine, Math.max(0, startIdx));
    if (endIdx < 0) return null;
    const boundary = endIdx + lastVisibleLine.length;
    return boundary < normFull.length ? boundary : null;
}

/**
 * Extract document-ordered authoritative link occurrences (both `<a href>` and
 * plain-text URLs/emails outside `<a>`) from the email's sanitized HTML or plain
 * text, tagged with `inQuotedHistory` and surrounding text context.
 */
export function buildBilingualLinkContext(options: {
    htmlBody?: string | null;
    visibleHtmlBody?: string | null;
    plainBody?: string | null;
    visibleSourceBody?: string | null;
}): BilingualLinkContext {
    const htmlBody = options.htmlBody || '';
    const authoritativeFullText = htmlBody
        ? stripHtmlToText(htmlBody)
        : String(options.plainBody || '').trim();

    const visibleText = options.visibleHtmlBody
        ? stripHtmlToText(options.visibleHtmlBody)
        : (options.visibleSourceBody ? String(options.visibleSourceBody).trim() : null);

    const bodyBoundaryOffset = findBodyBoundaryOffset(authoritativeFullText, visibleText);
    const occurrences: AuthoritativeLinkOccurrence[] = [];

    if (htmlBody && typeof DOMParser !== 'undefined') {
        try {
            const sanitized = sanitizeMailHtml(htmlBody);
            const doc = new DOMParser().parseFromString(sanitized, 'text/html');
            if (doc.body) {
                doc.body.querySelectorAll('script, style, noscript, template, title').forEach(el => el.remove());

                interface DomTextPiece {
                    text: string;
                    anchor?: {
                        href: string;
                        kind: 'http' | 'mailto';
                        host: string;
                        displayTarget: string;
                        label: string;
                        isFile: boolean;
                        isImageOnly: boolean;
                    };
                }

                const pieces: DomTextPiece[] = [];
                const walk = (node: Node, insideAnchor: boolean): void => {
                    if (node.nodeType === 3) {
                        if (!insideAnchor && node.nodeValue) {
                            pieces.push({ text: node.nodeValue });
                        }
                        return;
                    }
                    if (node.nodeType !== 1) return;
                    const el = node as Element;
                    const tag = el.tagName.toUpperCase();
                    if (tag === 'BR' || tag === 'HR') {
                        if (!insideAnchor) pieces.push({ text: '\n' });
                        return;
                    }
                    if (tag === 'A' && !insideAnchor) {
                        const safe = parseSafeHref(el.getAttribute('href') || '');
                        const label = (el.textContent || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
                        const isImageOnly = !label && Boolean(el.querySelector('img'));
                        if (safe && safe.kind !== 'upload' && (label || isImageOnly)) {
                            pieces.push({
                                text: label,
                                anchor: {
                                    href: safe.href,
                                    kind: safe.kind,
                                    host: safe.host,
                                    displayTarget: safe.displayTarget,
                                    label,
                                    isFile: Boolean(label) && isExternalFileName(label),
                                    isImageOnly,
                                },
                            });
                            return;
                        }
                        // Unsafe or managed-upload anchor: still preserve inner text for context
                        if (label) pieces.push({ text: label });
                        return;
                    }

                    const isBlock = /^(P|DIV|H[1-6]|LI|TR|BLOCKQUOTE|SECTION|ARTICLE|TABLE)$/.test(tag);
                    const isCell = tag === 'TD' || tag === 'TH';
                    if (!insideAnchor && isCell) pieces.push({ text: ' ' });
                    for (let child = el.firstChild; child; child = child.nextSibling) {
                        walk(child, insideAnchor);
                    }
                    if (!insideAnchor && isBlock) pieces.push({ text: '\n' });
                    else if (!insideAnchor && isCell) pieces.push({ text: ' ' });
                };

                walk(doc.body, false);

                // Compute flat string offsets so before/after context is exact
                const offsets: number[] = [];
                let cursor = 0;
                for (const piece of pieces) {
                    offsets.push(cursor);
                    cursor += piece.text.length;
                }
                const flatText = pieces.map(p => p.text).join('');

                // Map flatText offset to approximate authoritativeFullText offset
                const computeInQuoted = (pieceOffset: number): boolean => {
                    if (bodyBoundaryOffset === null) return false;
                    const prefixNorm = normalizeContextSnippet(flatText.slice(0, pieceOffset));
                    const boundaryNorm = normalizeContextSnippet(authoritativeFullText.slice(0, bodyBoundaryOffset));
                    return prefixNorm.length >= boundaryNorm.length && boundaryNorm.length > 0;
                };

                let seq = 0;
                for (let idx = 0; idx < pieces.length; idx += 1) {
                    const piece = pieces[idx];
                    const pieceStart = offsets[idx];
                    const pieceEnd = pieceStart + piece.text.length;

                    if (piece.anchor) {
                        const beforeContext = normalizeContextSnippet(flatText.slice(Math.max(0, pieceStart - 36), pieceStart)).slice(-24);
                        const afterContext = normalizeContextSnippet(flatText.slice(pieceEnd, pieceEnd + 36)).slice(0, 24);
                        seq += 1;
                        occurrences.push({
                            id: `anchor-${seq}`,
                            source: 'anchor',
                            label: piece.anchor.label,
                            href: piece.anchor.href,
                            normalizedTarget: piece.anchor.href,
                            kind: piece.anchor.kind,
                            host: piece.anchor.host,
                            displayTarget: piece.anchor.displayTarget,
                            isFile: piece.anchor.isFile,
                            isImageOnly: piece.anchor.isImageOnly,
                            inQuotedHistory: computeInQuoted(pieceStart),
                            beforeContext,
                            afterContext,
                            textOffset: pieceStart,
                        });
                    } else if (piece.text) {
                        const plainTokens = scanPlainTextUrlTokens(piece.text);
                        for (const token of plainTokens) {
                            const absStart = pieceStart + token.start;
                            const absEnd = pieceStart + token.end;
                            const beforeContext = normalizeContextSnippet(flatText.slice(Math.max(0, absStart - 36), absStart)).slice(-24);
                            const afterContext = normalizeContextSnippet(flatText.slice(absEnd, absEnd + 36)).slice(0, 24);
                            seq += 1;
                            occurrences.push({
                                id: `plain-${seq}`,
                                source: 'plain',
                                label: token.displayText,
                                href: token.href,
                                normalizedTarget: token.normalizedTarget,
                                kind: token.kind,
                                host: token.host,
                                displayTarget: token.displayTarget,
                                isFile: false,
                                isImageOnly: false,
                                inQuotedHistory: computeInQuoted(absStart),
                                beforeContext,
                                afterContext,
                                textOffset: absStart,
                            });
                        }
                    }
                }
            }
        } catch {
            // Fall back to plain-text scan below if DOM parsing fails
        }
    } else if (authoritativeFullText) {
        const plainTokens = scanPlainTextUrlTokens(authoritativeFullText);
        plainTokens.forEach((token, idx) => {
            const beforeContext = normalizeContextSnippet(authoritativeFullText.slice(Math.max(0, token.start - 36), token.start)).slice(-24);
            const afterContext = normalizeContextSnippet(authoritativeFullText.slice(token.end, token.end + 36)).slice(0, 24);
            occurrences.push({
                id: `plain-${idx + 1}`,
                source: 'plain',
                label: token.displayText,
                href: token.href,
                normalizedTarget: token.normalizedTarget,
                kind: token.kind,
                host: token.host,
                displayTarget: token.displayTarget,
                isFile: false,
                isImageOnly: false,
                inQuotedHistory: bodyBoundaryOffset !== null && token.start >= bodyBoundaryOffset,
                beforeContext,
                afterContext,
                textOffset: token.start,
            });
        });
    }

    return {
        occurrences,
        authoritativeFullText,
        bodyBoundaryOffset,
    };
}

function hasContextOverlap(
    segText: string,
    matchStart: number,
    matchEnd: number,
    occ: AuthoritativeLinkOccurrence,
): boolean {
    const segBefore = normalizeContextSnippet(segText.slice(Math.max(0, matchStart - 36), matchStart));
    const segAfter = normalizeContextSnippet(segText.slice(matchEnd, matchEnd + 36));
    const occBefore = occ.beforeContext;
    const occAfter = occ.afterContext;

    const suffixMatch = (a: string, b: string): boolean => {
        if (!a || !b) return false;
        const len = Math.min(a.length, b.length, 10);
        if (len < 3) return a === b;
        return a.slice(-len) === b.slice(-len);
    };
    const prefixMatch = (a: string, b: string): boolean => {
        if (!a || !b) return false;
        const len = Math.min(a.length, b.length, 10);
        if (len < 3) return a === b;
        return a.slice(0, len) === b.slice(0, len);
    };

    const beforeMatches = Boolean(occBefore && segBefore && suffixMatch(segBefore, occBefore));
    const afterMatches = Boolean(occAfter && segAfter && prefixMatch(segAfter, occAfter));

    if (beforeMatches || afterMatches) return true;

    // Standalone exact line match (e.g. a link or file name on its own line)
    const lineStart = segText.lastIndexOf('\n', matchStart - 1) + 1;
    const nextNl = segText.indexOf('\n', matchEnd);
    const lineEnd = nextNl === -1 ? segText.length : nextNl;
    const lineTrimmed = segText.slice(lineStart, lineEnd).trim();
    if (lineTrimmed === occ.label.trim()) {
        // Require that at least one side of the occurrence wasn't embedded mid-sentence
        if (!occBefore || !occAfter) return true;
        // Also allow standalone line if the label is a full URL or external filename
        if (occ.isFile || /^https?:\/\//i.test(occ.label) || /^www\./i.test(occ.label)) return true;
    }

    // If neither the occurrence nor the segment has surrounding context (whole segment === label)
    if (!occBefore && !occAfter && segText.trim() === occ.label.trim()) {
        return true;
    }

    return false;
}

function hasValidAsciiBoundaries(text: string, start: number, end: number, label: string): boolean {
    if (/^https?:\/\//i.test(label)) return true;
    const startsAsciiWord = /^[a-z0-9]/i.test(label);
    const endsAsciiWord = /[a-z0-9]$/i.test(label);
    if (startsAsciiWord && start > 0 && /[a-z0-9]/i.test(text[start - 1])) return false;
    if (endsAsciiWord && end < text.length && /[a-z0-9]/i.test(text[end])) return false;
    return true;
}

function rangesOverlap(spans: InlineSegmentSpan[], start: number, end: number): boolean {
    return spans.some(span => start < span.end && end > span.start);
}

function classifySegmentScope(
    segmentOriginal: string,
    fullTextNorm: string,
    boundaryNormLen: number | null,
    searchCursor: number,
): { scope: 'body' | 'quoted' | 'mixed'; nextCursor: number } {
    if (boundaryNormLen === null) {
        return { scope: 'body', nextCursor: searchCursor };
    }
    const segNorm = normalizeContextSnippet(segmentOriginal);
    if (!segNorm) {
        return { scope: 'body', nextCursor: searchCursor };
    }

    let idx = fullTextNorm.indexOf(segNorm, searchCursor);
    if (idx < 0) {
        idx = fullTextNorm.indexOf(segNorm);
    }

    if (idx >= 0) {
        const end = idx + segNorm.length;
        if (end <= boundaryNormLen) {
            return { scope: 'body', nextCursor: end };
        }
        if (idx >= boundaryNormLen) {
            return { scope: 'quoted', nextCursor: end };
        }
        // Segment explicitly crosses the body/quote boundary!
        return { scope: 'mixed', nextCursor: end };
    }

    // Fallback: check leading and trailing snippets to detect cross-boundary merged segments
    const head = segNorm.slice(0, Math.min(28, segNorm.length));
    const tail = segNorm.slice(Math.max(0, segNorm.length - 28));
    const headIdx = head.length >= 6 ? fullTextNorm.indexOf(head, Math.max(0, searchCursor - 40)) : -1;
    const tailIdx = tail.length >= 6 ? fullTextNorm.indexOf(tail, Math.max(0, headIdx >= 0 ? headIdx : 0)) : -1;

    if (headIdx >= 0 && tailIdx >= 0) {
        const tailEnd = tailIdx + tail.length;
        if (tailEnd <= boundaryNormLen) return { scope: 'body', nextCursor: tailEnd };
        if (headIdx >= boundaryNormLen) return { scope: 'quoted', nextCursor: tailEnd };
        return { scope: 'mixed', nextCursor: tailEnd };
    }

    // Cannot reliably prove single scope when a quote boundary exists -> treat conservatively as mixed
    return { scope: 'mixed', nextCursor: searchCursor };
}

function occurrenceMatchesRowScope(
    occ: AuthoritativeLinkOccurrence,
    rowScope: 'body' | 'quoted' | 'mixed',
): boolean {
    if (rowScope === 'body') return !occ.inQuotedHistory;
    if (rowScope === 'quoted') return occ.inQuotedHistory;
    return true;
}

/**
 * Prepare per-row verified link plan for bilingual comparison view:
 * - Verifies BOTH HTML anchors AND plain-text URLs against authoritative email occurrences,
 *   context, and quote scope.
 * - Gives HTML anchors precedence over plain-text URL matching (single link per span).
 * - Restricts `segment.translated` to targets verified in THAT SAME row's `segment.original`,
 *   and suppresses all inline links in `segment.translated` when a row spans both body and
 *   quoted history (`mixed` scope).
 * - Surfaces any unmatched/ambiguous/image-only/mixed-row links in the grouped Original Links bar.
 */
export function prepareComparisonLinkPlan(
    segments: TranslationSegment[],
    linkContext: BilingualLinkContext,
): ComparisonLinkPlan {
    const fullTextNorm = normalizeContextSnippet(linkContext.authoritativeFullText);
    const boundaryNormLen = linkContext.bodyBoundaryOffset !== null
        ? normalizeContextSnippet(linkContext.authoritativeFullText.slice(0, linkContext.bodyBoundaryOffset)).length
        : null;

    const consumedOccurrenceIds = new Set<string>();
    const mixedRowOccurrenceIds = new Set<string>();
    const rows: ComparisonRowRenderPlan[] = [];
    let scopeCursor = 0;

    for (const segment of segments) {
        const originalText = String(segment.original || '');
        const { scope, nextCursor } = classifySegmentScope(
            originalText,
            fullTextNorm,
            boundaryNormLen,
            scopeCursor,
        );
        scopeCursor = nextCursor;

        const originalSpans: InlineSegmentSpan[] = [];
        const verifiedTargets = new Set<string>();
        const anchorChips: VerifiedAnchorChip[] = [];

        if (originalText) {
            // 1. HTML anchor occurrences take precedence (in document order)
            for (const occ of linkContext.occurrences) {
                if (occ.source !== 'anchor' || !occ.label || occ.isImageOnly) continue;
                if (consumedOccurrenceIds.has(occ.id)) continue;
                if (!occurrenceMatchesRowScope(occ, scope)) continue;
                if (occ.label.length < 2 && originalText.trim() !== occ.label) continue;

                let searchFrom = 0;
                while (searchFrom < originalText.length) {
                    const idx = originalText.indexOf(occ.label, searchFrom);
                    if (idx < 0) break;
                    const end = idx + occ.label.length;
                    searchFrom = idx + 1;

                    if (rangesOverlap(originalSpans, idx, end)) continue;
                    if (!hasValidAsciiBoundaries(originalText, idx, end, occ.label)) continue;
                    if (!hasContextOverlap(originalText, idx, end, occ)) continue;

                    const hostMismatch = isHostMismatchLabel(occ.label, occ.host);
                    originalSpans.push({
                        start: idx,
                        end,
                        text: originalText.slice(idx, end),
                        href: occ.href,
                        host: occ.host,
                        displayTarget: occ.displayTarget,
                        kind: occ.kind,
                        isFile: occ.isFile,
                        isAnchor: true,
                        hostMismatch,
                        inQuotedHistory: occ.inQuotedHistory,
                        occurrenceId: occ.id,
                    });
                    consumedOccurrenceIds.add(occ.id);
                    if (scope === 'mixed') {
                        mixedRowOccurrenceIds.add(occ.id);
                    }
                    verifiedTargets.add(occ.normalizedTarget);

                    const normalizedLabelUrl = normalizeComparableTarget(
                        /^www\./i.test(occ.label) ? `https://${occ.label}` : occ.label,
                    );
                    if (!occ.isFile && normalizedLabelUrl !== occ.normalizedTarget) {
                        anchorChips.push({
                            id: occ.id,
                            label: occ.label,
                            href: occ.href,
                            host: occ.host,
                            displayTarget: occ.displayTarget,
                            inQuotedHistory: occ.inQuotedHistory,
                            hostMismatch,
                        });
                    }
                    break;
                }
            }

            // 2. Plain-text URLs/emails on unclaimed spans only, verified against
            // authoritative occurrences in matching scope & context.
            const plainTokens = scanPlainTextUrlTokens(originalText);
            for (const token of plainTokens) {
                if (rangesOverlap(originalSpans, token.start, token.end)) continue;

                const matchedOcc = linkContext.occurrences.find(occ => {
                    if (consumedOccurrenceIds.has(occ.id)) return false;
                    if (occ.normalizedTarget !== token.normalizedTarget) return false;
                    if (!occurrenceMatchesRowScope(occ, scope)) return false;
                    return hasContextOverlap(originalText, token.start, token.end, occ);
                });

                if (!matchedOcc) continue;

                originalSpans.push({
                    start: token.start,
                    end: token.end,
                    text: token.raw,
                    href: matchedOcc.href,
                    host: matchedOcc.host,
                    displayTarget: matchedOcc.displayTarget,
                    kind: matchedOcc.kind,
                    isFile: false,
                    isAnchor: false,
                    hostMismatch: false,
                    inQuotedHistory: matchedOcc.inQuotedHistory,
                    occurrenceId: matchedOcc.id,
                });
                consumedOccurrenceIds.add(matchedOcc.id);
                if (scope === 'mixed') {
                    mixedRowOccurrenceIds.add(matchedOcc.id);
                }
                verifiedTargets.add(matchedOcc.normalizedTarget);
            }

            originalSpans.sort((a, b) => a.start - b.start);
        }

        const suppressTranslatedLinks = scope === 'mixed';
        rows.push({
            scope,
            originalSpans,
            translatedAllowedTargets: suppressTranslatedLinks ? new Set<string>() : verifiedTargets,
            translatedChips: suppressTranslatedLinks ? [] : anchorChips,
            suppressTranslatedLinks,
        });
    }

    // Collect unmatched / image-only / mixed-row occurrences into grouped Original Links bar
    const unmatchedBodyLinks: AuthoritativeLinkOccurrence[] = [];
    const unmatchedQuotedLinks: AuthoritativeLinkOccurrence[] = [];
    const seenBarKeys = new Set<string>();

    for (const occ of linkContext.occurrences) {
        const shouldSurface = !consumedOccurrenceIds.has(occ.id) || mixedRowOccurrenceIds.has(occ.id);
        if (!shouldSurface) continue;
        const dedupKey = `${occ.inQuotedHistory ? 'q' : 'b'}|${occ.href}|${occ.label}`;
        if (seenBarKeys.has(dedupKey)) continue;
        seenBarKeys.add(dedupKey);
        if (occ.inQuotedHistory) {
            unmatchedQuotedLinks.push(occ);
        } else {
            unmatchedBodyLinks.push(occ);
        }
    }

    return {
        rows,
        unmatchedBodyLinks,
        unmatchedQuotedLinks,
    };
}

function getFileIconType(filename: string): 'video' | 'audio' | 'document' {
    const ext = getFileExtension(filename);
    if (['mp4', 'mov', 'webm', 'mkv', 'avi'].includes(ext)) return 'video';
    if (['mp3', 'wav', 'm4a', 'aac'].includes(ext)) return 'audio';
    return 'document';
}

function renderExternalFileLink(filename: string, href: string, key: string): ReactNode {
    const iconType = getFileIconType(filename);
    const Icon = iconType === 'video' ? FileVideo : iconType === 'audio' ? FileAudio : FileText;

    return (
        <a
            key={key}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className={`external-file-link-card external-file-link-${iconType}`}
            title={`${filename} — ${href}`}
        >
            <span className="external-file-icon">
                <Icon size={16} />
            </span>
            <span className="external-file-name">{filename}</span>
            <ExternalLink size={13} className="external-file-open-icon" />
        </a>
    );
}

export function renderVerifiedOriginalComparisonText(
    text: string,
    spans: InlineSegmentSpan[],
    keyPrefix: string,
): ReactNode {
    const value = String(text || '');
    if (!spans.length) {
        return <div className="comparison-rich-text">{value}</div>;
    }

    const nodes: ReactNode[] = [];
    let cursor = 0;

    for (let i = 0; i < spans.length; i += 1) {
        const span = spans[i];
        if (span.start > cursor) {
            nodes.push(value.slice(cursor, span.start));
        }

        if (span.isFile) {
            nodes.push(renderExternalFileLink(span.text.trim(), span.href, `${keyPrefix}-file-${i}`));
        } else {
            const isHttp = span.kind === 'http';
            nodes.push(
                <span key={`${keyPrefix}-wrap-${i}`} className="comparison-link-wrapper">
                    <a
                        href={span.href}
                        target={isHttp ? '_blank' : undefined}
                        rel={isHttp ? 'noopener noreferrer' : undefined}
                        className={span.isAnchor ? 'comparison-inline-link comparison-anchor-link' : 'comparison-inline-link'}
                        title={span.href}
                    >
                        {span.text}
                        {span.isAnchor && <ExternalLink size={11} className="comparison-anchor-icon" />}
                    </a>
                    {span.hostMismatch && (
                        <span className="comparison-host-mismatch-badge" title={`实际跳转目标：${span.href}`}>
                            → {span.host}
                        </span>
                    )}
                </span>,
            );
        }

        cursor = span.end;
    }

    if (cursor < value.length) {
        nodes.push(value.slice(cursor));
    }

    return <div className="comparison-rich-text">{nodes}</div>;
}

export function renderVerifiedTranslatedComparisonText(
    text: string,
    allowedTargets: Set<string>,
    chips: VerifiedAnchorChip[],
    suppressLinks: boolean,
    keyPrefix: string,
): ReactNode {
    const value = String(text || '');
    const nodes: ReactNode[] = [];

    if (suppressLinks || allowedTargets.size === 0) {
        nodes.push(value);
    } else {
        const tokens = scanPlainTextUrlTokens(value);
        let cursor = 0;
        for (let i = 0; i < tokens.length; i += 1) {
            const token = tokens[i];
            if (!allowedTargets.has(token.normalizedTarget)) continue;
            if (token.start > cursor) {
                nodes.push(value.slice(cursor, token.start));
            }
            const isHttp = token.kind === 'http';
            nodes.push(
                <a
                    key={`${keyPrefix}-tlink-${i}`}
                    href={token.href}
                    target={isHttp ? '_blank' : undefined}
                    rel={isHttp ? 'noopener noreferrer' : undefined}
                    className="comparison-inline-link"
                    title={token.href}
                >
                    {token.raw}
                </a>,
            );
            cursor = token.end;
        }
        if (cursor < value.length) {
            nodes.push(value.slice(cursor));
        }
    }

    return (
        <div className="comparison-rich-text">
            {nodes}
            {!suppressLinks && chips.length > 0 && (
                <div className="comparison-row-link-chips">
                    {chips.map(chip => (
                        <a
                            key={`${keyPrefix}-chip-${chip.id}`}
                            href={chip.href}
                            target={chip.href.startsWith('http') ? '_blank' : undefined}
                            rel={chip.href.startsWith('http') ? 'noopener noreferrer' : undefined}
                            className={`comparison-link-chip${chip.hostMismatch ? ' mismatch' : ''}`}
                            title={chip.href}
                        >
                            <Link2 size={11} />
                            <span className="comparison-link-chip-label">{chip.label}</span>
                            <span className="comparison-link-chip-host">→ {chip.displayTarget}</span>
                            {chip.inQuotedHistory && <span className="comparison-link-chip-tag">引用</span>}
                        </a>
                    ))}
                </div>
            )}
        </div>
    );
}
