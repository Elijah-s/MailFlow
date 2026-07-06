import { CheckSquare, Loader, Trash2 } from 'lucide-react';
import type { QualityReviewCase } from '../../api/client';
import { CaseStatusBadge, ResultBadge, SourceBadge } from './QualityReviewShared';
import { formatDate, getQualityReviewTargetAriaLabel, getQualityReviewTargetLabel } from './qualityReviewUtils';

export default function ReviewTaskIndex({
    cases,
    loading,
    selectedCaseId,
    selectedIds,
    getCategoryLabel,
    onSelect,
    onToggleSelected,
    onClaim,
    onRemove,
    variant = 'list',
    readOnly = false,
}: {
    cases: QualityReviewCase[];
    loading: boolean;
    selectedCaseId?: number | null;
    selectedIds: Set<number>;
    getCategoryLabel: (value?: string | null) => string;
    onSelect: (item: QualityReviewCase) => void;
    onToggleSelected: (caseId: number, checked: boolean) => void;
    onClaim: (item: QualityReviewCase) => void;
    onRemove: (item: QualityReviewCase) => void;
    variant?: 'list' | 'table';
    readOnly?: boolean;
}) {
    if (loading) {
        return <div className="qr-task-empty"><Loader size={16} />任务加载中...</div>;
    }
    if (cases.length === 0) {
        return <div className="qr-task-empty">当前筛选下暂无质检任务。</div>;
    }

    const renderActions = (item: QualityReviewCase) => {
        const targetAriaLabel = getQualityReviewTargetAriaLabel(item);
        if (readOnly) return null;
        return (
            <div className="qr-task-actions" onClick={event => event.stopPropagation()}>
                {!item.assignedReviewer && ['pending', 'reviewing'].includes(item.status) && (
                    <button type="button" className="qr-row-action" onClick={() => onClaim(item)} aria-label={`接单质检 ${targetAriaLabel}`}>
                        <CheckSquare size={13} />接单
                    </button>
                )}
                <button
                    type="button"
                    className="qr-row-action danger"
                    disabled={item.status === 'ignored'}
                    onClick={() => onRemove(item)}
                    aria-label={`移出待质检队列 ${targetAriaLabel}`}
                >
                    <Trash2 size={13} />移除
                </button>
            </div>
        );
    };

    return (
        <div className={`qr-task-list ${variant === 'table' ? 'table' : ''} ${readOnly ? 'read-only' : ''}`}>
            {variant === 'table' && (
                <div className="qr-task-table-head">
                    <span />
                    <span>工单 / 问题类型</span>
                    <span>来源</span>
                    <span>客服 / 质检</span>
                    <span>状态</span>
                    <span>判定</span>
                    {!readOnly && <span>操作</span>}
                    <span>更新时间</span>
                </div>
            )}
            {cases.map(item => (
                <article
                    key={item.id}
                    className={`qr-task-row ${selectedCaseId === item.id ? 'selected' : ''}`}
                    onClick={() => onSelect(item)}
                >
                    {readOnly ? (
                        <span className="qr-task-check" aria-hidden="true" />
                    ) : (
                        <label className="qr-task-check" onClick={event => event.stopPropagation()}>
                            <input
                                type="checkbox"
                                checked={selectedIds.has(item.id)}
                                onChange={event => onToggleSelected(item.id, event.target.checked)}
                                aria-label={`选择质检任务 ${item.id}`}
                            />
                            <span aria-hidden="true" />
                        </label>
                    )}
                    {variant === 'table' ? (
                        <>
                            <div className="qr-task-identity">
                                <strong>{getQualityReviewTargetLabel(item)}</strong>
                                <span>{getCategoryLabel(item.category)}</span>
                            </div>
                            <div className="qr-task-source">
                                <SourceBadge source={item.source} />
                            </div>
                            <div className="qr-task-people">
                                <span><em>客服</em>{item.reviewedHandler?.displayName || '-'}</span>
                                <span><em>质检</em>{item.assignedReviewer?.displayName || '未接单'}</span>
                            </div>
                            <div className="qr-task-status">
                                <CaseStatusBadge status={item.status} />
                            </div>
                            <div className="qr-task-result">
                                <ResultBadge result={item.reviewResult} />
                            </div>
                            {!readOnly && (
                                <div className="qr-task-action-cell">
                                    {renderActions(item)}
                                </div>
                            )}
                            <span className="qr-task-time">{formatDate(item.updatedAt)}</span>
                        </>
                    ) : (
                        <>
                            <div className="qr-task-main">
                                <div className="qr-task-title">
                                    <strong>{getQualityReviewTargetLabel(item)}</strong>
                                    <span>{getCategoryLabel(item.category)}</span>
                                </div>
                                <div className="qr-task-meta">
                                    <SourceBadge source={item.source} />
                                    <span>客服：{item.reviewedHandler?.displayName || '-'}</span>
                                    <span>质检：{item.assignedReviewer?.displayName || '未接单'}</span>
                                </div>
                            </div>
                            <div className="qr-task-side">
                                <div className="qr-task-decision-line">
                                    <CaseStatusBadge status={item.status} />
                                    <ResultBadge result={item.reviewResult} />
                                    {renderActions(item)}
                                </div>
                                <span className="qr-task-time">{formatDate(item.updatedAt)}</span>
                            </div>
                        </>
                    )}
                </article>
            ))}
        </div>
    );
}
