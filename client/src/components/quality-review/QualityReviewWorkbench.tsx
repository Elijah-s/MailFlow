import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw, SlidersHorizontal, Users } from 'lucide-react';
import { api, type QualityReviewCase, type QualityReviewCaseDetail, type QualityReviewHandlerGroup, type QualityReviewResult, type QualityReviewScope, type QualityReviewStatus } from '../../api/client';
import DateRangePicker from '../DateRangePicker';
import ReviewReadingPanel from './ReviewReadingPanel';
import ReviewTaskIndex from './ReviewTaskIndex';
import { QualityReviewDropdown } from './QualityReviewShared';
import type { DropdownOption, QualityReviewReferenceData } from './qualityReviewTypes';
import { getQualityReviewTargetLabel } from './qualityReviewUtils';

const PAGE_SIZE = 20;

export default function QualityReviewWorkbench({
    accountId,
    reference,
    onMessage,
    onError,
    refreshSignal,
    overview,
    currentUserId,
    readOnly = false,
}: {
    accountId: number;
    reference: QualityReviewReferenceData;
    onMessage: (message: string) => void;
    onError: (message: string | null) => void;
    refreshSignal: number;
    overview?: import('../../api/client').QualityReviewOverviewResponse | null;
    currentUserId?: number | null;
    readOnly?: boolean;
}) {
    const [cases, setCases] = useState<QualityReviewCase[]>([]);
    const [total, setTotal] = useState(0);
    const [page, setPage] = useState(1);
    const [loading, setLoading] = useState(false);
    const [scope, setScope] = useState<QualityReviewScope>('mine_active');
    const [source, setSource] = useState('');
    const [category, setCategory] = useState('');
    const [handlerGroup, setHandlerGroup] = useState<QualityReviewHandlerGroup>('all');
    const [result, setResult] = useState<QualityReviewResult | ''>('');
    const [from, setFrom] = useState('');
    const [to, setTo] = useState('');
    const [advancedOpen, setAdvancedOpen] = useState(false);
    const [claimLimit, setClaimLimit] = useState(10);
    const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
    const [detail, setDetail] = useState<QualityReviewCaseDetail | null>(null);
    const [detailLoading, setDetailLoading] = useState(false);
    const [reviewStatus, setReviewStatus] = useState<QualityReviewStatus>('reviewing');
    const [reviewResult, setReviewResult] = useState<QualityReviewResult | ''>('');
    const [reviewNotes, setReviewNotes] = useState('');
    const [actionLoading, setActionLoading] = useState(false);
    const detailRequestRef = useRef(0);
    const locallyHiddenCaseIdsRef = useRef(new Set<number>());

    const scopeOptions: DropdownOption[] = [
        { value: 'mine_active', label: '我的待办' },
        { value: 'mine_all', label: '我的全部' },
        { value: 'unassigned', label: '待接单' },
        { value: 'active', label: '全部待处理' },
        { value: 'all', label: '全部记录' },
    ];
    const primaryScopeOptions = scopeOptions.filter(item => ['mine_active', 'unassigned', 'active'].includes(item.value));
    const sourceOptions: DropdownOption[] = [
        { value: 'external_email_check', label: '争议命中' },
        { value: 'manual_batch', label: '手工入队' },
        { value: 'random_sample', label: '随机抽样' },
        { value: 'category_filter', label: '问题类型' },
    ];
    const categoryOptions: DropdownOption[] = [
        ...reference.categories.map(item => ({ value: item.name, label: item.displayName || item.name, color: item.color || '#808080' })),
    ];
    const handlerGroupOptions: DropdownOption[] = [
        { value: 'agent', label: '客服组', icon: <Users size={14} /> },
        { value: 'support', label: '支持组', icon: <Users size={14} /> },
        { value: 'all', label: '全部人员', icon: <Users size={14} /> },
    ];
    const resultOptions: DropdownOption[] = [
        { value: 'passed', label: '通过' },
        { value: 'failed', label: '不通过' },
    ];
    const currentScopeLabel = scopeOptions.find(item => item.value === scope)?.label || '我的待办';
    const advancedFilterCount = [
        source,
        category,
        handlerGroup !== 'all' ? handlerGroup : '',
        result,
        ['mine_all', 'all'].includes(scope) ? scope : '',
    ].filter(Boolean).length;

    const resetAdvancedFilters = () => {
        setSource('');
        setCategory('');
        setHandlerGroup('all');
        setResult('');
        if (['mine_all', 'all'].includes(scope)) setScope('mine_active');
    };

    const loadCases = useCallback(async (nextPage: number) => {
        setLoading(true);
        onError(null);
        try {
            const response = await api.getQualityReviewCases({
                accountId,
                scope,
                source: source || undefined,
                category: category || undefined,
                handlerGroup,
                result: result || undefined,
                from: from || undefined,
                to: to || undefined,
                page: nextPage,
                limit: PAGE_SIZE,
            });
            const visibleCases = response.cases.filter(item => !locallyHiddenCaseIdsRef.current.has(item.id));
            setCases(visibleCases);
            setTotal(Math.max(0, response.count - (response.cases.length - visibleCases.length)));
            setPage(response.page);
            setSelectedIds(current => new Set([...current].filter(id => visibleCases.some(item => item.id === id))));
        } catch (err) {
            onError(err instanceof Error ? err.message : '加载质检任务失败');
        } finally {
            setLoading(false);
        }
    }, [accountId, category, from, handlerGroup, onError, result, scope, source, to]);

    useEffect(() => {
        setPage(1);
        setDetail(null);
        void loadCases(1);
    }, [loadCases, refreshSignal]);

    const loadDetail = async (item: QualityReviewCase) => {
        const requestId = detailRequestRef.current + 1;
        detailRequestRef.current = requestId;
        setDetailLoading(true);
        onError(null);
        try {
            const response = await api.getQualityReviewCase(item.id, accountId);
            if (requestId !== detailRequestRef.current) return;
            setDetail(response);
            setReviewStatus(response.case.status === 'completed' ? 'completed' : 'reviewing');
            setReviewResult(response.case.reviewResult || '');
            setReviewNotes(response.case.reviewNotes || '');
        } catch (err) {
            if (requestId !== detailRequestRef.current) return;
            onError(err instanceof Error ? err.message : '加载质检详情失败');
        } finally {
            if (requestId === detailRequestRef.current) setDetailLoading(false);
        }
    };

    const claimCase = async (item: QualityReviewCase) => {
        if (readOnly) return;
        if (item.assignedReviewer) return;
        setActionLoading(true);
        onError(null);
        try {
            const updated = await api.claimQualityReviewCase(item.id, { accountId });
            if (detail?.case.id === item.id) {
                setDetail(updated);
                setReviewStatus(updated.case.status === 'completed' ? 'completed' : 'reviewing');
                setReviewResult(updated.case.reviewResult || '');
                setReviewNotes(updated.case.reviewNotes || '');
            }
            onMessage(`已接单${getQualityReviewTargetLabel(item)}`);
            await loadCases(page);
        } catch (err) {
            onError(err instanceof Error ? err.message : '质检接单失败');
        } finally {
            setActionLoading(false);
        }
    };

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
        setActionLoading(true);
        onError(null);
        try {
            const response = await api.claimNextQualityReviewCases({
                accountId,
                limit: claimLimit,
                filters: {
                    source: source || undefined,
                    category: category || undefined,
                    handlerGroup,
                    result: result || undefined,
                    from: from || undefined,
                    to: to || undefined,
                },
            });
            onMessage(`领取完成：接单 ${response.claimedCount} 条`);
            await loadCases(1);
        } catch (err) {
            onError(err instanceof Error ? err.message : '领取任务失败');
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
            if (detail?.case.id === item.id) setDetail(null);
            onMessage(`已将${targetLabel} 移出待质检队列`);
            await loadCases(page);
        } catch (err) {
            onError(err instanceof Error ? err.message : '移出待质检队列失败');
        } finally {
            setActionLoading(false);
        }
    };

    const saveReview = async () => {
        if (readOnly) {
            onError('当前账号仅开放质检查看权限，不能保存质检结果。');
            return;
        }
        if (!detail) return;
        if (detail.case.assignedReviewer?.id && Number(detail.case.assignedReviewer.id) !== Number(currentUserId)) {
            onError(`该任务已由 ${detail.case.assignedReviewer.displayName || detail.case.assignedReviewer.username} 接单，当前账号只能查看，不能保存。`);
            return;
        }
        if (reviewResult === 'failed' && !reviewNotes.trim()) {
            onError('不通过必须填写质检备注。');
            return;
        }
        if (reviewStatus === 'completed' && !reviewResult) {
            onError('已完成必须选择通过或不通过。');
            return;
        }
        setActionLoading(true);
        onError(null);
        try {
            const updated = await api.updateQualityReviewCase(detail.case.id, {
                accountId,
                status: reviewStatus,
                reviewResult: reviewResult || null,
                reviewNotes,
            });
            setDetail(updated);
            setReviewStatus(updated.case.status === 'completed' ? 'completed' : 'reviewing');
            setReviewResult(updated.case.reviewResult || '');
            setReviewNotes(updated.case.reviewNotes || '');
            onMessage('质检结果已保存');
            await loadCases(page);
        } catch (err) {
            onError(err instanceof Error ? err.message : '保存质检结果失败');
        } finally {
            setActionLoading(false);
        }
    };

    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

    return (
        <div className="qr-workbench-layout">
            <aside className="qr-task-index">
                <div className="qr-panel-title">
                    <div className="qr-panel-heading">
                        <h3>{currentScopeLabel}</h3>
                    </div>
                    <div className="qr-panel-tools">
                        <span className="qr-panel-count">{total} 条</span>
                        <DateRangePicker
                            startDate={from}
                            endDate={to}
                            onChange={(start, end) => {
                                setFrom(start);
                                setTo(end);
                            }}
                            align="right"
                            variant="compact"
                        />
                        <button type="button" className="qr-button ghost" onClick={() => loadCases(page)} disabled={loading}>
                            <RefreshCw size={15} />刷新
                        </button>
                    </div>
                </div>

                <div className="qr-workbench-primary-controls">
                    <div className="qr-workbench-scope-tabs" aria-label="任务范围">
                        {primaryScopeOptions.map(item => (
                            <button
                                key={item.value}
                                type="button"
                                className={scope === item.value ? 'active' : ''}
                                onClick={() => setScope(item.value as QualityReviewScope)}
                            >
                                {item.label}
                            </button>
                        ))}
                    </div>
                    <button
                        type="button"
                        className={`qr-button ghost qr-filter-toggle ${advancedOpen ? 'active' : ''}`}
                        aria-expanded={advancedOpen}
                        onClick={() => setAdvancedOpen(open => !open)}
                    >
                        <SlidersHorizontal size={15} />
                        更多筛选{advancedFilterCount > 0 ? ` ${advancedFilterCount}` : ''}
                    </button>
                </div>

                {advancedOpen && (
                    <div className="qr-task-filters qr-advanced-filters">
                        <QualityReviewDropdown value={scope} options={scopeOptions} placeholder="任务范围" header="任务范围" onChange={value => setScope(value as QualityReviewScope)} />
                        <QualityReviewDropdown value={source} options={sourceOptions} placeholder="来源筛选" header="入队来源" onChange={setSource} onClear={() => setSource('')} clearLabel="清空来源筛选" />
                        <QualityReviewDropdown value={category} options={categoryOptions} placeholder={reference.categoriesLoading ? '加载问题类型...' : '问题类型筛选'} header="问题类型" disabled={reference.categoriesLoading || Boolean(reference.categoriesError)} onChange={setCategory} onClear={() => setCategory('')} clearLabel="清空问题类型筛选" />
                        <QualityReviewDropdown value={handlerGroup} options={handlerGroupOptions} placeholder="全部人员" header="被质检客服范围" onChange={value => setHandlerGroup(value as QualityReviewHandlerGroup)} />
                        <QualityReviewDropdown value={result} options={resultOptions} placeholder="结论筛选" header="质检结论" onChange={value => setResult(value as QualityReviewResult)} onClear={() => setResult('')} clearLabel="清空结论筛选" />
                        <button type="button" className="qr-button ghost qr-clear-filters" onClick={resetAdvancedFilters} disabled={advancedFilterCount === 0}>
                            清空筛选
                        </button>
                    </div>
                )}

                {scope === 'unassigned' && !readOnly && (
                    <div className="qr-claim-strip">
                        <button type="button" className="qr-button" onClick={bulkClaim} disabled={actionLoading || selectedIds.size === 0}>
                            批量接单 {selectedIds.size > 0 ? selectedIds.size : ''}
                        </button>
                        <input type="number" min={1} max={50} value={claimLimit} onChange={event => setClaimLimit(Number(event.target.value))} />
                        <button type="button" className="qr-button primary" onClick={claimNext} disabled={actionLoading}>
                            按筛选领取
                        </button>
                    </div>
                )}

                <ReviewTaskIndex
                    cases={cases}
                    loading={loading}
                    selectedCaseId={detail?.case.id}
                    selectedIds={selectedIds}
                    getCategoryLabel={reference.getCategoryLabel}
                    onSelect={loadDetail}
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
                    readOnly={readOnly}
                />

                <div className="qr-pagination">
                    <button className="qr-button page" disabled={page <= 1} onClick={() => loadCases(page - 1)}>上一页</button>
                    <span>{page} / {totalPages}</span>
                    <button className="qr-button page" disabled={page >= totalPages} onClick={() => loadCases(page + 1)}>下一页</button>
                </div>
            </aside>

            <ReviewReadingPanel
                detail={detail}
                loading={detailLoading}
                reviewStatus={reviewStatus}
                reviewResult={reviewResult}
                reviewNotes={reviewNotes}
                actionLoading={actionLoading}
                readOnlyReason={detail?.case.assignedReviewer?.id && Number(detail.case.assignedReviewer.id) !== Number(currentUserId)
                    ? `该任务已由 ${detail.case.assignedReviewer.displayName || detail.case.assignedReviewer.username} 接单，当前账号只能查看，不能保存。`
                    : readOnly ? '当前账号仅开放质检查看权限，不能保存质检结果。' : null}
                overview={overview}
                getCategoryLabel={reference.getCategoryLabel}
                onStatusChange={setReviewStatus}
                onResultChange={setReviewResult}
                onNotesChange={setReviewNotes}
                onSave={saveReview}
            />
        </div>
    );
}
