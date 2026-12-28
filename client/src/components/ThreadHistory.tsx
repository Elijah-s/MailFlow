import { useEffect, useState, useMemo, useCallback, useRef } from 'react';
import { ChevronRight, Loader, Languages } from 'lucide-react';
import type { Email, ThreadSummaryResponse } from '../api/client';
import type { ThreadItem } from '../api/types/mail';
import { api } from '../api/client';
import { extractLatestVisibleBody } from '../utils/threadUtils';
import { extractEmailTranslationSourceText } from '../utils/htmlText';
import { useEmailTranslation } from '../hooks/useEmailTranslation';
import type { TranslationSegment } from '../hooks/useEmailTranslation';
import './ThreadHistory.css';

export interface PrefetchedThreadState {
    emailId: number;
    items: ThreadItem[];
    loading: boolean;
    error: string | null;
}

interface ThreadHistoryProps {
    emailId: number;
    onRetry?: () => void;
    prefetchedThread?: PrefetchedThreadState | null;
}

interface SummaryState {
    summaryZh: string | null;
    loading: boolean;
    error: boolean;
}

interface ThreadSummaryState {
    data: ThreadSummaryResponse | null;
    loading: boolean;
    error: string | null;
}

function formatSender(email: ThreadItem) {
    if (email.direction === 'outgoing') {
        return email.MailAccount?.email || email.from || '已发送';
    }
    return email.fromName || email.from || '未知发件人';
}

function formatRecipient(email: ThreadItem) {
    return email.to || email.MailAccount?.email || '未知收件人';
}

function getSnippet(text: string, maxLen = 140) {
    const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
    if (cleaned.length <= maxLen) return cleaned;
    return cleaned.slice(0, maxLen) + '…';
}

