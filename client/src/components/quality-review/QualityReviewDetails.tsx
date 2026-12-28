import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, Users } from 'lucide-react';
import { api, type QualityReviewCase, type QualityReviewCaseDetail, type QualityReviewHandlerGroup, type QualityReviewResult, type QualityReviewSource } from '../../api/client';
import DateRangePicker from '../DateRangePicker';
import ReviewReadingPanel from './ReviewReadingPanel';
import ReviewTaskIndex from './ReviewTaskIndex';
import { QualityReviewDropdown } from './QualityReviewShared';
import type { DropdownOption, QualityReviewReferenceData, ReviewerFilter } from './qualityReviewTypes';
import { formatPercent } from './qualityReviewUtils';

const PAGE_SIZE = 20;

type ResultScope = '' | QualityReviewResult;

export default function QualityReviewDetails({
    accountId,
    reference,
    onError,
    refreshSignal,
}: {
    accountId: number;
    reference: QualityReviewReferenceData;
    onError: (message: string | null) => void;
    refreshSignal: number;
}) {
    const [cases, setCases] = useState<QualityReviewCase[]>([]);
    const [total, setTotal] = useState(0);
    const [page, setPage] = useState(1);
    const [loading, setLoading] = useState(false);
    const [detail, setDetail] = useState<QualityReviewCaseDetail | null>(null);
    const [detailLoading, setDetailLoading] = useState(false);
    const [summary, setSummary] = useState({ total: 0, passed: 0, failed: 0, failedRate: 0 });
    const [handlers, setHandlers] = useState<DropdownOption[]>([]);
    const [handlerGroup, setHandlerGroup] = useState<QualityReviewHandlerGroup>('agent');
    const [reviewedHandlerId, setReviewedHandlerId] = useState('');
    const [reviewerId, setReviewerId] = useState<ReviewerFilter>('');
    const [result, setResult] = useState<ResultScope>('failed');
    const [source, setSource] = useState<QualityReviewSource | ''>('');
    const [category, setCategory] = useState('');
    const [from, setFrom] = useState('');
    const [to, setTo] = useState('');

    const resultOptions: DropdownOption[] = [
        { value: '', label: '全部结果' },
        { value: 'passed', label: '通过' },
        { value: 'failed', label: '不通过' },
    ];
    const sourceOptions: DropdownOption[] = [
        { value: 'external_email_check', label: '争议命中' },
        { value: 'manual_batch', label: '手工入队' },
        { value: 'random_sample', label: '随机抽样' },
        { value: 'category_filter', label: '问题类型' },
    ];
    const handlerGroupOptions: DropdownOption[] = [
        { value: 'agent', label: '客服组', icon: <Users size={14} /> },
        { value: 'support', label: '支持组', icon: <Users size={14} /> },
        { value: 'all', label: '全部人员', icon: <Users size={14} /> },
    ];
    const categoryOptions: DropdownOption[] = [
        ...reference.categories.map(item => ({ value: item.name, label: item.displayName || item.name, color: item.color || '#808080' })),
    ];
    const reviewerOptions: DropdownOption[] = [
        ...reference.reviewers.map(item => ({ value: String(item.id), label: item.displayName || item.username })),
    ];

    const baseFilters = useCallback(() => ({
        accountId,
        status: 'completed' as const,
        handlerGroup,
        source: source || undefined,
        category: category || undefined,
        reviewedHandlerId: reviewedHandlerId ? Number(reviewedHandlerId) : undefined,
        assignedReviewerId: reviewerId ? Number(reviewerId) : undefined,
        result: result || undefined,
        from: from || undefined,
        to: to || undefined,
        dateField: 'reviewedAt' as const,
    }), [accountId, category, from, handlerGroup, result, reviewedHandlerId, reviewerId, source, to]);

    const loadHandlers = useCallback(async () => {
        try {
            const response = await api.getQualityReviewHandlers({
                ...baseFilters(),
                reviewedHandlerId: undefined,
            });
            setHandlers(response.handlers.map(item => ({
                value: String(item.id),
                label: `${item.displayName || item.username} · ${item.failedCount}/${item.reviewedCount}`,
            })));
        } catch (err) {
            onError(err instanceof Error ? err.message : '加载被质检客服失败');
        }
    }, [baseFilters, onError]);

    const loadSummary = useCallback(async () => {
        try {
            const response = await api.getQualityReviewCaseSummary(baseFilters());
            setSummary(response);
        } catch (err) {
            onError(err instanceof Error ? err.message : '加载质检明细汇总失败');
        }
    }, [baseFilters, onError]);

    const loadCases = useCallback(async (nextPage: number) => {
        setLoading(true);
        onError(null);
        try {
            const response = await api.getQualityReviewCases({
                ...baseFilters(),
                page: nextPage,
                limit: PAGE_SIZE,
            });
            setCases(response.cases);
            setTotal(response.count);
            setPage(response.page);
            setDetail(current => current && response.cases.some(item => item.id === current.case.id) ? current : null);
        } catch (err) {
            onError(err instanceof Error ? err.message : '加载质检明细失败');
        } finally {
            setLoading(false);
        }
    }, [baseFilters, onError]);

    useEffect(() => {
        void loadHandlers();
        void loadSummary();
        void loadCases(1);
    }, [loadHandlers, loadSummary, loadCases, refreshSignal]);

    const loadDetail = async (item: QualityReviewCase) => {
        setDetailLoading(true);
        onError(null);
        try {
            const response = await api.getQualityReviewCase(item.id, accountId);
            setDetail(response);
        } catch (err) {
            onError(err instanceof Error ? err.message : '加载质检详情失败');
        } finally {
            setDetailLoading(false);
        }
    };

    const clearFilters = () => {
        setReviewedHandlerId('');
        setReviewerId('');
        setResult('failed');
        setSource('');
        setCategory('');
        setFrom('');
        setTo('');
        setHandlerGroup('agent');
    };

    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

    return (
        <section className="qr-section-page qr-details-page">
            <div className="qr-detail-filters">
                <QualityReviewDropdown value={result} options={resultOptions} placeholder="不通过" header="质检结论" onChange={value => setResult(value as ResultScope)} />
                <QualityReviewDropdown value={handlerGroup} options={handlerGroupOptions} placeholder="客服组" header="被质检人员范围" onChange={value => {
                    setHandlerGroup(value as QualityReviewHandlerGroup);
                    setReviewedHandlerId('');
                }} />
                <QualityReviewDropdown value={reviewedHandlerId} options={handlers} placeholder="被质检客服" header="被质检客服" onChange={setReviewedHandlerId} onClear={() => setReviewedHandlerId('')} clearLabel="清空被质检客服筛选" />
                <QualityReviewDropdown value={reviewerId} options={reviewerOptions} placeholder="质检员筛选" header="质检员" onChange={value => setReviewerId(value as ReviewerFilter)} onClear={() => setReviewerId('')} clearLabel="清空质检员筛选" />
                <QualityReviewDropdown value={category} options={categoryOptions} placeholder={reference.categoriesLoading ? '加载问题类型...' : '问题类型'} header="问题类型" disabled={reference.categoriesLoading || Boolean(reference.categoriesError)} onChange={setCategory} onClear={() => setCategory('')} clearLabel="清空问题类型筛选" />
                <QualityReviewDropdown value={source} options={sourceOptions} placeholder="入队来源" header="入队来源" onChange={value => setSource(value as QualityReviewSource)} onClear={() => setSource('')} clearLabel="清空来源筛选" />
                <DateRangePicker startDate={from} endDate={to} onChange={(start, end) => {
                    setFrom(start);
                    setTo(end);
                }} align="left" variant="compact" />
                <button type="button" className="qr-button ghost" onClick={() => {
                    void loadHandlers();
                    void loadSummary();
                    void loadCases(page);
                }} disabled={loading}>
                    <RefreshCw size={15} />刷新
                </button>
                <button type="button" className="qr-button ghost" onClick={clearFilters}>重置</button>
            </div>

            <div className="qr-detail-summary">
                <span><strong>{summary.total}</strong>质检总数</span>
                <span><strong>{summary.passed}</strong>通过</span>
                <span><strong>{summary.failed}</strong>不通过</span>
                <span><strong>{formatPercent(summary.failedRate)}</strong>不通过率</span>
            </div>

            <div className="qr-detail-layout">
                <aside className="qr-detail-list">
                    <div className="qr-panel-title compact">
                        <div className="qr-panel-heading">
                            <h3>{result === 'failed' ? '不通过明细' : result === 'passed' ? '通过明细' : '全部质检结果'}</h3>
                        </div>
                        <span className="qr-panel-count">{total} 条</span>
                    </div>
                    <ReviewTaskIndex
                        cases={cases}
                        loading={loading}
                        selectedCaseId={detail?.case.id}
                        selectedIds={new Set()}
                        getCategoryLabel={reference.getCategoryLabel}
                        onSelect={loadDetail}
                        onToggleSelected={() => undefined}
                        onClaim={() => undefined}
                        onRemove={() => undefined}
                        readOnly
                    />
                    <div className="qr-pagination">
                        <button className="qr-button page" disabled={page <= 1} onClick={() => loadCases(page - 1)}>上一页</button>
                        <span>{page} / {totalPages}</span>
                        <button className="qr-button page" disabled={page >= totalPages} onClick={() => loadCases(page + 1)}>下一页</button>
                    </div>
                </aside>

                <div className="qr-detail-reading">
                    {!detail && !detailLoading ? (
                        <div className="qr-reading-panel empty">
                            <div className="qr-workbench-empty">
                                <span className="qr-overline">质检明细</span>
                                <h3>请选择一条质检结果</h3>
                                <p>右侧会展示客户来信、对应客服回复、线程摘要和已保存的质检备注。</p>
                                <div className="qr-empty-overview">
                                    <span><strong>{summary.failed}</strong>不通过</span>
                                    <span><strong>{summary.passed}</strong>通过</span>
                                    <span><strong>{formatPercent(summary.failedRate)}</strong>不通过率</span>
                                </div>
                            </div>
                        </div>
                    ) : (
                        <ReviewReadingPanel
                            detail={detail}
                            loading={detailLoading}
                            reviewStatus={detail?.case.status || 'completed'}
                            reviewResult={detail?.case.reviewResult || ''}
                            reviewNotes={detail?.case.reviewNotes || ''}
                            actionLoading={false}
                            readOnlyReason="质检明细为结果查看模式，不在此页面修改质检结论。"
                            readOnlyDisplay
                            getCategoryLabel={reference.getCategoryLabel}
                            onStatusChange={() => undefined}
                            onResultChange={() => undefined}
                            onNotesChange={() => undefined}
                            onSave={() => undefined}
                        />
                    )}
                </div>
            </div>
        </section>
    );
}
