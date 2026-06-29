import { useCallback, useEffect, useState } from 'react';
import { AlertCircle, CheckCircle, ExternalLink, Loader, RefreshCw, Search, Shuffle, Tag, Upload } from 'lucide-react';
import {
    api,
    type QualityReviewCase,
    type QualityReviewCaseDetail,
    type QualityReviewEmailSummary,
    type QualityReviewResult,
    type QualityReviewStatus,
} from '../api/client';
import './QualityReviewModule.css';

interface QualityReviewModuleProps {
    accountId: number | null;
    onOpenEmail: (emailId: number, accountId: number) => void;
}

const STATUS_LABELS: Record<string, string> = {
    pending: '待质检',
    reviewing: '质检中',
    completed: '已完成',
    ignored: '忽略',
};

const SOURCE_LABELS: Record<string, string> = {
    external_email_check: '争议命中',
    manual_batch: '手工入队',
    random_sample: '随机抽样',
    category_filter: '问题类型',
};

const RESULT_LABELS: Record<string, string> = {
    normal: '正常',
    support_issue: '客服问题',
    policy_issue: '政策问题',
    other: '其他',
};

function formatDate(value?: string | null) {
    if (!value) return '-';
    return new Date(value).toLocaleString('zh-CN', { hour12: false });
}

function getSenderLabel(email?: QualityReviewEmailSummary | null) {
    if (!email) return '-';
    return email.fromName || email.from || '-';
}

function CaseStatusBadge({ status }: { status: string }) {
    return <span className={`qr-badge status-${status}`}>{STATUS_LABELS[status] || status}</span>;
}

function SourceBadge({ source }: { source: string }) {
    return <span className="qr-badge source">{SOURCE_LABELS[source] || source}</span>;
}

