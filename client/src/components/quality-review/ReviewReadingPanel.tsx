import { useEffect, useState, type KeyboardEvent } from 'react';
import { ChevronDown, ExternalLink, Loader } from 'lucide-react';
import { api, type QualityReviewCaseDetail, type QualityReviewStatus, type QualityReviewResult, type ThreadSummaryResponse } from '../../api/client';
import {
    EMAIL_STATUS_LABELS,
    HANDLING_STATUS_LABELS,
} from './qualityReviewLabels';
import { DirectionBadge, EmptyState } from './QualityReviewShared';
import ReviewDecisionBar from './ReviewDecisionBar';
import ReviewReadableEmailPair from './ReviewReadableEmailPair';
import {
    formatDate,
    formatStatusLabel,
    getSenderLabel,
    getSnippet,
    isLongEmailBody,
    openEmailInNewTab,
} from './qualityReviewUtils';
import type { QualityReviewOverviewResponse } from '../../api/client';

function CompactMailMeta({ email }: { email?: QualityReviewCaseDetail['primaryEmail'] }) {
    if (!email) return null;
    return (
        <div className="qr-compact-mail-meta">
            <span>{email.fromName || email.from || '-'}</span>
            <span>→</span>
            <span>{email.to || '-'}</span>
            <span>{formatDate(email.receivedAt)}</span>
        </div>
    );
}

