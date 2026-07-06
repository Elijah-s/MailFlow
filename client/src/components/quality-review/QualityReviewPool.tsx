import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw, Users } from 'lucide-react';
import { api, type QualityReviewCase, type QualityReviewHandlerGroup, type QualityReviewStatus } from '../../api/client';
import ReviewTaskIndex from './ReviewTaskIndex';
import QualityReviewIntake from './QualityReviewIntake';
import { QualityReviewDropdown } from './QualityReviewShared';
import type { DropdownOption, QualityReviewReferenceData, ReviewerFilter } from './qualityReviewTypes';
import { getQualityReviewTargetLabel } from './qualityReviewUtils';

const PAGE_SIZE = 30;

function getAssignedReviewerFilter(value: ReviewerFilter): number | 'unassigned' | undefined {
    if (!value) return undefined;
    if (value === 'unassigned') return 'unassigned';
    return Number(value);
}

export default function QualityReviewPool({
    accountId,
    reference,
    onMessage,
    onError,
    refreshSignal,
    readOnly = false,
}: {
    accountId: number;
    reference: QualityReviewReferenceData;
    onMessage: (message: string) => void;
    onError: (message: string | null) => void;
    refreshSignal: number;
    readOnly?: boolean;
}) {
    const [cases, setCases] = useState<QualityReviewCase[]>([]);
    const [total, setTotal] = useState(0);
    const [page, setPage] = useState(1);
    const [loading, setLoading] = useState(false);
    const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
    const [status, setStatus] = useState<QualityReviewStatus | ''>('');
    const [reviewerFilter, setReviewerFilter] = useState<ReviewerFilter>('');
    const [handlerGroup, setHandlerGroup] = useState<QualityReviewHandlerGroup>('agent');
    const [claimLimit, setClaimLimit] = useState(10);
    const [actionLoading, setActionLoading] = useState(false);
    const locallyHiddenCaseIdsRef = useRef(new Set<number>());

    const statusOptions: DropdownOption[] = [
        { value: 'pending', label: '待质检' },
        { value: 'reviewing', label: '质检中' },
        { value: 'completed', label: '已完成' },
        { value: 'ignored', label: '已移出' },
    ];
    const reviewerOptions: DropdownOption[] = [
        { value: 'unassigned', label: '未接单' },
        ...reference.reviewers.map(item => ({ value: String(item.id), label: item.displayName || item.username })),
    ];
    const handlerGroupOptions: DropdownOption[] = [
        { value: 'agent', label: '客服组', icon: <Users size={14} /> },
        { value: 'support', label: '支持组', icon: <Users size={14} /> },
        { value: 'all', label: '全部人员', icon: <Users size={14} /> },
    ];

    const loadCases = useCallback(async (nextPage: number) => {
        setLoading(true);
        onError(null);
        try {
            const response = await api.getQualityReviewCases({
                accountId,
                scope: status || reviewerFilter ? undefined : 'active',
                status: status || undefined,
                assignedReviewerId: getAssignedReviewerFilter(reviewerFilter),
                handlerGroup,
                page: nextPage,
                limit: PAGE_SIZE,
            });
            const shouldShowHidden = status === 'ignored';
            const visibleCases = shouldShowHidden ? response.cases : response.cases.filter(item => !locallyHiddenCaseIdsRef.current.has(item.id));
            setCases(visibleCases);
            setTotal(Math.max(0, response.count - (response.cases.length - visibleCases.length)));
            setPage(response.page);
            setSelectedIds(current => new Set([...current].filter(id => visibleCases.some(item => item.id === id))));
        } catch (err) {
            onError(err instanceof Error ? err.message : '加载质检池失败');
        } finally {
            setLoading(false);
        }
    }, [accountId, handlerGroup, onError, reviewerFilter, status]);

    useEffect(() => {
        void loadCases(1);
    }, [loadCases, refreshSignal]);

    const bulkClaim = async () => {
        if (readOnly) return;
        if (selectedIds.size === 0) return;
        setActionLoading(true);
        onError(null);
        try {
            const response = await api.bulkClaimQualityReviewCases({ accountId, caseIds: [...selectedIds] });
            onMessage(`批量接单完成：接单 ${response.claimedCount}，跳过已接单 ${response.skippedAlreadyClaimed}`);
            setSelectedIds(new Set());
            await loadCases(page);
        } catch (err) {
            onError(err instanceof Error ? err.message : '批量接单失败');
        } finally {
            setActionLoading(false);
        }
    };

    const claimNext = async () => {
        if (readOnly) return;
        if (status || reviewerFilter) {
            onError('按筛选领取只支持来源、问题类型、分组、日期、结果等安全筛选；状态和质检员筛选请先清空。');
            return;
        }
        setActionLoading(true);
        onError(null);
        try {
            const response = await api.claimNextQualityReviewCases({
                accountId,
                limit: claimLimit,
                filters: { handlerGroup },
            });
            onMessage(`领取完成：接单 ${response.claimedCount} 条`);
            await loadCases(1);
        } catch (err) {
            onError(err instanceof Error ? err.message : '领取任务失败');
        } finally {
            setActionLoading(false);
        }
    };

    const claimCase = async (item: QualityReviewCase) => {
        if (readOnly) return;
        if (item.assignedReviewer) return;
        setActionLoading(true);
        onError(null);
        try {
            await api.claimQualityReviewCase(item.id, { accountId });
            onMessage(`已接单${getQualityReviewTargetLabel(item)}`);
            await loadCases(page);
        } catch (err) {
            onError(err instanceof Error ? err.message : '质检接单失败');
        } finally {
            setActionLoading(false);
        }
    };

    const removeCase = async (item: QualityReviewCase) => {
        if (readOnly) return;
        const targetLabel = getQualityReviewTargetLabel(item);
        const confirmed = window.confirm(`确认将${targetLabel} 移出待质检队列？原邮件不会被删除。`);
        if (!confirmed) return;
        setActionLoading(true);
        onError(null);
        try {
            await api.updateQualityReviewCase(item.id, { accountId, status: 'ignored' });
            locallyHiddenCaseIdsRef.current.add(item.id);
            setCases(current => current.filter(row => row.id !== item.id));
            setSelectedIds(current => {
                if (!current.has(item.id)) return current;
                const next = new Set(current);
                next.delete(item.id);
                return next;
            });
            setTotal(current => Math.max(0, current - 1));
            onMessage(`已将${targetLabel} 移出待质检队列`);
            await loadCases(page);
        } catch (err) {
            onError(err instanceof Error ? err.message : '移出待质检队列失败');
        } finally {
            setActionLoading(false);
        }
    };

    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const claimNextDisabledReason = status || reviewerFilter
        ? '按筛选领取只支持安全筛选；请先清空状态和质检员筛选。'
        : '';

    return (
        <section className="qr-section-page">
            <div className="qr-pool-control-panel">
                {!readOnly && (
                    <QualityReviewIntake
                        accountId={accountId}
                        reference={reference}
                        onMessage={onMessage}
                        onError={onError}
                        onQueueChanged={() => {
                            void loadCases(1);
                        }}
                    />
                )}
                <div className="qr-pool-toolbar">
                    <div className="qr-toolbar-group">
                        <QualityReviewDropdown value={status} options={statusOptions} placeholder="状态筛选" header="状态" onChange={value => setStatus(value as QualityReviewStatus)} onClear={() => setStatus('')} clearLabel="清空状态筛选" />
                        <QualityReviewDropdown value={reviewerFilter} options={reviewerOptions} placeholder="质检员筛选" header="质检员" onChange={value => setReviewerFilter(value as ReviewerFilter)} onClear={() => setReviewerFilter('')} clearLabel="清空质检员筛选" />
                        <QualityReviewDropdown value={handlerGroup} options={handlerGroupOptions} placeholder="客服组" header="被质检客服范围" onChange={value => setHandlerGroup(value as QualityReviewHandlerGroup)} />
                        <button type="button" className="qr-button ghost" onClick={() => loadCases(page)} disabled={loading}>
                            <RefreshCw size={15} />刷新
                        </button>
                    </div>
                    <div className="qr-pool-metrics">
                        <span><strong>{total}</strong>当前列表</span>
                        <span><strong>{selectedIds.size}</strong>已勾选</span>
                    </div>
                </div>
                {!readOnly && (
                    <div className="qr-claim-strip pool">
                        <button type="button" className="qr-button" onClick={bulkClaim} disabled={actionLoading || selectedIds.size === 0}>
                            批量接单 {selectedIds.size > 0 ? selectedIds.size : ''}
                        </button>
                        <input type="number" min={1} max={50} value={claimLimit} aria-label="按筛选领取数量" onChange={event => setClaimLimit(Number(event.target.value))} />
                        <button type="button" className="qr-button primary" onClick={claimNext} disabled={actionLoading || Boolean(claimNextDisabledReason)} title={claimNextDisabledReason || `按当前安全筛选领取 ${claimLimit} 条`}>
                            按筛选领取
                        </button>
                        {claimNextDisabledReason && <span className="qr-claim-disabled-note">{claimNextDisabledReason}</span>}
                    </div>
                )}
            </div>
            <ReviewTaskIndex
                cases={cases}
                loading={loading}
                selectedCaseId={null}
                selectedIds={selectedIds}
                getCategoryLabel={reference.getCategoryLabel}
                onSelect={() => undefined}
                onToggleSelected={(caseId, checked) => {
                    setSelectedIds(current => {
                        const next = new Set(current);
                        if (checked) next.add(caseId);
                        else next.delete(caseId);
                        return next;
                    });
                }}
                onClaim={claimCase}
                onRemove={removeCase}
                variant="table"
                readOnly={readOnly}
            />
            <div className="qr-pagination">
                <button className="qr-button page" disabled={page <= 1} onClick={() => loadCases(page - 1)}>上一页</button>
                <span>{page} / {totalPages}</span>
                <button className="qr-button page" disabled={page >= totalPages} onClick={() => loadCases(page + 1)}>下一页</button>
            </div>
        </section>
    );
}
