import type { MailAccount } from '../api/client';

const REPLY_HEADING_CORE = new Set([
    '参考话术',
    '首次回复话术',
    '二次回复话术',
    '再次回复话术',
    '后续回复话术',
    '跟进话术',
    '回复话术',
    '客户回复话术',
    '对外回复话术',
    '对外话术',
    '建议话术',
    '建议回复话术',
    '推荐话术',
    '挽留话术',
    '首轮挽留话术',
    '婉拒话术',
    '拒绝话术',
    '退款话术',
    '降级话术',
    '安抚话术',
    '参考回复',
    '建议回复',
    '对外回复',
    '回复模板',
    '回复示例',
    '话术模板',
    '话术示例',
    '话术建议',
]);

const INTERNAL_SECTION_HEADING_CORE = new Set([
    '处理建议',
    '处理步骤',
    '内部处理建议',
    '处理方案',
    '核实步骤',
    '核查要点',
    '跟进建议',
    '后续处理',
    '后续步骤',
    '注意事项',
    '内部备注',
    '内部说明',
    '内部提示',
    '内部注意',
    '客服注意',
    '客服备注',
    '客服提示',
    '风险提示',
    '补充说明',
    '备注',
    '审核要点',
    '判断依据',
    '依据说明',
    '参考依据',
    '特别提醒',
]);

const INLINE_INTERNAL_PREFIX_CORE = new Set([...INTERNAL_SECTION_HEADING_CORE, '注']);

const STEP_HEADING_CORE = new Set(['操作步骤', '排查步骤']);
const INTERNAL_AUDIENCE_QUALIFIER = /(?:内部|仅供(?:内部|客服|坐席|员工)|仅?限?客服|客服可见|客服专用|客服使用|坐席|不可直接发送|不可发送|勿发|后台|审批)/;
const INTERNAL_BACKEND_ACTION = /(?:(?:在|去|进|到|登录|打开|查|走)后台|后台(?:审批|核实|核查|查看|查询|操作|退款|处理|确认|日志|系统)|(?:内部|主管|经理|上级)(?:审批|流转|升级|处理|备注|核实)|(?:提交|发起|走)[^。\n]{0,6}审批|审批流程|升级(?:主管|二线)|转交(?:主管|二线)|仅客服可见|仅供内部)/;
const INTERNAL_DIRECTIVE_LINE = /^(?:(?:请|建议|需|需要|直接|先|再)?(?:转交技术|转技术|找技术|联系技术|让技术|等技术[^。\n]{0,10}(?:后再回复|再回复|反馈))|(?:去|先|打开|查看|查)日志)/;
const KNOWN_PREFIX_CORE = new Set([...INLINE_INTERNAL_PREFIX_CORE, ...STEP_HEADING_CORE, ...REPLY_HEADING_CORE]);

const SAFE_HEADING_PARENS = new Set([
    '中文', '简体中文', '繁体中文',
    '英文', '英语',
    '俄文', '俄语',
    '日文', '日语',
    '韩文', '韩语',
    '可直接发送', '可直接复制', '直接回复', '对外', '客户回复',
]);

const LEADING_MARKER = /^(?:(?:[（(](?:[一二三四五六七八九十百]+|\d+)[）)]|(?:[一二三四五六七八九十百]+|\d+)[、.．)）]|[-*•])\s*)/;

const EXACT_PLACEHOLDER_BODY = /^(?:[（(【[]\s*)?(?:无|暂无|不适用|暂不适用|无需回复|不需要回复|无话术|暂无话术|无参考话术|暂无参考话术|无对外话术|暂无对外话术|无适用话术|暂无适用话术|无参考回复|暂无参考回复|无建议回复|暂无建议回复|暂不提供参考话术|不提供参考话术|无需对外话术|n\/a|none)(?:\s*[）)】\]])?[。！!.；;]*$/i;

const INSUFFICIENT_EVIDENCE_BODY = /^(?:(?:当前)?(?:手册|知识库|摘录|资料)(?:中|里)?(?:没有|无|暂无|未)(?:找到)?(?:相关|对应|明确)?(?:说明|内容|依据|规定|话术|覆盖)|(?:缺少|缺乏)(?:可靠|足够)?(?:手册|知识库)?依据|(?:请先?|建议先?|需先?|需要|待)?(?:人工|后台|技术|内部)(?:核实|核查|确认|处理)[^。\n]{0,20}(?:后再回复|再回复|后再决定|再决定)?|(?:暂)?(?:无|不提供|无需)(?:可直接发送的)?(?:参考|对外)?话术)/;

