import { useEffect, useState, useMemo, useCallback, useRef } from 'react';
import { ChevronRight, Loader, Languages } from 'lucide-react';
import type { Email, ThreadSummaryResponse } from '../api/client';
import { api } from '../api/client';
import { extractLatestVisibleBody } from '../utils/threadUtils';
import { useEmailTranslation } from '../hooks/useEmailTranslation';
import type { TranslationSegment } from '../hooks/useEmailTranslation';
import './ThreadHistory.css';

interface ThreadHistoryProps {
    emailId: number;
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

function formatSender(email: Email) {
    if (email.direction === 'outgoing') {
        return email.MailAccount?.email || email.from || '已发送';
    }
    return email.fromName || email.from || '未知发件人';
}

function formatRecipient(email: Email) {
    return email.to || email.MailAccount?.email || '未知收件人';
}

function getSnippet(text: string, maxLen = 140) {
    const cleaned = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    if (cleaned.length <= maxLen) return cleaned;
    return cleaned.slice(0, maxLen) + '…';
}

function ThreadCard({
    item,
    isCurrent,
    summaryState,
    onToggle,
    isExpanded,
}: {
    item: Email;
    isCurrent: boolean;
    summaryState: SummaryState;
    onToggle: () => void;
    isExpanded: boolean;
}) {
    const isOutgoing = item.direction === 'outgoing';
    const visibleBody = useMemo(() => extractLatestVisibleBody(item), [item]);
    const sourceText = visibleBody || item.body || '';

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
        if (!isExpanded || autoTranslateStartedRef.current) return;
        autoTranslateStartedRef.current = true;
        translate();
    }, [isExpanded, translate]);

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
                        <span className="thread-preview-text">{getSnippet(visibleBody || item.body || '')}</span>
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
            {isExpanded && (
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
                        {(visibleBody || item.body || '暂无内容')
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

export default function ThreadHistory({ emailId }: ThreadHistoryProps) {
    const [items, setItems] = useState<Email[]>([]);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [expandedId, setExpandedId] = useState<number | null>(emailId);
    const [summaries, setSummaries] = useState<Record<number, SummaryState>>({});
    const [threadSummary, setThreadSummary] = useState<ThreadSummaryState>({
        data: null,
        loading: false,
        error: null,
    });

    useEffect(() => {
        let cancelled = false;

        const loadThread = async () => {
            try {
                setLoading(true);
                setError(null);
                const data = await api.getEmailThread(emailId);
                if (cancelled) return;
                setItems(data.results || []);
                setExpandedId(emailId);
            } catch (err) {
                if (cancelled) return;
                setError(err instanceof Error ? err.message : '会话加载失败');
            } finally {
                if (!cancelled) setLoading(false);
            }
        };

        loadThread();
        return () => { cancelled = true; };
    }, [emailId]);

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

        let cancelled = false;

        const fetchSummary = async () => {
            try {
                const result = await api.getThreadSummary(emailId);
                if (cancelled) return;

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
                if (cancelled) return;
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

        fetchSummary();
        return () => { cancelled = true; };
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

    if (error || items.length <= 1) return null;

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
                            key={item.id}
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
