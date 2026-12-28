import { useCallback, useEffect, useState } from 'react';
import { BarChart3, CheckCircle2, Download, RefreshCw, Users, XCircle } from 'lucide-react';
import { api, type QualityReviewHandlerGroup, type QualityReviewStatsResponse } from '../../api/client';
import DateRangePicker from '../DateRangePicker';
import { QualityReviewDropdown } from './QualityReviewShared';
import type { DropdownOption, QualityReviewReferenceData, ReviewerFilter } from './qualityReviewTypes';
import { formatPercent } from './qualityReviewUtils';

export default function QualityReviewStats({
    accountId,
    reference,
    onError,
}: {
    accountId: number;
    reference: QualityReviewReferenceData;
    onError: (message: string | null) => void;
}) {
    const [stats, setStats] = useState<QualityReviewStatsResponse | null>(null);
    const [loading, setLoading] = useState(false);
    const [businessScope, setBusinessScope] = useState<'single' | 'all'>('single');
    const [handlerGroup, setHandlerGroup] = useState<QualityReviewHandlerGroup>('agent');
    const [reviewerId, setReviewerId] = useState<ReviewerFilter>('');
    const [from, setFrom] = useState('');
    const [to, setTo] = useState('');

    const businessScopeOptions: DropdownOption[] = [
        { value: 'single', label: '当前业务线' },
        { value: 'all', label: '全部业务线' },
    ];
    const handlerGroupOptions: DropdownOption[] = [
        { value: 'agent', label: '客服组', icon: <Users size={14} /> },
        { value: 'support', label: '支持组', icon: <Users size={14} /> },
        { value: 'all', label: '全部人员', icon: <Users size={14} /> },
    ];
    const reviewerOptions: DropdownOption[] = [
        ...reference.reviewers.map(item => ({ value: String(item.id), label: item.displayName || item.username })),
    ];

    const loadStats = useCallback(async () => {
        setLoading(true);
        onError(null);
        try {
            const response = await api.getQualityReviewStats({
                accountId: businessScope === 'single' ? accountId : undefined,
                businessScope,
                handlerGroup,
                reviewerId: reviewerId ? Number(reviewerId) : undefined,
                from: from || undefined,
                to: to || undefined,
            });
            setStats(response);
        } catch (err) {
            onError(err instanceof Error ? err.message : '加载质检统计失败');
        } finally {
            setLoading(false);
        }
    }, [accountId, businessScope, from, handlerGroup, onError, reviewerId, to]);

    useEffect(() => {
        void loadStats();
    }, [loadStats]);

    const exportCsv = async () => {
        try {
            const blob = await api.exportQualityReviewStats({
                accountId: businessScope === 'single' ? accountId : undefined,
                businessScope,
                handlerGroup,
                reviewerId: reviewerId ? Number(reviewerId) : undefined,
                from: from || undefined,
                to: to || undefined,
            });
            const url = URL.createObjectURL(blob);
            try {
                const link = document.createElement('a');
                link.href = url;
                link.download = 'quality-review-stats.csv';
                link.click();
            } finally {
                URL.revokeObjectURL(url);
            }
        } catch (err) {
            onError(err instanceof Error ? err.message : '导出质检统计失败');
        }
    };

    const totalReviewed = stats?.handlerQuality?.reduce((sum, row) => sum + row.reviewedCount, 0) ?? 0;
    const totalPassed = stats?.handlerQuality?.reduce((sum, row) => sum + row.passedCount, 0) ?? 0;
    const totalFailed = stats?.handlerQuality?.reduce((sum, row) => sum + row.failedCount, 0) ?? 0;
    const passRate = totalReviewed > 0 ? totalPassed / totalReviewed : null;

    return (
        <section className="qr-section-page">
            <div className="qr-stats-toolbar">
                <QualityReviewDropdown value={businessScope} options={businessScopeOptions} placeholder="当前业务线" header="业务线范围" onChange={value => setBusinessScope(value as 'single' | 'all')} />
                <QualityReviewDropdown value={handlerGroup} options={handlerGroupOptions} placeholder="客服组" header="被质检客服范围" onChange={value => setHandlerGroup(value as QualityReviewHandlerGroup)} />
                <QualityReviewDropdown value={reviewerId} options={reviewerOptions} placeholder="质检员筛选" header="质检员工作量筛选" onChange={value => setReviewerId(value as ReviewerFilter)} onClear={() => setReviewerId('')} clearLabel="清空质检员筛选" />
                <div className="qr-stats-period-filter">
                    <span>邮件周期</span>
                    <DateRangePicker
                        startDate={from}
                        endDate={to}
                        onChange={(start, end) => {
                            setFrom(start);
                            setTo(end);
                        }}
                        align="left"
                        variant="compact"
                    />
                </div>
                <button type="button" className="qr-button ghost" onClick={loadStats} disabled={loading}><RefreshCw size={15} />刷新</button>
                <button type="button" className="qr-button" onClick={exportCsv}><Download size={15} />导出 CSV</button>
            </div>

            <div className="qr-stats-kpis">
                <div className="qr-kpi-card">
                    <span className="qr-kpi-icon"><BarChart3 size={22} /></span>
                    <p>质检量</p>
                    <strong>{totalReviewed || '-'}</strong>
                    <em>按所选邮件周期</em>
                </div>
                <div className="qr-kpi-card">
                    <span className="qr-kpi-icon success"><CheckCircle2 size={22} /></span>
                    <p>通过率</p>
                    <strong>{formatPercent(passRate)}</strong>
                    <em>通过 {totalPassed} 封</em>
                </div>
                <div className="qr-kpi-card">
                    <span className="qr-kpi-icon danger"><XCircle size={22} /></span>
                    <p>不通过数</p>
                    <strong>{totalFailed || 0}</strong>
                    <em>需关注复盘</em>
                </div>
            </div>

            <div className="qr-stats-grid">
                <section className="qr-stats-block">
                    <h3>质检人工作量</h3>
                    <table className="qr-stats-table">
                        <thead>
                            <tr>
                                <th>质检人</th>
                                <th>接单</th>
                                <th>完成</th>
                                <th>待完成</th>
                                <th>通过</th>
                                <th>不通过</th>
                                <th>自动完成</th>
                            </tr>
                        </thead>
                        <tbody>
                            {(stats?.reviewerWorkload || []).map(row => (
                                <tr key={row.reviewerId}>
                                    <td>{row.reviewerName}</td>
                                    <td>{row.claimedCount}</td>
                                    <td>{row.completedCount}</td>
                                    <td>{row.activeCount}</td>
                                    <td>{row.passedCount}</td>
                                    <td>{row.failedCount}</td>
                                    <td>{row.autoClaimCompletedCount}</td>
                                </tr>
                            ))}
                            {!stats?.reviewerWorkload?.length && <tr><td colSpan={7}>暂无质检人工作量数据</td></tr>}
                        </tbody>
                    </table>
                </section>

                <section className="qr-stats-block">
                    <h3>客服质量表现</h3>
                    <table className="qr-stats-table">
                        <thead>
                            <tr>
                                <th>客服</th>
                                <th>被质检量</th>
                                <th>通过</th>
                                <th>不通过</th>
                                <th>通过率</th>
                                <th>不通过率</th>
                                <th>主要类型</th>
                            </tr>
                        </thead>
                        <tbody>
                            {(stats?.handlerQuality || []).map(row => (
                                <tr key={row.handlerId || 'unknown'}>
                                    <td className="qr-table-agent-cell">
                                        {(() => {
                                            const nameInitial = row.handlerName.slice(0, 1).toUpperCase();
                                            const ringPercent = Math.min(100, (row.reviewedCount / 3) * 100);
                                            const ringLength = (ringPercent / 100) * 94.2;
                                            const ringColor = row.reviewedCount === 0 ? 'var(--status-error)' : row.reviewedCount < 3 ? '#f59e0b' : 'var(--accent)';
                                            let statusClass = 'status-danger';
                                            if (row.reviewedCount > 0 && row.reviewedCount < 3) statusClass = 'status-warning';
                                            else if (row.reviewedCount >= 3) statusClass = 'status-success';

                                            return (
                                                <div className="qr-agent-table-info">
                                                    <div className="qr-agent-avatar-ring micro" title={`抽检封数: ${row.reviewedCount}`}>
                                                        <svg width="26" height="26" viewBox="0 0 36 36" className="qr-ring-svg">
                                                            <circle cx="18" cy="18" r="15" fill="transparent" stroke="var(--border-subtle)" strokeWidth="2.5" />
                                                            {row.reviewedCount > 0 && (
                                                                <circle
                                                                    cx="18"
                                                                    cy="18"
                                                                    r="15"
                                                                    fill="transparent"
                                                                    stroke={ringColor}
                                                                    strokeWidth="2.5"
                                                                    strokeDasharray={`${ringLength} 94.2`}
                                                                    transform="rotate(-90 18 18)"
                                                                    strokeLinecap="round"
                                                                />
                                                            )}
                                                        </svg>
                                                        <div className="avatar-initial">{nameInitial}</div>
                                                        <span className={`avatar-dot-status micro ${statusClass}`} />
                                                    </div>
                                                    <span className="qr-agent-table-name" title={row.handlerName}>{row.handlerName}</span>
                                                </div>
                                            );
                                        })()}
                                    </td>
                                    <td>{row.reviewedCount}</td>
                                    <td>{row.passedCount}</td>
                                    <td>{row.failedCount}</td>
                                    <td>{formatPercent(row.passedRate)}</td>
                                    <td>{formatPercent(row.failedRate)}</td>
                                    <td>{row.topCategories.map(item => `${reference.getCategoryLabel(item.category)} ${item.count}`).join(' / ') || '-'}</td>
                                </tr>
                            ))}
                            {!stats?.handlerQuality?.length && <tr><td colSpan={7}>暂无客服质量数据</td></tr>}
                        </tbody>
                    </table>
                </section>
            </div>
        </section>
    );
}
