import type { MailAccount, ReplyFaqItem } from '../api/client';
import type {
    ReplyFaqCopyDuplicateMode,
    ReplyFaqCopyReplacementRule,
} from '../api/types/replyFaq';
import { getReplyFaqBody } from './replyFaqForm';

const MAX_FAQ_TITLE_LENGTH = 200;

const PUBLIC_EMAIL_DOMAINS = new Set([
    'gmail.com',
    'googlemail.com',
    'outlook.com',
    'hotmail.com',
    'live.com',
    'yahoo.com',
    'icloud.com',
    'me.com',
    'qq.com',
    '163.com',
    '126.com',
    'foxmail.com',
    'proton.me',
    'protonmail.com',
]);

function extractEmailDomain(email: string | null | undefined): string {
    const text = String(email || '').trim().toLowerCase();
    const atIndex = text.lastIndexOf('@');
    if (atIndex <= 0 || atIndex === text.length - 1) return '';
    return text.slice(atIndex + 1);
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeTitleKey(value: string): string {
    return value.trim().toLowerCase();
}

function truncateByCodePoints(text: string, maxLength: number): string {
    const chars = Array.from(text);
    if (chars.length <= maxLength) return chars.join('');
    return chars.slice(0, Math.max(0, maxLength)).join('').trimEnd();
}

function buildUniqueCopyTitle(baseTitle: string, existingTitleKeys: Set<string>): string {
    const cleanBase = baseTitle.trim();
    if (!existingTitleKeys.has(normalizeTitleKey(cleanBase))) {
        return cleanBase;
    }
    for (let index = 1; index <= 1000; index += 1) {
        const suffix = index === 1 ? ' (副本)' : ` (副本 ${index})`;
        const suffixLength = Array.from(suffix).length;
        const truncatedBase = truncateByCodePoints(cleanBase, MAX_FAQ_TITLE_LENGTH - suffixLength) || 'FAQ';
        const candidate = `${truncatedBase}${suffix}`;
        if (!existingTitleKeys.has(normalizeTitleKey(candidate))) {
            return candidate;
        }
    }
    return cleanBase;
}

export function buildDefaultCopyReplacements(
    sourceAccount: Pick<MailAccount, 'email' | 'externalCode'> | null | undefined,
    targetAccount: Pick<MailAccount, 'email' | 'externalCode'> | null | undefined,
): ReplyFaqCopyReplacementRule[] {
    if (!sourceAccount || !targetAccount) return [];
    const rules: ReplyFaqCopyReplacementRule[] = [];
    const seenFrom = new Set<string>();

    const pushRule = (fromRaw: string, toRaw: string) => {
        const from = fromRaw.trim();
        const to = toRaw.trim();
        if (!from || !to) return;
        const fromLower = from.toLowerCase();
        if (fromLower === to.toLowerCase() || seenFrom.has(fromLower)) return;
        seenFrom.add(fromLower);
        rules.push({ from, to });
    };

    const sourceCode = String(sourceAccount.externalCode || '').trim();
    const targetCode = String(targetAccount.externalCode || '').trim();
    if (sourceCode.length >= 3 && targetCode) {
        pushRule(sourceCode, targetCode);
    }

    const sourceEmail = String(sourceAccount.email || '').trim();
    const targetEmail = String(targetAccount.email || '').trim();
    const sourceDomain = extractEmailDomain(sourceEmail);
    const targetDomain = extractEmailDomain(targetEmail);
    if (sourceDomain && targetDomain && sourceDomain !== targetDomain && !PUBLIC_EMAIL_DOMAINS.has(sourceDomain)) {
        if (sourceEmail && targetEmail && sourceEmail.toLowerCase() !== targetEmail.toLowerCase()) {
            pushRule(sourceEmail, targetEmail);
        }
        pushRule(sourceDomain, targetDomain);
    }

    return rules;
}

export function normalizeCopyReplacementRules(
    rules: ReplyFaqCopyReplacementRule[],
): ReplyFaqCopyReplacementRule[] {
    const deduped = new Map<string, ReplyFaqCopyReplacementRule>();
    for (const rule of rules) {
        const from = String(rule.from || '').trim();
        if (!from) continue;
        const key = from.toLowerCase();
        deduped.delete(key);
        deduped.set(key, { from, to: String(rule.to ?? '') });
    }
    return [...deduped.values()];
}

interface CompiledMatcher {
    regex: RegExp;
    lookup: Map<string, string>;
}

function compileReplacementMatcher(rules: ReplyFaqCopyReplacementRule[]): CompiledMatcher | null {
    const normalized = normalizeCopyReplacementRules(rules);
    if (normalized.length === 0) return null;
    const lookup = new Map<string, string>();
    for (const rule of normalized) {
        lookup.set(rule.from.toLowerCase(), rule.to);
    }
    const sortedPatterns = [...normalized]
        .sort((a, b) => b.from.length - a.from.length)
        .map(rule => escapeRegExp(rule.from));
    return {
        regex: new RegExp(sortedPatterns.join('|'), 'gi'),
        lookup,
    };
}

interface ReplacementPreviewSegment {
    text: string;
    replaced: boolean;
    original?: string;
}

export function buildReplacementPreviewSegments(
    text: string,
    rules: ReplyFaqCopyReplacementRule[],
): ReplacementPreviewSegment[] {
    if (!text) return [];
    const matcher = compileReplacementMatcher(rules);
    if (!matcher) return [{ text, replaced: false }];

    const segments: ReplacementPreviewSegment[] = [];
    let lastIndex = 0;
    const regex = new RegExp(matcher.regex.source, 'gi');
    let match = regex.exec(text);
    while (match !== null) {
        if (match.index > lastIndex) {
            segments.push({ text: text.slice(lastIndex, match.index), replaced: false });
        }
        const matchedText = match[0];
        const replacement = matcher.lookup.get(matchedText.toLowerCase());
        segments.push({
            text: replacement === undefined ? matchedText : replacement,
            replaced: replacement !== undefined && replacement !== matchedText,
            original: matchedText,
        });
        lastIndex = match.index + matchedText.length;
        match = regex.exec(text);
    }
    if (lastIndex < text.length) {
        segments.push({ text: text.slice(lastIndex), replaced: false });
    }
    return segments;
}

function applyCompiledMatcher(
    text: string,
    matcher: CompiledMatcher | null,
    hitTracker?: Map<string, number>,
): { text: string; hitCount: number } {
    if (!text || !matcher) return { text, hitCount: 0 };
    let hitCount = 0;
    const replaced = text.replace(matcher.regex, match => {
        const key = match.toLowerCase();
        const target = matcher.lookup.get(key);
        if (target === undefined) return match;
        hitCount += 1;
        if (hitTracker) {
            hitTracker.set(key, (hitTracker.get(key) || 0) + 1);
        }
        return target;
    });
    return { text: replaced, hitCount };
}

interface FaqCopyItemPreview {
    sourceFaq: ReplyFaqItem;
    selected: boolean;
    replacedTitle: string;
    finalTitle: string;
    originalDisplayBody: string;
    previewSourceBody: string;
    replacedDisplayBody: string;
    replacedKeywords: string[];
    hitCount: number;
    hasUrl: boolean;
    isDuplicateTitle: boolean;
    willSkip: boolean;
    validationError: string | null;
}

interface FaqCopyPlan {
    previews: FaqCopyItemPreview[];
    previewById: Map<number, FaqCopyItemPreview>;
    selectedCount: number;
    willCreateCount: number;
    willSkipCount: number;
    urlWarningCount: number;
    invalidItems: FaqCopyItemPreview[];
    ruleHitFaqCounts: Map<string, number>;
}

const URL_PATTERN = /https?:\/\/\S+/i;

export function buildFaqCopyPlan(
    sourceItems: ReplyFaqItem[],
    selectedIds: Set<number>,
    rules: ReplyFaqCopyReplacementRule[],
    targetItems: ReplyFaqItem[],
    duplicateMode: ReplyFaqCopyDuplicateMode,
): FaqCopyPlan {
    const matcher = compileReplacementMatcher(rules);
    const seenTitleKeys = new Set(targetItems.map(item => normalizeTitleKey(item.title)));
    const previews: FaqCopyItemPreview[] = [];
    const previewById = new Map<number, FaqCopyItemPreview>();
    const invalidItems: FaqCopyItemPreview[] = [];
    const ruleHitFaqCounts = new Map<string, number>();

    let selectedCount = 0;
    let willCreateCount = 0;
    let willSkipCount = 0;
    let urlWarningCount = 0;

    for (const sourceFaq of sourceItems) {
        const selected = selectedIds.has(sourceFaq.id);
        const faqRuleHits = new Map<string, number>();

        const titleResult = applyCompiledMatcher(sourceFaq.title || '', matcher, faqRuleHits);
        const replacedTitle = titleResult.text.trim();

        const originalDisplayBody = getReplyFaqBody(sourceFaq);
        const rawBodyResult = applyCompiledMatcher(sourceFaq.body || '', matcher);
        const replacedBodyZhResult = sourceFaq.bodyZh
            ? applyCompiledMatcher(sourceFaq.bodyZh, matcher, faqRuleHits)
            : null;
        const effectiveUsesBodyZh = Boolean(replacedBodyZhResult && replacedBodyZhResult.text.trim());
        const displayBodyResult = effectiveUsesBodyZh
            ? replacedBodyZhResult!
            : applyCompiledMatcher(sourceFaq.body || '', matcher, faqRuleHits);
        const previewSourceBody = effectiveUsesBodyZh ? String(sourceFaq.bodyZh) : String(sourceFaq.body || '');
        const replacedDisplayBody = displayBodyResult.text;

        let keywordHitCount = 0;
        const replacedKeywords = [...new Set(
            (sourceFaq.keywords || [])
                .map(keyword => {
                    const kwRes = applyCompiledMatcher(keyword, matcher, faqRuleHits);
                    keywordHitCount += kwRes.hitCount;
                    return kwRes.text.trim();
                })
                .filter(Boolean)
        )];

        if (selected) {
            for (const key of faqRuleHits.keys()) {
                ruleHitFaqCounts.set(key, (ruleHitFaqCounts.get(key) || 0) + 1);
            }
        }

        let validationError: string | null = null;
        if (!replacedTitle) {
            validationError = '替换后标题为空';
        } else if (Array.from(replacedTitle).length > MAX_FAQ_TITLE_LENGTH) {
            validationError = `替换后标题超过 ${MAX_FAQ_TITLE_LENGTH} 字符`;
        } else if (!rawBodyResult.text.trim()) {
            validationError = '替换后正文为空';
        }

        const titleKey = normalizeTitleKey(replacedTitle);
        const isDuplicateTitle = Boolean(replacedTitle) && seenTitleKeys.has(titleKey);
        let finalTitle = replacedTitle;
        let willSkip = false;

        if (selected && !validationError) {
            if (isDuplicateTitle) {
                if (duplicateMode === 'skip') {
                    willSkip = true;
                } else {
                    finalTitle = buildUniqueCopyTitle(replacedTitle, seenTitleKeys);
                    seenTitleKeys.add(normalizeTitleKey(finalTitle));
                }
            } else if (replacedTitle) {
                seenTitleKeys.add(titleKey);
            }
        } else if (!selected && isDuplicateTitle && duplicateMode === 'skip') {
            willSkip = true;
        }

        const hitCount = titleResult.hitCount + displayBodyResult.hitCount + keywordHitCount;
        const hasUrl = URL_PATTERN.test(replacedDisplayBody) || URL_PATTERN.test(replacedTitle);

        const preview: FaqCopyItemPreview = {
            sourceFaq,
            selected,
            replacedTitle,
            finalTitle,
            originalDisplayBody,
            previewSourceBody,
            replacedDisplayBody,
            replacedKeywords,
            hitCount,
            hasUrl,
            isDuplicateTitle,
            willSkip,
            validationError,
        };

        previews.push(preview);
        previewById.set(sourceFaq.id, preview);

        if (selected) {
            selectedCount += 1;
            if (validationError) {
                invalidItems.push(preview);
            } else if (willSkip) {
                willSkipCount += 1;
            } else {
                willCreateCount += 1;
                if (hasUrl) {
                    urlWarningCount += 1;
                }
            }
        }
    }

    return {
        previews,
        previewById,
        selectedCount,
        willCreateCount,
        willSkipCount,
        urlWarningCount,
        invalidItems,
        ruleHitFaqCounts,
    };
}
