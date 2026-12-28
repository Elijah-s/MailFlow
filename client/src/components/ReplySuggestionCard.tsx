import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowRight, BookOpen, ChevronDown, ChevronRight, CopyCheck, CornerDownLeft, LoaderCircle, RefreshCw, Sparkles, TriangleAlert, X } from 'lucide-react';
import { knowledgeQaApi } from '../api/knowledgeQa';
import { REPLY_SUGGESTION_INSERT_ERROR, REPLY_SUGGESTION_REJECT_REASONS, replySuggestionsApi } from '../api/replySuggestions';
import type { ReplySuggestion, ReplySuggestionsApi } from '../api/replySuggestions';
import { Answer } from './KnowledgePanel';
import KnowledgeImages from './KnowledgeImages';
import './ReplySuggestionCard.css';

interface ReplySuggestionCardProps {
    emailId: number;
    categoryLabel: (name: string) => string;
    onInsert: (text: string, suggestionId: string, branchIndex?: number) => boolean | void;
    beforeInsert?: () => boolean;
    onNavigateEmail?: (emailId: number) => void;
    onCloseDuplicate?: () => void;
    onCloseNoReply?: (category: string | null) => void;
    onOpenKnowledge?: () => void;
    /** Shown on demand from the 「AI 建议」 button; the card stays mounted while hidden so the button can show readiness. */
    visible?: boolean;
    onClose?: () => void;
    onAvailability?: (state: ReplySuggestionAvailability) => void;
    api?: ReplySuggestionsApi;
}
export type ReplySuggestionAvailability = 'none' | 'preparing' | 'ready';
const COVERAGE = { full: '完整覆盖', partial: '部分覆盖', none: '知识库未覆盖' } as const;
const OUTCOME = { unchanged: '已原样采用', edited: '已修改后采用', rewritten: '已改写后发送', used: '已采用', not_used: '未使用', rejected: '已标记不采用' } as const;
const POLISH_HINT = '插入后请点润色，生成客户语言的回复';
const POLL_MS = 5000;
const POLL_LIMIT = 150; // about twelve minutes, covering the ten-minute settle window
const HIDDEN_SKIPS = new Set(['spam', 'automated_sender', 'disabled', 'empty', 'handled']);
const errorText = (error: unknown, fallback = '操作失败，请重试') => error instanceof Error && error.message.trim() ? error.message : fallback;

function composeBranchReply(detail: NonNullable<ReplySuggestion['caseDetail']>, branchIndex: number): string {
    const branch = detail.conditionalReplies[branchIndex];
    if (!branch) return '';
    const shared = detail.replyZh.trim();
    if (!shared || branch.mode === 'replace') return branch.replyZh;
    return `${shared}\n\n${branch.replyZh}`;
}