export default function ReviewReadingPanel({
    detail,
    loading,
    reviewStatus,
    reviewResult,
    reviewNotes,
    actionLoading,
    readOnlyReason,
    overview,
    getCategoryLabel,
    onStatusChange,
    onResultChange,
    onNotesChange,
    onSave,
}: {
    detail: QualityReviewCaseDetail | null;
    loading: boolean;
    reviewStatus: QualityReviewStatus;
    reviewResult: QualityReviewResult | '';
    reviewNotes: string;
    actionLoading: boolean;
    readOnlyReason?: string | null;
    overview?: QualityReviewOverviewResponse | null;
    getCategoryLabel: (value?: string | null) => string;
    onStatusChange: (value: QualityReviewStatus) => void;
    onResultChange: (value: QualityReviewResult | '') => void;
    onNotesChange: (value: string) => void;
    onSave: () => void;
}) {
    const primaryEmail = detail?.primaryEmail;
    const threadEmails = detail?.threadEmails || [];
    const directReplies = detail?.directReplies || [];
    const directReplyIds = new Set(directReplies.map(email => email.id));
    const shouldLoadThreadSummary = Boolean(primaryEmail?.id && threadEmails.length > 1);
    const [threadSummary, setThreadSummary] = useState<{
        data: ThreadSummaryResponse | null;
        error: string | null;
        emailId: number | null;
    }>({ data: null, error: null, emailId: null });
    const [expandedBodies, setExpandedBodies] = useState<{ primaryEmailId: number | null; ids: Set<number> }>({
        primaryEmailId: null,
        ids: new Set(),
    });

    useEffect(() => {
        if (!primaryEmail?.id || threadEmails.length <= 1) {
            return undefined;
        }

        let cancelled = false;
        api.getThreadSummary(primaryEmail.id)
            .then(data => {
                if (!cancelled) setThreadSummary({ data, error: null, emailId: primaryEmail.id });
            })
            .catch(err => {
                if (!cancelled) {
                    setThreadSummary({
                        data: null,
                        error: err instanceof Error ? err.message : '线程摘要加载失败',
                        emailId: primaryEmail.id,
                    });
                }
            });
        return () => {
            cancelled = true;
        };
    }, [primaryEmail?.id, threadEmails.length]);

    if (!detail && !loading) {
        return (
            <div className="qr-reading-panel empty">
                <div className="qr-workbench-empty">
                    <span className="qr-overline">我的工作台</span>
                    <h3>请选择一封质检任务</h3>
                    <p>右侧会显示线程摘要、客户来信、对应客服回复和质检判定区。</p>
                    <div className="qr-empty-overview">
                        <span><strong>{overview?.mineActive ?? '-'}</strong>我的待办</span>
                        <span><strong>{overview?.unassigned ?? '-'}</strong>未接单</span>
                        <span><strong>{overview?.mineCompletedToday ?? '-'}</strong>今日完成</span>
                    </div>
                </div>
            </div>
        );
    }

    if (!detail || loading) {
        return <div className="qr-reading-panel"><EmptyState><Loader size={16} />详情加载中...</EmptyState></div>;
    }

    const currentThreadSummary = primaryEmail?.id && threadSummary.data?.emailId === primaryEmail.id ? threadSummary.data : null;
    const currentThreadSummaryError = primaryEmail?.id && threadSummary.emailId === primaryEmail.id ? threadSummary.error : null;
    const threadSummaryLoading = shouldLoadThreadSummary && threadSummary.emailId !== primaryEmail?.id;
    const canOpenPrimaryEmail = Boolean(primaryEmail?.id);
    const openPrimaryEmailTitle = primaryEmail?.id
        ? '在新标签页打开原邮件'
        : '当前邮件缺少邮件 ID，无法打开';
    const metaChips = [
        ['处理', formatStatusLabel(primaryEmail?.handlingStatus, HANDLING_STATUS_LABELS, '未知处理状态')],
        ['邮件状态', formatStatusLabel(primaryEmail?.status, EMAIL_STATUS_LABELS, '未知邮件状态')],
        ['质检状态', detail.case.status === 'completed' ? '已完成' : detail.case.status === 'reviewing' ? '质检中' : detail.case.status === 'ignored' ? '已移出' : '待质检'],
        ['质检人', detail.case.assignedReviewer?.displayName || '未接单'],
        ['类型', getCategoryLabel(detail.case.category || primaryEmail?.category)],
        ['客服', detail.case.reviewedHandler?.displayName || primaryEmail?.ticket?.assignee?.displayName || primaryEmail?.assignee?.displayName || '-'],
    ] as const;
    const isBodyCollapsed = (email?: QualityReviewCaseDetail['primaryEmail']) => {
        if (!email || !isLongEmailBody(email)) return false;
        if (expandedBodies.primaryEmailId !== (primaryEmail?.id ?? null)) return true;
        return !expandedBodies.ids.has(email.id);
    };
    const toggleBody = (email?: QualityReviewCaseDetail['primaryEmail']) => {
        if (!email || !isLongEmailBody(email)) return;
        setExpandedBodies(current => {
            const currentPrimaryId = primaryEmail?.id ?? null;
            const next = current.primaryEmailId === currentPrimaryId ? new Set(current.ids) : new Set<number>();
            if (next.has(email.id)) next.delete(email.id);
            else next.add(email.id);
            return { primaryEmailId: currentPrimaryId, ids: next };
        });
    };
    const toggleBodyFromKey = (event: KeyboardEvent<HTMLElement>, email?: QualityReviewCaseDetail['primaryEmail']) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        toggleBody(email);
    };
    const getCollapsibleHeadProps = (email: QualityReviewCaseDetail['primaryEmail'] | undefined, className: string) => {
        if (!email || !isLongEmailBody(email)) return { className };
        return {
            className: `${className} collapsible`,
            role: 'button',
            tabIndex: 0,
            onClick: () => toggleBody(email),
            onKeyDown: (event: KeyboardEvent<HTMLElement>) => toggleBodyFromKey(event, email),
        };
    };
    const renderBodyToggle = (email?: QualityReviewCaseDetail['primaryEmail']) => {
        if (!email || !isLongEmailBody(email)) return null;
        const collapsed = isBodyCollapsed(email);
        return (
            <button type="button" className="qr-collapse-toggle" onClick={(event) => {
                event.stopPropagation();
                toggleBody(email);
            }}>
                <ChevronDown size={13} className={collapsed ? '' : 'expanded'} />
                {collapsed ? '展开全文' : '收起内容'}
            </button>
        );
    };

    return (
        <section className="qr-reading-panel" aria-label="质检详情">
            <header className="qr-reading-header">
                <div className="qr-reading-title">
                    <span className="qr-overline">质检详情</span>
                    <h3>{primaryEmail?.subject || `质检任务 #${detail.case.id}`}</h3>
                    <p>{getSenderLabel(primaryEmail)} · {formatDate(primaryEmail?.receivedAt)}</p>
                </div>
                <div className="qr-reading-tools">
                    <div className="qr-detail-chips">
                        {metaChips.map(([label, value]) => (
                            <span key={label}><strong>{label}</strong>{value}</span>
                        ))}
                    </div>
                    {primaryEmail && (
                        <button
                            type="button"
                            className="qr-open-email compact"
                            onClick={() => openEmailInNewTab(primaryEmail)}
                            disabled={!canOpenPrimaryEmail}
                            title={openPrimaryEmailTitle}
                        >
                            <ExternalLink size={13} /> 打开原邮件
                        </button>
                    )}
                </div>
            </header>

            <div className="qr-reading-scroll">
                <section className="qr-reading-section thread-summary">
                    <div className="qr-section-head">
                        <h4>线程摘要</h4>
                        <span className="qr-count-pill">{threadEmails.length} 封</span>
                    </div>
                    {threadSummaryLoading && <div className="qr-thread-summary-box muted"><Loader size={13} /> 正在加载线程摘要...</div>}
                    {shouldLoadThreadSummary && currentThreadSummaryError && <div className="qr-thread-summary-box error">{currentThreadSummaryError}</div>}
                    {currentThreadSummary ? (
                        <div className="qr-thread-summary-box">
                            <p>{currentThreadSummary.overviewZh}</p>
                            <div className="qr-thread-summary-grid">
                                <div>
                                    <span>关键事实</span>
                                    {currentThreadSummary.keyFacts.length > 0
                                        ? <ul>{currentThreadSummary.keyFacts.map((item, index) => <li key={index}>{item}</li>)}</ul>
                                        : <p className="qr-summary-empty">暂无关键事实</p>}
                                </div>
                                <div>
                                    <span>处理进展</span>
                                    {currentThreadSummary.previousActions.length > 0
                                        ? <ul>{currentThreadSummary.previousActions.map((item, index) => <li key={`done-${index}`}>{item}</li>)}</ul>
                                        : <p className="qr-summary-empty">暂无处理进展</p>}
                                    {currentThreadSummary.pendingItems.length > 0 && (
                                        <>
                                            <em>待跟进</em>
                                            <ul>{currentThreadSummary.pendingItems.map((item, index) => <li key={`pending-${index}`}>{item}</li>)}</ul>
                                        </>
                                    )}
                                </div>
                            </div>
                        </div>
                    ) : !threadSummaryLoading && <p className="qr-body-empty">当前线程暂无线程摘要。</p>}
                </section>

                <section className="qr-reading-section">
                    <div {...getCollapsibleHeadProps(primaryEmail, 'qr-section-head compact')}>
                        <div className="qr-section-title-inline">
                            <h4>客户来信内容</h4>
                            {renderBodyToggle(primaryEmail)}
                        </div>
                        <div className="qr-section-actions">
                            <CompactMailMeta email={primaryEmail} />
                            <DirectionBadge direction={primaryEmail?.direction || 'incoming'} />
                        </div>
                    </div>
                    <ReviewReadableEmailPair email={primaryEmail} collapsed={isBodyCollapsed(primaryEmail)} />
                </section>

                <section className="qr-reading-section">
                    <div className="qr-section-head">
                        <div className="qr-section-title-inline">
                            <h4>对应客服回复</h4>
                            {directReplies.length === 1 && renderBodyToggle(directReplies[0])}
                        </div>
                        <div className="qr-section-actions">
                            {directReplies.length === 1 && <CompactMailMeta email={directReplies[0]} />}
                            <span className="qr-count-pill">{directReplies.length} 封</span>
                        </div>
                    </div>
                    {directReplies.length === 0 && (
                        <p className="qr-body-empty">未找到与该抽检邮件直接关联的客服回复。历史已发邮件仍可在完整线程中查看，但不会作为本次质检回复。</p>
                    )}
                    {directReplies.map((reply, index) => (
                        <article key={reply.id} className="qr-reply-card">
                            {directReplies.length > 1 && (
                                <div {...getCollapsibleHeadProps(reply, 'qr-reply-card-head')}>
                                    <div className="qr-section-title-inline">
                                        <strong>回复 {index + 1}</strong>
                                        {renderBodyToggle(reply)}
                                    </div>
                                    <div className="qr-section-actions">
                                        <CompactMailMeta email={reply} />
                                    </div>
                                </div>
                            )}
                            <ReviewReadableEmailPair email={reply} collapsed={isBodyCollapsed(reply)} />
                        </article>
                    ))}
                </section>

                <section className="qr-reading-section thread-context">
                    <div className="qr-section-head">
                        <h4>完整线程上下文</h4>
                        <span className="qr-count-pill">{threadEmails.length} 封</span>
                    </div>
                    <div className="qr-thread-list">
                        {threadEmails.map(email => {
                            const isPrimary = email.id === primaryEmail?.id;
                            const isDirectReply = directReplyIds.has(email.id);
                            const summary = currentThreadSummary?.emailSummaries[email.id];
                            return (
                                <div key={email.id} className={`qr-thread-item ${isPrimary ? 'primary' : ''} ${isDirectReply ? 'direct' : ''}`}>
                                    <div className="qr-thread-head">
                                        <DirectionBadge direction={email.direction} />
                                        <strong>{email.subject || `邮件 #${email.id}`}</strong>
                                        <span>{formatDate(email.receivedAt)}</span>
                                    </div>
                                    <div className="qr-thread-snippet">{getSnippet(email)}</div>
                                    {summary && <div className="qr-thread-email-summary"><span>摘要</span>{summary}</div>}
                                    {(isPrimary || isDirectReply) && (
                                        <div className="qr-thread-tags">
                                            {isPrimary && <span>本次抽检</span>}
                                            {isDirectReply && <span>对应回复</span>}
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                </section>
            </div>

            <ReviewDecisionBar
                reviewStatus={reviewStatus}
                reviewResult={reviewResult}
                reviewNotes={reviewNotes}
                actionLoading={actionLoading}
                readOnlyReason={readOnlyReason}
                onStatusChange={onStatusChange}
                onResultChange={onResultChange}
                onNotesChange={onNotesChange}
                onSave={onSave}
            />
        </section>
    );
}
