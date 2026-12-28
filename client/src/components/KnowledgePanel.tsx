import { useEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import { BookOpen, ChevronDown, ChevronRight, Copy, ArrowUp, CornerDownLeft, Minus, PanelRight, PictureInPicture2, ScanText, Square, ThumbsDown, ThumbsUp, Trash2, X } from 'lucide-react';
import type { Email } from '../api/client';
import { KNOWLEDGE_FEEDBACK_REASONS, knowledgeQaApi } from '../api/knowledgeQa';
import type { KnowledgeQaApi, KnowledgeQaFeedback, KnowledgeQaStage } from '../api/knowledgeQa';
import { useKnowledgeQa } from '../hooks/useKnowledgeQa';
import type { KnowledgeQaExchange } from '../hooks/useKnowledgeQa';
import KnowledgeImages from './KnowledgeImages';
import { parseKnowledgeAnswer, stripMarkdown } from '../utils/knowledgeReply';
import './KnowledgePanel.css';

interface KnowledgePanelProps {
    email: Email; businessLine: string; onClose: () => void; onCollapse?: () => void;
    /** Rendered inside the reply window's side panel, which supplies its own close control. */
    embedded?: boolean;
    onInsert?: (text: string) => void; api?: KnowledgeQaApi;
    layout?: { mode: 'dock' | 'float'; canDock: boolean; onToggle: () => void };
}

const STAGE_TEXT: Record<KnowledgeQaStage, string> = { summarizing: '正在概括邮件…', searching: '正在查找资料…', answering: '正在生成…' };
const NO_MATCH_TEXT = '知识库里没有找到相关内容';

function Cited({ text, titles }: { text: string; titles: Map<number, string> }) {
    return <>{text.split(/(\[\d+\])/).map((part, index) => {
        const match = /^\[(\d+)\]$/.exec(part);
        return match ? <span key={index} className="kp-cite" title={titles.get(Number(match[1]))}>{match[1]}</span> : part;
    })}</>;
}

export function Answer({ text, titles }: { text: string; titles: Map<number, string> }) {
    const { blocks } = parseKnowledgeAnswer(text);
    const renderLine = (line: string, key: string) => (
        <div key={key}>{line ? <Cited text={line} titles={titles} /> : '\u00a0'}</div>
    );
    return <div className="kp-answer">
        {blocks.map((block, index) => {
            if (block.type === 'heading') {
                return <div key={index} className="kp-heading"><Cited text={block.text} titles={titles} /></div>;
            }
            if (block.type === 'reply') {
                return <div key={index} className="kp-reply">
                    {block.lines.map((line, lineIndex) => renderLine(line, `${index}-${lineIndex}`))}
                </div>;
            }
            return renderLine(block.text, String(index));
        })}
    </div>;
}

const MAX_SHOWN_IMAGES = 6;

function shownImages(exchange: KnowledgeQaExchange) {
    const cited = new Set([...exchange.answer.matchAll(/\[(\d+)\]/g)].map(match => Number(match[1])));
    const pool = exchange.references.filter(item => cited.has(item.n));
    const seen = new Set<string>();
    return (pool.length ? pool : exchange.references).flatMap(item => item.images ?? [])
        .filter(image => !seen.has(image.ref) && seen.add(image.ref)).slice(0, MAX_SHOWN_IMAGES);
}

function ExchangeView({ exchange, last, onRetry, onStop, onInsert, onRate, api }: {
    exchange: KnowledgeQaExchange; last: boolean; onRetry: () => void; onStop: () => void; onInsert?: (text: string) => void; api: KnowledgeQaApi;
    onRate: (value: KnowledgeQaFeedback, reason?: string | null) => void;
}) {
    const [open, setOpen] = useState(false);
    const [expanded, setExpanded] = useState<number | null>(null);
    const [copied, setCopied] = useState(false);
    const titles = new Map(exchange.references.map(item => [item.n, item.title] as [number, string]));
    const running = exchange.status === 'running';
    const parsedAnswer = exchange.status === 'completed' && exchange.answer ? parseKnowledgeAnswer(exchange.answer) : null;
    const insertableReply = parsedAnswer?.insertableReply ?? '';
    const insertDisabledTitle = parsedAnswer?.unavailableReason === 'multiple'
        ? '当前回答包含多套参考话术，请手动复制需要的段落'
        : '当前回答不含可直接发送的参考话术，请使用复制参考';
    const copy = async () => {
        try { await navigator.clipboard.writeText(stripMarkdown(exchange.answer).replace(/\[\d+\]/g, '')); setCopied(true); setTimeout(() => setCopied(false), 1500); }
        catch { /* clipboard unavailable */ }
    };
    return <article className="kp-exchange">
        <div className="kp-question">{exchange.question}</div>
        {exchange.issues.length > 0 && <div className="kp-issues"><small>客户的问题</small>
            <ul>{exchange.issues.map((issue, index) => <li key={index}>{issue}</li>)}</ul></div>}
        {running && <div className="kp-stage" role="status">
            <span className="kp-stage-text"><span className="kp-dots" aria-hidden="true"><i /><i /><i /></span>{exchange.stage ? STAGE_TEXT[exchange.stage] : '正在处理…'}</span>
            <button type="button" className="kp-link" onClick={onStop}><Square size={12} />停止</button>
        </div>}
        {exchange.noMatch && <p className="kp-nomatch">{NO_MATCH_TEXT}</p>}
        {exchange.answer && <Answer text={exchange.answer} titles={titles} />}
        {exchange.status === 'failed' && <div className="kp-error" role="alert"><span>{exchange.errorMessage || '知识库暂时不可用，请稍后重试'}</span>
            {last && <button type="button" className="kp-link" onClick={onRetry}>重试</button>}</div>}
        {exchange.references.length > 0 && <div className="kp-refs">
            <button type="button" className="kp-link" aria-expanded={open} onClick={() => setOpen(value => !value)}>
                {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}参考资料 {exchange.references.length} 条</button>
            {open && <ul>{exchange.references.map(item => <li key={item.n}>
                <button type="button" className="kp-ref-title" onClick={() => setExpanded(value => value === item.n ? null : item.n)}>[{item.n}] {item.title}</button>
                {expanded === item.n && <p>{item.excerpt}</p>}
            </li>)}</ul>}
        </div>}
        {exchange.status === 'completed' && exchange.answer && <KnowledgeImages images={shownImages(exchange)} api={api} />}
        {exchange.status === 'completed' && exchange.answer && <div className="kp-actions">
            {onInsert && <button type="button" className="kp-primary" disabled={!insertableReply}
                title={!insertableReply ? insertDisabledTitle : undefined}
                onClick={() => { if (insertableReply) onInsert(insertableReply); }}><CornerDownLeft size={13} />插入回复</button>}
            <button type="button" className="kp-ghost" onClick={() => void copy()}><Copy size={13} />{copied ? '已复制' : '复制'}</button>
            {exchange.messageId && <span className="kp-rate" role="group" aria-label="这条回答有帮助吗">
                <button type="button" className="kp-icon" aria-label="有帮助" title="有帮助" aria-pressed={exchange.feedback === 'up'} onClick={() => onRate('up')}><ThumbsUp size={13} /></button>
                <button type="button" className="kp-icon" aria-label="没帮助" title="没帮助" aria-pressed={exchange.feedback === 'down'} onClick={() => onRate('down', exchange.feedbackReason)}><ThumbsDown size={13} /></button>
            </span>}
        </div>}
        {exchange.feedback === 'down' && <div className="kp-reasons" role="group" aria-label="没帮助的原因">
            {KNOWLEDGE_FEEDBACK_REASONS.map(reason => <button key={reason} type="button" className="kp-chip" aria-pressed={exchange.feedbackReason === reason}
                onClick={() => onRate('down', reason)}>{reason}</button>)}
            <small>{exchange.feedbackReason ? '已记录，会汇总到知识库缺口清单' : '选一个原因，帮助补全知识库'}</small>
        </div>}
        {exchange.feedbackError && <p className="kp-error" role="alert">{exchange.feedbackError}</p>}
    </article>;
}

export default function KnowledgePanel({ email, businessLine, onClose, onCollapse, embedded = false, onInsert, api = knowledgeQaApi, layout }: KnowledgePanelProps) {
    const qa = useKnowledgeQa({ emailId: email.id, api });
    const [text, setText] = useState('');
    const composing = useRef(false);
    const scroller = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLTextAreaElement>(null);
    const empty = !qa.loading && qa.exchanges.length === 0;
    const last = qa.exchanges[qa.exchanges.length - 1];
    const answerLength = last?.answer.length ?? 0;

    useEffect(() => {
        if (empty) inputRef.current?.focus();
    }, [empty]);

    useEffect(() => {
        const node = scroller.current;
        if (node && qa.running) node.scrollTop = node.scrollHeight;
    }, [qa.running, answerLength, qa.exchanges.length]);

    const [clearError, setClearError] = useState<string | null>(null);
    const clearHistory = async () => {
        if (!window.confirm('清空后，所有同事都看不到这封邮件的知识库问答记录，且无法恢复。确定清空吗？')) return;
        setClearError(null);
        try { await qa.clear(); }
        catch (error) { setClearError(error instanceof Error && error.message ? error.message : '清空记录失败，请重试'); }
    };

    const submit = (event?: FormEvent) => {
        event?.preventDefault();
        if (!text.trim() || qa.running) return;
        qa.ask(text);
        setText('');
    };
    const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
        if (event.key === 'Enter' && !event.shiftKey && !composing.current && !event.nativeEvent.isComposing) submit(event);
    };
    const input = <form className="kp-composer" onSubmit={submit}>
        <textarea ref={inputRef} value={text} rows={empty ? 3 : 2} aria-label="向知识库提问" maxLength={500} disabled={qa.running}
            placeholder={empty ? '例如：年订阅怎么退款' : '继续追问'}
            onChange={event => setText(event.target.value)} onKeyDown={onKey}
            onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }} />
        <div className="kp-toolbar">
            <button type="button" className="kp-chip" title="让 AI 读整封邮件分析（较慢）" disabled={qa.running} onClick={qa.analyze}><ScanText size={13} />整封邮件分析</button>
            <span className="kp-spacer" />
            <span className="kp-hint">Enter 发送 · Shift+Enter 换行</span>
            <button type="submit" className="kp-send" aria-label="发送" title="发送" disabled={!text.trim() || qa.running}><ArrowUp size={16} /></button>
        </div>
    </form>;

    return <section className="kp" aria-label="知识库" data-email-id={email.id}>
        <header className="kp-header">
            <span className="kp-title"><BookOpen size={16} /><strong>知识库</strong><span className="kp-line">{businessLine}</span></span>
            {!qa.loading && qa.exchanges.length > 0 && <button type="button" className="kp-icon-btn" title="清空记录" aria-label="清空记录"
                disabled={qa.running} onClick={() => void clearHistory()}><Trash2 size={15} /></button>}
            {layout && !embedded && (layout.mode === 'dock'
                ? <button type="button" className="kp-icon-btn" title="改为浮窗" aria-label="改为浮窗" onClick={layout.onToggle}><PictureInPicture2 size={15} /></button>
                : <button type="button" className="kp-icon-btn" title={layout.canDock ? '停靠到右侧' : '屏幕宽度不足，无法停靠'} aria-label={layout.canDock ? '停靠到右侧' : '屏幕宽度不足，无法停靠'}
                    disabled={!layout.canDock} onClick={layout.onToggle}><PanelRight size={15} /></button>)}
            {onCollapse && !embedded && <button type="button" className="kp-icon-btn" title="收起知识库" aria-label="收起知识库" onClick={onCollapse}><Minus size={16} /></button>}
            {!embedded && <button type="button" className="kp-icon-btn" title="关闭知识库" aria-label="关闭知识库" onClick={onClose}><X size={16} /></button>}
        </header>
        {qa.historyError && <div className="kp-error kp-banner" role="alert">{qa.historyError}</div>}
        {clearError && <div className="kp-error kp-banner" role="alert">{clearError}</div>}
        {qa.loading ? <div className="kp-empty" role="status">加载中…</div> : empty ? <div className="kp-empty kp-ask-first">
            <div className="kp-empty-block">
                <span className="kp-badge"><BookOpen size={20} /></span>
                <h3>向知识库提问</h3>
                <p>用一句话概括客户的问题，答案更快更准</p>
                {input}
            </div>
        </div> : <div className="kp-scroll" ref={scroller} aria-label="问答记录">
            {qa.exchanges.map((exchange, index) => <ExchangeView key={exchange.key} exchange={exchange} last={index === qa.exchanges.length - 1}
                onRetry={qa.retry} onStop={qa.stop} onInsert={onInsert} onRate={(value, reason) => qa.rate(exchange.key, value, reason)} api={api} />)}
        </div>}
        {!qa.loading && !empty && <div className="kp-composer-wrap">{input}</div>}
    </section>;
}