export default function QualityReviewModule({ accountId, onOpenEmail }: QualityReviewModuleProps) {
    const [cases, setCases] = useState<QualityReviewCase[]>([]);
    const [total, setTotal] = useState(0);
    const [page, setPage] = useState(1);
    const [status, setStatus] = useState('');
    const [source, setSource] = useState('');
    const [category, setCategory] = useState('');
    const [nonNormalOnly, setNonNormalOnly] = useState(false);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const [detail, setDetail] = useState<QualityReviewCaseDetail | null>(null);
    const [detailLoading, setDetailLoading] = useState(false);
    const [reviewStatus, setReviewStatus] = useState<QualityReviewStatus>('pending');
    const [reviewResult, setReviewResult] = useState<QualityReviewResult | ''>('');
    const [reviewNotes, setReviewNotes] = useState('');

    const [candidates, setCandidates] = useState<QualityReviewEmailSummary[]>([]);
    const [selectedCandidateIds, setSelectedCandidateIds] = useState<Set<number>>(new Set());
    const [candidateCategory, setCandidateCategory] = useState('');
    const [receivedFrom, setReceivedFrom] = useState('');
    const [receivedTo, setReceivedTo] = useState('');
    const [sampleSize, setSampleSize] = useState(20);
    const [actionMessage, setActionMessage] = useState<string | null>(null);
    const [actionLoading, setActionLoading] = useState(false);

    const loadCases = useCallback(async (nextPage: number) => {
        if (!accountId) return;
        setLoading(true);
        setError(null);
        try {
            const response = await api.getQualityReviewCases({
                accountId,
                status: status || undefined,
                source: source || undefined,
                category: category || undefined,
                nonNormalOnly,
                page: nextPage,
                limit: 20,
            });
            setCases(response.cases);
            setTotal(response.count);
            setPage(response.page);
        } catch (err) {
            setError(err instanceof Error ? err.message : '加载质检列表失败');
        } finally {
            setLoading(false);
        }
    }, [accountId, category, nonNormalOnly, source, status]);

    useEffect(() => {
        setPage(1);
        setDetail(null);
        loadCases(1);
    }, [accountId, status, source, category, nonNormalOnly, loadCases]);

    const loadDetail = async (caseId: number) => {
        if (!accountId) return;
        setDetailLoading(true);
        try {
            const response = await api.getQualityReviewCase(caseId, accountId);
            setDetail(response);
            setReviewStatus(response.case.status);
            setReviewResult(response.case.reviewResult || '');
            setReviewNotes(response.case.reviewNotes || '');
        } catch (err) {
            setError(err instanceof Error ? err.message : '加载质检详情失败');
        } finally {
            setDetailLoading(false);
        }
    };

    const searchCandidates = async () => {
        if (!accountId) return;
        setActionMessage(null);
        setError(null);
        setActionLoading(true);
        try {
            const response = await api.getQualityReviewCandidates({
                accountId,
                category: candidateCategory || undefined,
                receivedFrom: receivedFrom || undefined,
                receivedTo: receivedTo || undefined,
                limit: 30,
            });
            setCandidates(response.candidates);
            setSelectedCandidateIds(new Set());
        } catch (err) {
            setError(err instanceof Error ? err.message : '候选搜索失败');
        } finally {
            setActionLoading(false);
        }
    };

    const createManualBatch = async () => {
        if (!accountId || selectedCandidateIds.size === 0) return;
        setError(null);
        setActionLoading(true);
        try {
            const response = await api.createQualityReviewManualBatch({
                accountId,
                emailIds: [...selectedCandidateIds],
                reason: 'dashboard_manual',
            });
            setActionMessage(`手工入队完成：新增 ${response.batch.createdCount}，重复 ${response.batch.skippedDuplicateCount}`);
            setSelectedCandidateIds(new Set());
            await loadCases(1);
        } catch (err) {
            setError(err instanceof Error ? err.message : '手工入队失败');
        } finally {
            setActionLoading(false);
        }
    };

    const createRandomBatch = async () => {
        if (!accountId) return;
        setError(null);
        setActionLoading(true);
        try {
            const response = await api.createQualityReviewRandomBatch({
                accountId,
                filters: {
                    category: candidateCategory || undefined,
                    receivedFrom,
                    receivedTo,
                },
                sampleSize,
            });
            setActionMessage(`随机抽样完成：新增 ${response.batch.createdCount}，重复 ${response.batch.skippedDuplicateCount}`);
            await loadCases(1);
        } catch (err) {
            setError(err instanceof Error ? err.message : '随机抽样入队失败');
        } finally {
            setActionLoading(false);
        }
    };

    const createCategoryBatch = async () => {
        if (!accountId || !candidateCategory) return;
        setError(null);
        setActionLoading(true);
        try {
            const response = await api.createQualityReviewCategoryBatch({
                accountId,
                filters: {
                    category: candidateCategory,
                    receivedFrom,
                    receivedTo,
                },
            });
            setActionMessage(`问题类型入队完成：新增 ${response.batch.createdCount}，重复 ${response.batch.skippedDuplicateCount}`);
            await loadCases(1);
        } catch (err) {
            setError(err instanceof Error ? err.message : '按问题类型入队失败');
        } finally {
            setActionLoading(false);
        }
    };

    const saveReview = async () => {
        if (!detail || !accountId) return;
        setError(null);
        setActionLoading(true);
        try {
            const updated = await api.updateQualityReviewCase(detail.case.id, {
                accountId,
                status: reviewStatus,
                reviewResult: reviewResult || null,
                reviewNotes,
            });
            setDetail(updated);
            setActionMessage('质检结果已保存');
            await loadCases(page);
        } catch (err) {
            setError(err instanceof Error ? err.message : '保存质检结果失败');
        } finally {
            setActionLoading(false);
        }
    };

    if (!accountId) {
        return <div className="quality-review-module empty">请选择业务线后查看质检队列。</div>;
    }

    const totalPages = Math.max(1, Math.ceil(total / 20));

    return (
        <div className="quality-review-module">
            <div className="qr-header">
                <div>
                    <h2>质检队列</h2>
                    <p>按业务线查看客服处理质检，支持自动入队、手工入队、随机抽样和问题类型筛选。</p>
                </div>
                <button className="qr-button ghost" onClick={() => loadCases(page)} disabled={loading}>
                    <RefreshCw size={16} /> 刷新
                </button>
            </div>

            {error && <div className="qr-alert error"><AlertCircle size={16} />{error}</div>}
            {actionMessage && <div className="qr-alert success"><CheckCircle size={16} />{actionMessage}</div>}

            <section className="qr-panel intake">
                <div className="qr-panel-title">入队操作</div>
                <div className="qr-form-row">
                    <input value={candidateCategory} onChange={event => setCandidateCategory(event.target.value)} placeholder="问题类型 / category" />
                    <input type="date" value={receivedFrom} onChange={event => setReceivedFrom(event.target.value)} />
                    <input type="date" value={receivedTo} onChange={event => setReceivedTo(event.target.value)} />
                    <input type="number" min={1} max={200} value={sampleSize} onChange={event => setSampleSize(Number(event.target.value))} />
                    <button className="qr-button" onClick={searchCandidates} disabled={actionLoading}><Search size={15} />候选搜索</button>
                    <button className="qr-button" onClick={createManualBatch} disabled={actionLoading || selectedCandidateIds.size === 0}><Upload size={15} />手工入队</button>
                    <button className="qr-button" onClick={createRandomBatch} disabled={actionLoading || !receivedFrom || !receivedTo}><Shuffle size={15} />随机抽样</button>
                    <button className="qr-button" onClick={createCategoryBatch} disabled={actionLoading || !candidateCategory || !receivedFrom || !receivedTo}><Tag size={15} />按类型入队</button>
                </div>
                {actionLoading && <div className="qr-inline-loading"><Loader size={15} />处理中...</div>}
                {candidates.length > 0 && (
                    <div className="qr-candidates">
                        {candidates.map(candidate => (
                            <label key={candidate.id} className="qr-candidate">
                                <input
                                    type="checkbox"
                                    checked={selectedCandidateIds.has(candidate.id)}
                                    onChange={event => {
                                        const next = new Set(selectedCandidateIds);
                                        if (event.target.checked) next.add(candidate.id);
                                        else next.delete(candidate.id);
                                        setSelectedCandidateIds(next);
                                    }}
                                />
                                <span>{candidate.subject}</span>
                                <small>{formatDate(candidate.receivedAt)} · {candidate.category || '未分类'}</small>
                            </label>
                        ))}
                    </div>
                )}
            </section>

            <section className="qr-panel">
                <div className="qr-filter-row">
                    <select value={status} onChange={event => setStatus(event.target.value)}>
                        <option value="">全部状态</option>
                        {Object.entries(STATUS_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                    </select>
                    <select value={source} onChange={event => setSource(event.target.value)}>
                        <option value="">全部来源</option>
                        {Object.entries(SOURCE_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                    </select>
                    <input value={category} onChange={event => setCategory(event.target.value)} placeholder="筛选问题类型" />
                    <label className="qr-check">
                        <input type="checkbox" checked={nonNormalOnly} onChange={event => setNonNormalOnly(event.target.checked)} />
                        只看异常结论
                    </label>
                </div>

                <div className="qr-table-wrap">
                    <table className="qr-table">
                        <thead>
                            <tr>
                                <th>更新时间</th>
                                <th>来源</th>
                                <th>质检对象</th>
                                <th>类型</th>
                                <th>客服</th>
                                <th>状态</th>
                                <th>结论</th>
                            </tr>
                        </thead>
                        <tbody>
                            {loading && (
                                <tr><td colSpan={7} className="qr-empty"><Loader size={16} />加载中...</td></tr>
                            )}
                            {!loading && cases.length === 0 && (
                                <tr><td colSpan={7} className="qr-empty">暂无质检任务</td></tr>
                            )}
                            {!loading && cases.map(item => (
                                <tr key={item.id} onClick={() => loadDetail(item.id)} className={detail?.case.id === item.id ? 'selected' : ''}>
                                    <td>{formatDate(item.updatedAt)}</td>
                                    <td><SourceBadge source={item.source} /></td>
                                    <td>邮件 #{item.targetEmailId}</td>
                                    <td>{item.category || '-'}</td>
                                    <td>{item.reviewedHandler?.displayName || '-'}</td>
                                    <td><CaseStatusBadge status={item.status} /></td>
                                    <td>{item.reviewResult ? RESULT_LABELS[item.reviewResult] : '-'}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
                <div className="qr-pagination">
                    <button disabled={page <= 1} onClick={() => loadCases(page - 1)}>上一页</button>
                    <span>{page} / {totalPages}</span>
                    <button disabled={page >= totalPages} onClick={() => loadCases(page + 1)}>下一页</button>
                </div>
            </section>

            {detail && (
                <section className="qr-panel detail">
                    <div className="qr-detail-header">
                        <div>
                            <h3>{detail.primaryEmail?.subject || `质检任务 #${detail.case.id}`}</h3>
                            <p>{getSenderLabel(detail.primaryEmail)} · {formatDate(detail.primaryEmail?.receivedAt)}</p>
                        </div>
                        {detail.primaryEmail && (
                            <button className="qr-button" onClick={() => onOpenEmail(detail.primaryEmail!.id, detail.primaryEmail!.accountId)}>
                                <ExternalLink size={15} />打开原邮件
                            </button>
                        )}
                    </div>
                    {detailLoading && <div className="qr-empty"><Loader size={16} />详情加载中...</div>}
                    <div className="qr-detail-grid">
                        <div>处理状态：{detail.primaryEmail?.handlingStatus || '-'}</div>
                        <div>邮件状态：{detail.primaryEmail?.status || '-'}</div>
                        <div>已回复：{detail.primaryEmail?.isReplied ? '是' : '否'}</div>
                        <div>已转发：{detail.primaryEmail?.isForwarded ? '是' : '否'}</div>
                        <div>工单状态：{detail.primaryEmail?.ticket?.status || '-'}</div>
                        <div>负责客服：{detail.primaryEmail?.ticket?.assignee?.displayName || detail.primaryEmail?.assignee?.displayName || '-'}</div>
                    </div>
                    <div className="qr-review-form">
                        <select value={reviewStatus} onChange={event => setReviewStatus(event.target.value as QualityReviewStatus)}>
                            {Object.entries(STATUS_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                        </select>
                        <select value={reviewResult} onChange={event => setReviewResult(event.target.value as QualityReviewResult | '')}>
                            <option value="">选择结论</option>
                            {Object.entries(RESULT_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                        </select>
                        <textarea value={reviewNotes} onChange={event => setReviewNotes(event.target.value)} placeholder="质检备注；异常结论必填" />
                        <button className="qr-button primary" onClick={saveReview} disabled={actionLoading}>保存质检结果</button>
                    </div>
                    <div className="qr-context">
                        <h4>同客户历史上下文</h4>
                        {detail.contextEmails.length === 0 && <p>无其他历史来信。</p>}
                        {detail.contextEmails.map(email => (
                            <button key={email.id} className="qr-context-row" onClick={() => onOpenEmail(email.id, email.accountId)}>
                                <span>{email.subject}</span>
                                <small>{formatDate(email.receivedAt)} · {email.category || '未分类'}</small>
                            </button>
                        ))}
                    </div>
                </section>
            )}
        </div>
    );
}