type KnowledgeAnswerBlock =
    | { type: 'heading'; text: string }
    | { type: 'line'; text: string }
    | { type: 'reply'; lines: string[] };

type ReplyUnavailableReason = 'none' | 'multiple' | null;

interface ParsedKnowledgeAnswer {
    blocks: KnowledgeAnswerBlock[];
    insertableReply: string;
    unavailableReason: ReplyUnavailableReason;
}

/** Models sometimes answer in Markdown; the panel shows plain lines, so drop heading and bold markers. */
export function stripMarkdown(text: string): string {
    return text
        .replace(/\r\n?/g, '\n')
        .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
        .replace(/\*\*|__/g, '');
}

function isSafeHeadingParen(content: string): boolean {
    const tokens = content.trim().split(/[/、,，\s]+/).filter(Boolean);
    return tokens.length > 0 && tokens.every(token => SAFE_HEADING_PARENS.has(token));
}

function unwrapOuterBrackets(text: string): string {
    const trimmed = text.trim();
    if ((trimmed.startsWith('【') && trimmed.endsWith('】'))
        || (trimmed.startsWith('「') && trimmed.endsWith('」'))
        || (trimmed.startsWith('《') && trimmed.endsWith('》'))) {
        return trimmed.slice(1, -1).trim();
    }
    return trimmed;
}

function normalizeHeading(line: string, allowArbitraryParens = false): string {
    let value = line.trim().replace(LEADING_MARKER, '').trim();
    if (!value) return '';
    for (let i = 0; i < 4; i += 1) {
        const before = value;
        value = value.replace(/(?:\s*(?:\[\d+\]|[:：]))+\s*$/, '').trim();
        const parenMatch = /^(.*?)\s*[（(]([^（）()]+)[）)]\s*$/.exec(value);
        if (parenMatch && (allowArbitraryParens || isSafeHeadingParen(parenMatch[2]))) {
            value = parenMatch[1].trim();
        }
        value = unwrapOuterBrackets(value);
        if (value === before) break;
    }
    return value;
}

function isReplyHeading(line: string): boolean {
    return REPLY_HEADING_CORE.has(normalizeHeading(line, false));
}

function isLooseReplyHeading(line: string): boolean {
    return REPLY_HEADING_CORE.has(normalizeHeading(line, true));
}

function isInternalSectionHeading(line: string): boolean {
    const normalized = normalizeHeading(line, true);
    if (INTERNAL_SECTION_HEADING_CORE.has(normalized)) return true;
    return STEP_HEADING_CORE.has(normalized) && INTERNAL_AUDIENCE_QUALIFIER.test(line);
}

function isStandaloneNoteLine(line: string): boolean {
    const trimmed = line.trim();
    if (!/[:：]/.test(trimmed) && !/^[【「《]/.test(trimmed)) return false;
    return normalizeHeading(trimmed, true) === '注';
}

const BRACKET_INLINE_PREFIX = /^((?:【[^【】]+】|「[^「」]+」|《[^《》]+》)(?:\s*[（(][^（）()]+[）)])*)\s*(\S.*)$/;
const HEADING_TRAIL_ONLY = /^(?:[（(][^（）()]+[）)]|\[\d+\]|[:：]|\s)+$/;

function splitInlinePrefix(line: string): { prefix: string; rest: string } | null {
    const trimmed = line.trim();
    const colonIdx = trimmed.search(/[:：]/);
    if (colonIdx > 0) {
        const colonPrefix = trimmed.slice(0, colonIdx).trim();
        const colonRest = trimmed.slice(colonIdx + 1).trim();
        // Prefer splitting on colon when the entire pre-colon part is a known heading (preserving outer parens like 【操作步骤】（仅客服可见）).
        if (colonRest.replace(/(?:\[\d+\]|\s)+/g, '') && KNOWN_PREFIX_CORE.has(normalizeHeading(colonPrefix, true))) {
            return { prefix: colonPrefix, rest: colonRest };
        }
    }
    const withoutMarker = trimmed.replace(LEADING_MARKER, '').trim();
    const bracketMatch = BRACKET_INLINE_PREFIX.exec(withoutMarker);
    if (bracketMatch) {
        const prefix = bracketMatch[1].trim();
        const rest = bracketMatch[2].trim();
        if (prefix && !HEADING_TRAIL_ONLY.test(rest)) {
            return { prefix, rest };
        }
    }
    return null;
}