function ThreadCard({
    item: entry, seedId,
    isCurrent,
    summaryState,
    onToggle,
    isExpanded,
}: {
    item: ThreadItem;
    seedId: number;
    isCurrent: boolean;
    summaryState: SummaryState;
    onToggle: () => void;
    isExpanded: boolean;
}) {
    const [loaded,setLoaded] = useState<Email|null>(null);
    const [failure,setFailure] = useState(false);
    const [retry,setRetry] = useState(0);
    const item = loaded || entry;
    const detail = 'summaryOnly' in item ? null : item;
    useEffect(() => {
        if (!isExpanded || detail) return;
        const controller = new AbortController();
        api.getThreadItem(seedId,entry.id,controller.signal).then(result => {
            if (controller.signal.aborted) return;
            if (result.accountId !== entry.accountId) throw new Error('历史邮件已变更');
            setLoaded(result);
        }).catch(() => { if (!controller.signal.aborted) setFailure(true); });
        return () => controller.abort();
    }, [isExpanded, detail, seedId,entry.id,entry.accountId,retry]);
    const isOutgoing = item.direction === 'outgoing';
    const visibleBody = useMemo(() => detail ? extractLatestVisibleBody(detail) : entry.preview, [detail,entry.preview]);
    const sourceText = useMemo(
        () => detail ? extractEmailTranslationSourceText(detail) || visibleBody || detail.body || '' : '',
        [detail, visibleBody],
    );

    const {
        segments,
        loading: transLoading,
        error: transError,
        statusMessage: transStatusMessage,
        translate,
        showTranslation,
        setShowTranslation,
    } = useEmailTranslation({
        emailId: item.id,
        sourceText,
    });
    const autoTranslateStartedRef = useRef(false);

    useEffect(() => {
        if (!detail || !isExpanded || autoTranslateStartedRef.current) return;
        autoTranslateStartedRef.current = true;
        translate();
    }, [detail, isExpanded, translate]);

    const handleToggleTranslation = useCallback((e: React.MouseEvent) => {
        e.stopPropagation();
        setShowTranslation(!showTranslation);
    }, [showTranslation, setShowTranslation]);

    const handleRetryTranslation = useCallback((e: React.MouseEvent) => {
        e.stopPropagation();
        translate();
    }, [translate]);

    return (
        <div className={`thread-history-item ${isCurrent ? 'current' : ''} ${isExpanded ? 'expanded' : ''}`}>
            <button
                type="button"
                className="thread-history-item-header"
                onClick={onToggle}
                aria-expanded={isExpanded}
            >
                <span className={`thread-dir ${isOutgoing ? 'outgoing' : 'incoming'}`}>
                    {isOutgoing ? '已发' : '来信'}
                </span>
                <span className="thread-who">
                    {formatSender(item)} → {formatRecipient(item)}
                </span>
                <span className="thread-when">
                    {new Date(item.receivedAt).toLocaleString('zh-CN', {
                        month: '2-digit', day: '2-digit',
                        hour: '2-digit', minute: '2-digit',
                    })}
                </span>
                <ChevronRight className="thread-chevron" size={14} />
            </button>

            {/* Collapsed: split preview */}
            {!isExpanded && (
                <div className="thread-collapsed-preview">
                    <div className="thread-preview-left">
                        <span className="thread-preview-label">原文</span>
                        <span className="thread-preview-text">{getSnippet(visibleBody || detail?.body || '')}</span>
                    </div>
                    <div className="thread-preview-right">
                        <span className="thread-preview-label">摘要</span>
                        {summaryState.loading ? (
                            <span className="thread-summary-loading"><Loader size={10} className="spinning" /> 生成中...</span>
                        ) : summaryState.error ? (
                            <span className="thread-summary-error">摘要生成失败</span>
                        ) : summaryState.summaryZh ? (
                            <span className="thread-summary-text">{summaryState.summaryZh}</span>
                        ) : (
                            <span className="thread-summary-empty">暂无摘要</span>
                        )}
                    </div>
                </div>
            )}

            {/* Expanded: full body + translation */}
            {isExpanded && !detail && <div className="thread-body-expanded">
                {failure ? <button type="button" onClick={() => { setFailure(false); setRetry(value=>value+1); }}>加载失败，重试</button> : '加载历史邮件…'}
            </div>}
            {isExpanded && detail && (
                <div className="thread-body-expanded">
                    <div className="thread-body-subject">
                        {isCurrent && <strong>当前</strong>}
                        <span title={item.subject}>{item.subject}</span>
                    </div>
                    <div className="thread-body-meta">
                        {item.from && <span>发件人：{item.fromName || item.from}</span>}
                        {item.to && <span>收件人：{item.to}</span>}
                    </div>
                    <div className="thread-body-text">
                        {(visibleBody || detail?.body || '暂无内容')
                            .split('\n')
                            .map((line, i) => <p key={i}>{line || ' '}</p>)}
                    </div>

                    {/* Per-card translation */}
                    <div className="thread-translate-section">
                        <div className="thread-translate-head">
                            <span className="thread-translate-title">
                                <Languages size={12} />
                                中文对照翻译
                            </span>
                            {transLoading ? (
                                <span className="thread-summary-loading">
                                    <Loader size={10} className="spinning" />
                                    {transStatusMessage || '翻译中...'}
                                </span>
                            ) : segments && segments.length > 0 ? (
                                <button
                                    type="button"
                                    className={`thread-translate-btn ${showTranslation ? 'active' : ''}`}
                                    onClick={handleToggleTranslation}
                                >
                                    {showTranslation ? '隐藏' : '显示'}
                                </button>
                            ) : transError ? (
                                <button
                                    type="button"
                                    className="thread-translate-btn"
                                    onClick={handleRetryTranslation}
                                >
                                    重试
                                </button>
                            ) : null}
                        </div>

                        {transError && <span className="thread-translate-error">{transError}</span>}

                        {transLoading && (!segments || segments.length === 0) && (
                            <div className="thread-translation-placeholder">
                                正在准备中文对照，原文可先阅读。
                            </div>
                        )}

                        {showTranslation && segments && segments.length > 0 && (
                            <div className="thread-translation-segments">
                                {segments.map((seg: TranslationSegment, idx: number) => (
                                    <div key={idx} className="thread-translation-row">
                                        <div className="thread-trans-original">{seg.original}</div>
                                        <div className="thread-trans-translated">{seg.translated}</div>
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>
                </div>
            )}
        </div>
    );
}

export default function ThreadHistory({ emailId, prefetchedThread, onRetry }: ThreadHistoryProps) {
    const [attempt, setAttempt] = useState(0);
    const [fetchedItems, setFetchedItems] = useState<ThreadItem[]>([]);
    const [fetchedLoading, setFetchedLoading] = useState(false);
    const [fetchedError, setFetchedError] = useState<string | null>(null);
    const [expandedId, setExpandedId] = useState<number | null>(emailId);
    const [summaries, setSummaries] = useState<Record<number, SummaryState>>({});
    const [threadSummary, setThreadSummary] = useState<ThreadSummaryState>({
        data: null,
        loading: false,
        error: null,
    });

    const hasPrefetched = prefetchedThread !== undefined;
    const isPrefetchedCurrent = hasPrefetched && prefetchedThread?.emailId === emailId;
    const items = useMemo(
        () => (hasPrefetched ? (isPrefetchedCurrent ? prefetchedThread.items : []) : fetchedItems),
        [hasPrefetched, isPrefetchedCurrent, prefetchedThread, fetchedItems],
    );
    const loading = hasPrefetched ? (!isPrefetchedCurrent || prefetchedThread.loading) : fetchedLoading;
    const error = hasPrefetched ? (isPrefetchedCurrent ? prefetchedThread.error : null) : fetchedError;

    useEffect(() => {
        setExpandedId(emailId);
    }, [emailId]);

    useEffect(() => {
        if (hasPrefetched) return;

        const controller = new AbortController();

        const loadThread = async () => {
            try {
                setFetchedLoading(true);
                setFetchedError(null);
                const data = await api.getEmailThread(emailId, { signal: controller.signal });
                if (controller.signal.aborted) return;
                setFetchedItems(data.results || []);
                setExpandedId(emailId);
            } catch (err) {
                if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) return;
                setFetchedError(err instanceof Error ? err.message : '会话加载失败');
            } finally {
                if (!controller.signal.aborted) setFetchedLoading(false);
            }
        };

        void loadThread();
        return () => { controller.abort(); };
    }, [emailId, hasPrefetched, attempt]);

    // Fetch backend-owned Chinese summaries for the thread.
    useEffect(() => {
        if (items.length <= 1 || !items.some(item => item.id === emailId)) {
            setSummaries({});
            setThreadSummary({ data: null, loading: false, error: null });
            return;
        }

        const initStates: Record<number, SummaryState> = {};
        for (const item of items) {
            initStates[item.id] = { summaryZh: null, loading: true, error: false };
        }

        setSummaries(initStates);
        setThreadSummary({ data: null, loading: true, error: null });

        const controller = new AbortController();

        const fetchSummary = async () => {
            try {
                const result = await api.getThreadSummary(emailId, { signal: controller.signal });
                if (controller.signal.aborted) return;

                setThreadSummary({ data: result, loading: false, error: null });
                setSummaries(prev => {
                    const next = { ...prev };
                    for (const item of items) {
                        const summaryZh = result.emailSummaries[item.id] || null;
                        next[item.id] = {
                            summaryZh,
                            loading: false,
                            error: false,
                        };
                    }
                    return next;
                });
            } catch (err) {
                if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) return;
                setThreadSummary({
                    data: null,
                    loading: false,
                    error: err instanceof Error ? err.message : '摘要生成失败',
                });
                setSummaries(prev => {
                    const next = { ...prev };
                    for (const item of items) {
                        next[item.id] = {
                            summaryZh: null,
                            loading: false,
                            error: true,
                        };
                    }
                    return next;
                });
            }
        };

        void fetchSummary();
        return () => { controller.abort(); };
    }, [emailId, items]);

    if (loading) {
        return (
            <section className="thread-history">
                <div className="thread-history-loading">
                    <Loader size={14} className="spinning" />
                    <span>加载会话...</span>
                </div>
            </section>
        );
    }

    if (error) return (
        <section className="thread-history thread-history-header" role="alert">
            往来记录加载失败，当前邮件仍可阅读。
            <button type="button" onClick={hasPrefetched ? onRetry : () => setAttempt(value => value + 1)}>重试</button>
        </section>
    );
    if (items.length <= 1) return null;

    return (
        <section className="thread-history">
            <div className="thread-history-header">
                <span>往来记录</span>
                <span>{items.length} 封</span>
            </div>
            <div className="thread-overall-summary">
                <div className="thread-overall-summary-head">
                    <span>历史摘要</span>
                    {threadSummary.loading ? (
                        <span className="thread-summary-loading"><Loader size={10} className="spinning" /> 生成中...</span>
                    ) : threadSummary.data ? (
                        <span className="thread-summary-cache-state">{threadSummary.data.cached ? '已缓存' : '新生成'}</span>
                    ) : null}
                </div>
                {threadSummary.error ? (
                    <div className="thread-summary-error">{threadSummary.error}</div>
                ) : threadSummary.data ? (
                    <>
                        <p className="thread-overall-summary-text">{threadSummary.data.overviewZh}</p>
                        <div className="thread-summary-detail-grid">
                            {threadSummary.data.keyFacts.length > 0 && (
                                <div>
                                    <span>关键事实</span>
                                    <ul>{threadSummary.data.keyFacts.map((item, idx) => <li key={idx}>{item}</li>)}</ul>
                                </div>
                            )}
                            {threadSummary.data.previousActions.length > 0 && (
                                <div>
                                    <span>已处理</span>
                                    <ul>{threadSummary.data.previousActions.map((item, idx) => <li key={idx}>{item}</li>)}</ul>
                                </div>
                            )}
                            {threadSummary.data.pendingItems.length > 0 && (
                                <div>
                                    <span>待跟进</span>
                                    <ul>{threadSummary.data.pendingItems.map((item, idx) => <li key={idx}>{item}</li>)}</ul>
                                </div>
                            )}
                        </div>
                    </>
                ) : (
                    <p className="thread-overall-summary-text muted">暂无历史摘要</p>
                )}
            </div>
            <div className="thread-history-list">
                {items.map(item => {
                    const isCurrent = item.id === emailId;
                    const isExpanded = expandedId === item.id;

                    return (
                        <ThreadCard
                            key={emailId + ':' + item.id}
                            seedId={emailId}
                            item={item}
                            isCurrent={isCurrent}
                            isExpanded={isExpanded}
                            summaryState={summaries[item.id] || { summaryZh: null, loading: true, error: false }}
                            onToggle={() => setExpandedId(prev => prev === item.id ? null : item.id)}
                        />
                    );
                })}
            </div>
        </section>
    );
}