export default function ReplySuggestionCard({ emailId, categoryLabel, onInsert, beforeInsert, onNavigateEmail, onCloseDuplicate, onCloseNoReply, onOpenKnowledge,
    visible = true, onClose, onAvailability, api = replySuggestionsApi }: ReplySuggestionCardProps) {
    const [suggestion, setSuggestion] = useState<ReplySuggestion | null>(null);
    const [loaded, setLoaded] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [open, setOpen] = useState(true);
    const [card, setCard] = useState<HTMLElement | null>(null);
    const [fullDraft, setFullDraft] = useState(false);
    const [clamped, setClamped] = useState(false);
    const [details, setDetails] = useState(false);
    const [rejecting, setRejecting] = useState(false);
    const [polls, setPolls] = useState(0);
    const [version, setVersion] = useState(0);
    const [nowMs, setNowMs] = useState(() => Date.now());
    const busyRef = useRef(false);
    const mounted = useRef(false);
    const latestOnInsert = useRef(onInsert);
    const latestBeforeInsert = useRef(beforeInsert);

    useLayoutEffect(() => {
        mounted.current = true;
        return () => { mounted.current = false; };
    }, []);
    useLayoutEffect(() => { latestOnInsert.current = onInsert; }, [onInsert]);
    useLayoutEffect(() => { latestBeforeInsert.current = beforeInsert; }, [beforeInsert]);

    useEffect(() => {
        const request = new AbortController();
        api.forEmail(emailId, request.signal).then(value => { if (!request.signal.aborted) { setSuggestion(value); setLoaded(true); } })
            .catch(() => { if (!request.signal.aborted) { setSuggestion(null); setLoaded(true); } });
        return () => request.abort();
    }, [api, emailId, version]);

    // The worker prepares the draft in the background; poll a while so the card fills in by itself.
    const preparing = suggestion?.status === 'pending' || suggestion?.status === 'running';
    useEffect(() => {
        if (!preparing || polls >= POLL_LIMIT) return;
        const timer = setTimeout(() => { setNowMs(Date.now()); setPolls(value => value + 1); setVersion(value => value + 1); }, POLL_MS);
        return () => clearTimeout(timer);
    }, [preparing, polls]);

    // The card sits above the email body, so a long draft is folded until asked for.
    const [draftNode, setDraftNode] = useState<HTMLDivElement | null>(null);
    useEffect(() => {
        if (!draftNode || typeof ResizeObserver === 'undefined') return;
        const observer = new ResizeObserver(() => setClamped(draftNode.classList.contains('is-folded') && draftNode.scrollHeight > draftNode.clientHeight + 1));
        observer.observe(draftNode);
        return () => observer.disconnect();
    }, [draftNode]);

    const act = async (run: () => Promise<ReplySuggestion>, onSuccess?: () => boolean | void, fallback?: string) => {
        if (busyRef.current) return;
        busyRef.current = true;
        setBusy(true);
        setError(null);
        try {
            const value = await run();
            if (!mounted.current) return;
            setSuggestion(value);
            setPolls(0);
            setNowMs(Date.now());
            if (onSuccess?.() === false) setSuggestion({ ...value, insertedAt: null });
        } catch (failure) {
            if (mounted.current) setError(errorText(failure, fallback));
        } finally {
            busyRef.current = false;
            if (mounted.current) setBusy(false);
        }
    };

    const hidden = !suggestion || suggestion.status === 'superseded' || (suggestion.status === 'skipped' && HIDDEN_SKIPS.has(suggestion.skipReason || ''));
    const availability: ReplySuggestionAvailability = !loaded || hidden ? 'none'
        : suggestion.status === 'pending' || suggestion.status === 'running' ? 'preparing' : suggestion.status === 'ready' && !suggestion.outcome ? 'ready' : 'none';
    const notBeforeMs = Date.parse(suggestion?.notBefore || '');
    const settleMinutes = suggestion?.status === 'pending' && nowMs && Number.isFinite(notBeforeMs)
        ? Math.max(1, Math.ceil((notBeforeMs - nowMs) / 60000)) : 0;
    const settlePending = settleMinutes > 0 && notBeforeMs > nowMs + 5000;
    useEffect(() => { onAvailability?.(availability); }, [availability, onAvailability]);
    useEffect(() => { if (visible && card?.scrollIntoView) card.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }, [visible, card]);

    if (!visible || !loaded) return null;
    if (hidden || !suggestion) return <section ref={setCard} className="rs-card" aria-label="AI 建议回复">
        <header className="rs-head"><span className="rs-title"><Sparkles size={15} className="rs-mark" />AI 建议回复</span>
            {onClose && <button type="button" className="rs-close" aria-label="关闭 AI 建议" onClick={onClose}><X size={14} /></button>}</header>
        <div className="rs-body">
            <p className="rs-status rs-empty">当前为按需生成模式，点击下方按钮即可结合知识库与往来邮件生成建议回复。</p>
            <div className="rs-actions">
                <button type="button" className="rs-primary" disabled={busy} onClick={() => act(() => api.generate(emailId))}>
                    <Sparkles size={13} />{busy ? '正在发起生成…' : '生成建议回复'}
                </button>
            </div>
            {error && <p className="rs-status is-error" role="alert">{error}</p>}
        </div>
    </section>;

    const titles = new Map(suggestion.references.map(item => [item.n, item.title] as [number, string]));
    const images = suggestion.references.flatMap(item => item.images ?? []).slice(0, 6);
    const ready = suggestion.status === 'ready';
    const detail = suggestion.caseDetail && Number(suggestion.caseDetail.version) === 2 ? suggestion.caseDetail : null;
    const branches = detail?.conditionalReplies ?? [];
    const v2NoReply = ready && detail?.caseType === 'no_reply';
    const noReply = ready && suggestion.intent === 'no_reply_needed' && !detail;
    const v2Empty = Boolean(detail) && !v2NoReply && !detail?.replyZh && branches.length === 0 && (detail?.mustCheck?.length ?? 0) === 0;
    const uncovered = ready && !noReply && !v2NoReply && (detail ? v2Empty : suggestion.coverage === 'none');
    const related = suggestion.relatedEmailIds?.length ?? 0;
    const insert = (text: string, branchIndex?: number) => {
        if (latestBeforeInsert.current?.() === false) return;
        void act(
            () => branchIndex === undefined ? api.insert(suggestion.id) : api.insert(suggestion.id, { branchIndex }),
            () => latestOnInsert.current(text, suggestion.id, branchIndex),
            REPLY_SUGGESTION_INSERT_ERROR,
        );
    };
    const secondaryActions = !suggestion.outcome && <div className="rs-actions">
        <button type="button" className="rs-ghost" disabled={busy} onClick={() => act(() => api.regenerate(suggestion.id))}><RefreshCw size={13} />重新生成</button>
        <button type="button" className="rs-ghost" disabled={busy} aria-expanded={rejecting} onClick={() => setRejecting(value => !value)}><X size={13} />不采用</button>
        {suggestion.insertedAt && <small>已插入回复框，发送后会记录采用情况</small>}
    </div>;
    const rejectReasons = rejecting && !suggestion.outcome && <div className="rs-reasons" role="group" aria-label="不采用的原因">
        {REPLY_SUGGESTION_REJECT_REASONS.map(reason => <button key={reason} type="button" className="rs-chip" disabled={busy}
            onClick={() => { setRejecting(false); act(() => api.reject(suggestion.id, reason)); }}>{reason}</button>)}</div>;

    return <section ref={setCard} className={`rs-card${suggestion.riskLevel === 'high' ? ' is-high' : ''}`} aria-label="AI 建议回复">
        <header className="rs-head">
            <button type="button" className="rs-toggle" aria-expanded={open} onClick={() => setOpen(value => !value)}>
                {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}<Sparkles size={15} className="rs-mark" /><span>AI 建议回复</span></button>
            <span className="rs-pills">
                {ready && !noReply && !v2NoReply && suggestion.coverage && <span className={`rs-pill is-${suggestion.coverage}`}>{COVERAGE[suggestion.coverage]}</span>}
                {ready && suggestion.riskLevel === 'medium' && <span className="rs-pill is-medium">需留意</span>}
                {ready && suggestion.riskLevel === 'high' && <span className="rs-pill is-high"><TriangleAlert size={11} />高风险，请人工判断</span>}
                {ready && suggestion.predictedCategory && <span className="rs-pill">{categoryLabel(suggestion.predictedCategory)}</span>}
                {related > 1 && <span className="rs-pill">合并回复 {related} 封来信</span>}
                {suggestion.contactCount >= 2 && <span className="rs-pill">第 {suggestion.contactCount} 次来信</span>}
                {suggestion.riskReason === 'previous_auto_reply' && <span className="rs-pill">上次为 AI 自动回复</span>}
                {suggestion.outcome && <span className="rs-pill is-done">{OUTCOME[suggestion.outcome]}</span>}
            </span>
            {onClose && <button type="button" className="rs-close" aria-label="关闭 AI 建议" onClick={onClose}><X size={14} /></button>}
        </header>
        {open && <div className="rs-body">
            {preparing && <p className="rs-status" role="status"><LoaderCircle size={14} className="rs-spin" />
                {settlePending ? `客户可能还会补充邮件，约 ${settleMinutes} 分钟后开始准备建议`
                    : polls >= POLL_LIMIT ? '建议还在准备中，稍后刷新查看'
                        : '正在根据知识库准备建议回复…'}</p>}

            {suggestion.status === 'failed' && <div className="rs-status is-error" role="alert"><span>{suggestion.error || '建议生成失败'}</span>
                <button type="button" className="rs-ghost" disabled={busy} onClick={() => act(() => api.regenerate(suggestion.id))}><RefreshCw size={13} />重新生成</button></div>}

            {suggestion.status === 'merged' && <div className="rs-note">
                <p>该客户有更新的来信，建议在最新一封统一回复，本封可按重复邮件结案。</p>
                <div className="rs-actions">
                    {suggestion.mergedIntoEmailId && onNavigateEmail && <button type="button" className="rs-primary" onClick={() => onNavigateEmail(suggestion.mergedIntoEmailId as number)}>去最新来信<ArrowRight size={13} /></button>}
                    {onCloseDuplicate && <button type="button" className="rs-ghost" onClick={onCloseDuplicate}><CopyCheck size={13} />按重复邮件结案</button>}
                </div></div>}

            {suggestion.status === 'skipped' && suggestion.skipReason === 'duplicate' && <div className="rs-note">
                <p>这封与客户之前发来的内容相同，是重复来信，不再单独生成建议。</p>
                <div className="rs-actions">
                    {suggestion.mergedIntoEmailId && onNavigateEmail && <button type="button" className="rs-primary" onClick={() => onNavigateEmail(suggestion.mergedIntoEmailId as number)}>查看原来信<ArrowRight size={13} /></button>}
                    {onCloseDuplicate && <button type="button" className="rs-ghost" onClick={onCloseDuplicate}><CopyCheck size={13} />按重复邮件结案</button>}
                </div></div>}

            {suggestion.status === 'skipped' && suggestion.skipReason === 'cap' && <p className="rs-status">今日建议额度已用完，这封没有生成建议。</p>}

            {v2NoReply && <div className="rs-note">
                <p className="rs-no-reply-line">这封邮件不需要回复{detail?.notes ? `：${detail.notes}` : ''}</p>
                {onCloseNoReply && !suggestion.outcome && <div className="rs-actions"><button type="button" className="rs-primary" onClick={() => onCloseNoReply(suggestion.predictedCategory)}>无需回复结案</button></div>}</div>}

            {noReply && <div className="rs-note">
                <p>客户已确认，没有新的问题，建议无需回复直接结案。</p>
                {onCloseNoReply && !suggestion.outcome && <div className="rs-actions"><button type="button" className="rs-primary" onClick={() => onCloseNoReply(suggestion.predictedCategory)}>无需回复结案</button></div>}</div>}

            {uncovered && <div className="rs-note">
                <p>知识库里没有找到能回答这封邮件的内容，已记入知识库缺口清单。</p>
                {onOpenKnowledge && <div className="rs-actions"><button type="button" className="rs-ghost" onClick={onOpenKnowledge}><BookOpen size={13} />问知识库</button></div>}</div>}

            {ready && detail && !v2NoReply && !v2Empty && <>
                {detail.replyZh && <>
                    {branches.length > 0 && <p className="rs-subtitle">公共回复（可直接回答部分）</p>}
                    <div ref={setDraftNode} className={`rs-draft${fullDraft ? '' : ' is-folded'}${clamped ? ' is-clamped' : ''}`} lang="zh-CN">{detail.replyZh}</div>
                    {(clamped || fullDraft) && <button type="button" className="rs-link" aria-expanded={fullDraft} onClick={() => setFullDraft(value => !value)}>
                        {fullDraft ? <ChevronDown size={13} /> : <ChevronRight size={13} />}{fullDraft ? '收起' : '展开全文'}</button>}
                </>}
                {detail.basis.length > 0 && <div className="rs-basis"><span className="rs-basis-label">依据</span>
                    <ul className="rs-chips">{detail.basis.map(item => <li key={item}>{item}</li>)}</ul></div>}
                {detail.notes && <p className="rs-notes">{detail.notes}</p>}
                {detail.missingKnowledgeQuestions && detail.missingKnowledgeQuestions.length > 0 && <p className="rs-missing">
                    知识库未覆盖：{detail.missingKnowledgeQuestions.join('；')}
                </p>}
                {detail.replyZh && !suggestion.outcome && <div className="rs-actions">
                    <button type="button" className={branches.length > 0 ? 'rs-ghost' : 'rs-primary'} disabled={busy} onClick={() => insert(detail.replyZh)}>
                        <CornerDownLeft size={13} />{branches.length > 0 ? '仅插入公共回复' : '插入回复'}
                    </button>
                </div>}
                {detail.mustCheck.length > 0 && <div className="rs-checks">
                    <p className="rs-subtitle">需核实</p>
                    <ul>{detail.mustCheck.map(item => <li key={item}>{item}</li>)}</ul>
                </div>}
                {branches.length > 0 && <div className="rs-branches">
                    {branches.map((branch, index) => {
                        const isMixed = Boolean(detail.replyZh);
                        const isReplace = isMixed && branch.mode === 'replace';
                        const actionLabel = isMixed ? (isReplace ? '整封插入' : '组合插入') : '插入';
                        return <div className="rs-branch" key={`${index}:${branch.if}`}>
                            <div className="rs-branch-copy">
                                <strong className="rs-condition">
                                    {branch.if}
                                    {isMixed && <span className="rs-mode-tag">{isReplace ? '整封替换' : '追加到公共回复'}</span>}
                                </strong>
                                <p>{branch.replyZh}</p>
                            </div>
                            {!suggestion.outcome && <button type="button" className={isMixed ? 'rs-primary' : 'rs-ghost'} disabled={busy}
                                onClick={() => insert(composeBranchReply(detail, index), index)}>{actionLabel}</button>}
                        </div>;
                    })}
                </div>}
                <p className="rs-hint">{POLISH_HINT}</p>
                {secondaryActions}
                {rejectReasons}
            </>}

            {ready && !detail && !noReply && suggestion.customerDraft && <>
                <div ref={setDraftNode} className={`rs-draft${fullDraft ? '' : ' is-folded'}${clamped ? ' is-clamped' : ''}`} lang={suggestion.customerLanguage || undefined}>{suggestion.customerDraft}</div>
                {(clamped || fullDraft) && <button type="button" className="rs-link" aria-expanded={fullDraft} onClick={() => setFullDraft(value => !value)}>
                    {fullDraft ? <ChevronDown size={13} /> : <ChevronRight size={13} />}{fullDraft ? '收起' : '展开全文'}</button>}
                <button type="button" className="rs-link" aria-expanded={details} onClick={() => setDetails(value => !value)}>
                    {details ? <ChevronDown size={13} /> : <ChevronRight size={13} />}中文要点与出处</button>
                {details && <div className="rs-details">
                    {suggestion.chineseAnswer && <Answer text={suggestion.chineseAnswer} titles={titles} />}
                    {suggestion.references.length > 0 && <ul className="rs-refs">{suggestion.references.map(item => <li key={item.n}>[{item.n}] {item.title}</li>)}</ul>}
                    {images.length > 0 && <KnowledgeImages images={images} api={knowledgeQaApi} />}
                </div>}
                {!suggestion.outcome && <div className="rs-actions">
                    <button type="button" className="rs-primary" disabled={busy} onClick={() => insert(suggestion.customerDraft as string)}><CornerDownLeft size={13} />插入回复</button>
                </div>}
                {secondaryActions}
                {rejectReasons}
            </>}
            {error && <p className="rs-status is-error" role="alert">{error}</p>}
        </div>}
    </section>;
}