function isInlineInternalPrefix(line: string): boolean {
    const split = splitInlinePrefix(line);
    if (!split) return false;
    const normalized = normalizeHeading(split.prefix, true);
    if (INLINE_INTERNAL_PREFIX_CORE.has(normalized)) return true;
    return STEP_HEADING_CORE.has(normalized)
        && (INTERNAL_AUDIENCE_QUALIFIER.test(split.prefix)
            || INTERNAL_BACKEND_ACTION.test(split.rest)
            || INTERNAL_DIRECTIVE_LINE.test(normalizeLineForPlaceholderCheck(split.rest)));
}

function isInlineReplyPrefix(line: string): boolean {
    const split = splitInlinePrefix(line);
    if (!split) return false;
    return REPLY_HEADING_CORE.has(normalizeHeading(split.prefix, true));
}

function formatHeadingText(line: string): string {
    return line.trim().replace(/[:：]+(?=\s*(?:\[\d+\]\s*)*$)/, '').trim();
}

function cleanReplyBody(lines: string[]): string {
    return lines
        .join('\n')
        .replace(/\[\d+\]/g, '')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function unwrapLineWrappers(line: string): string {
    let value = line.trim();
    for (let i = 0; i < 4; i += 1) {
        const before = value;
        const strippedTail = value.replace(/[。！!.；;]+$/, '').trim();
        if ((strippedTail.startsWith('（') && strippedTail.endsWith('）'))
            || (strippedTail.startsWith('(') && strippedTail.endsWith(')'))
            || (strippedTail.startsWith('【') && strippedTail.endsWith('】'))
            || (strippedTail.startsWith('[') && strippedTail.endsWith(']'))) {
            value = strippedTail.slice(1, -1).trim();
        }
        if (value === before) break;
    }
    return value;
}

function normalizeLineForPlaceholderCheck(line: string): string {
    let value = line.trim();
    for (let i = 0; i < 4; i += 1) {
        const before = value;
        value = value.replace(LEADING_MARKER, '').trim();
        value = unwrapLineWrappers(value);
        if (value === before) break;
    }
    return value;
}

function isPlaceholderReplyBody(cleaned: string): boolean {
    const trimmed = cleaned.trim();
    if (!trimmed) return true;
    const normalizedWhole = normalizeLineForPlaceholderCheck(trimmed);
    if (!normalizedWhole || EXACT_PLACEHOLDER_BODY.test(trimmed) || EXACT_PLACEHOLDER_BODY.test(normalizedWhole)) {
        return true;
    }
    const nonEmptyLines = trimmed.split('\n').map(line => line.trim()).filter(Boolean);
    if (!nonEmptyLines.length) return true;
    const normalizedLines = nonEmptyLines.map(normalizeLineForPlaceholderCheck);
    // Reject the whole reply section if any line leaks internal insufficient-evidence, manual-verification, backend-action, or directive wording.
    if (normalizedLines.some(line =>
        INSUFFICIENT_EVIDENCE_BODY.test(line)
        || INTERNAL_BACKEND_ACTION.test(line)
        || INTERNAL_DIRECTIVE_LINE.test(line),
    )) {
        return true;
    }
    return normalizedLines.every(line => !line || EXACT_PLACEHOLDER_BODY.test(line));
}

function collapseReplyLines(lines: string[]): string[] {
    let start = 0;
    let end = lines.length;
    while (start < end && !lines[start].trim()) start += 1;
    while (end > start && !lines[end - 1].trim()) end -= 1;
    const out: string[] = [];
    for (let i = start; i < end; i += 1) {
        const current = lines[i];
        if (!current.trim()) {
            if (out.length > 0 && out[out.length - 1] !== '') out.push('');
        } else {
            out.push(current);
        }
    }
    return out;
}

function collapseDisplayBlocks(blocks: KnowledgeAnswerBlock[]): KnowledgeAnswerBlock[] {
    const out: KnowledgeAnswerBlock[] = [];
    for (let i = 0; i < blocks.length; i += 1) {
        const block = blocks[i];
        if (block.type === 'line' && !block.text.trim()) {
            const prev = out[out.length - 1];
            const next = blocks[i + 1];
            if (!prev || prev.type !== 'line' || !prev.text.trim()) continue;
            if (!next || next.type !== 'line' || !next.text.trim()) continue;
            out.push({ type: 'line', text: '' });
            continue;
        }
        out.push(block);
    }
    return out;
}

/** Parse a knowledge answer into renderable blocks and a strictly bounded single insertable reply (never falls back to full text). */
export function parseKnowledgeAnswer(answer: string): ParsedKnowledgeAnswer {
    const rawLines = stripMarkdown(answer).split('\n');
    const blocks: KnowledgeAnswerBlock[] = [];
    const validReplyBodies: string[] = [];

    let inReply = false;
    let currentReplyLines: string[] = [];
    let replyHeadingCount = 0;
    let ambiguousReply = false;
    let outsideInlineReplyCount = 0;
    let outsideLooseReplyHeadingCount = 0;

    const flushReply = () => {
        if (!inReply) return;
        inReply = false;
        const collected = currentReplyLines;
        currentReplyLines = [];
        const cleaned = cleanReplyBody(collected);
        if (!cleaned) return;
        if (isPlaceholderReplyBody(cleaned)) {
            for (const line of collected) {
                blocks.push({ type: 'line', text: line.trim() ? line : '' });
            }
            return;
        }
        const displayLines = collapseReplyLines(collected);
        if (displayLines.length > 0) {
            blocks.push({ type: 'reply', lines: displayLines });
            validReplyBodies.push(cleaned);
        }
    };

    for (const rawLine of rawLines) {
        if (isReplyHeading(rawLine)) {
            flushReply();
            replyHeadingCount += 1;
            blocks.push({ type: 'heading', text: formatHeadingText(rawLine) });
            inReply = true;
            continue;
        }

        if (isInternalSectionHeading(rawLine)) {
            flushReply();
            blocks.push({ type: 'heading', text: formatHeadingText(rawLine) });
            continue;
        }

        if (inReply) {
            if (isInlineReplyPrefix(rawLine) || isLooseReplyHeading(rawLine)) {
                ambiguousReply = true;
                flushReply();
                blocks.push({ type: 'line', text: rawLine });
                continue;
            }
            if (isInlineInternalPrefix(rawLine) || isStandaloneNoteLine(rawLine)) {
                flushReply();
                blocks.push({ type: 'line', text: rawLine });
                continue;
            }
            currentReplyLines.push(rawLine);
            continue;
        }

        if (isInlineReplyPrefix(rawLine)) {
            outsideInlineReplyCount += 1;
            if (outsideInlineReplyCount >= 2) ambiguousReply = true;
        } else if (isLooseReplyHeading(rawLine)) {
            outsideLooseReplyHeadingCount += 1;
        }
        blocks.push({ type: 'line', text: rawLine.trim() ? rawLine : '' });
    }

    flushReply();

    const hasMultiple = ambiguousReply
        || validReplyBodies.length >= 2
        || replyHeadingCount >= 2
        || outsideInlineReplyCount >= 2
        || (outsideInlineReplyCount >= 1 && replyHeadingCount >= 1)
        || (outsideLooseReplyHeadingCount >= 1 && replyHeadingCount >= 1);
    const insertableReply = !hasMultiple && validReplyBodies.length === 1 ? validReplyBodies[0] : '';
    const unavailableReason: ReplyUnavailableReason = insertableReply
        ? null
        : (hasMultiple ? 'multiple' : 'none');

    return {
        blocks: collapseDisplayBlocks(blocks),
        insertableReply,
        unavailableReason,
    };
}

/** The part of the answer meant for the customer: only a single unambiguous valid reply section, citations removed. */
export function replyPartOf(answer: string): string {
    return parseKnowledgeAnswer(answer).insertableReply;
}

/** Business-line label for the knowledge panel: same account lookup as the reply FAQ sidebar. */
export function knowledgeBusinessLine(accounts: Pick<MailAccount, 'id' | 'email' | 'externalCode'>[], accountId: number): string {
    const account = accounts.find(item => item.id === accountId);
    return account?.externalCode || account?.email || `账号 #${accountId}`;
}
