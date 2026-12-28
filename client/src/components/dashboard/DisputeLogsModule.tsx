import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, AlertTriangle, CheckCircle, ChevronLeft, ChevronRight, FileText, Loader, RefreshCw, Search, Shield, StickyNote, X } from 'lucide-react';
import { api } from '../../api/client';

// === Dispute Logs Module ===
// import { Prism as SyntaxHighlighter } from 'react-syntax-highlighter';
// import { vscDarkPlus } from 'react-syntax-highlighter/dist/esm/styles/prism';

interface DisputeQueryLog {
    id: number;
    emailId: number;
    senderEmail: string;
    hasDispute: boolean;
    orderCount: number | null;
    totalAmount: string | null;
    error: string | null;
    queriedAt: string;
    apiResponse: unknown;
    email?: {
        id: number;
        subject: string;
        from: string;
        receivedAt: string;
    };
}

interface ManualDisputeCheckResult {
    hasDispute?: boolean;
    totalAmount?: string;
    orderCount?: number;
    latestDisputeAt?: string;
    error?: string;
    disputeConfig?: {
        accountId: number | null;
        accountExternalCode: string | null;
        configScope: 'account' | 'default' | 'missing';
        configured: boolean;
    };
}

interface DisputeStats {
    totalQueries: number;
    disputeQueries: number;
    noDisputeQueries: number;
    errorQueries: number;
    last24hQueries: number;
    disputeConfig?: ManualDisputeCheckResult['disputeConfig'];
}

export function DisputeLogsModule({ accountId }: { accountId: number | null }) {
    const accountIdRef = useRef<number | null>(accountId);
    const [logs, setLogs] = useState<DisputeQueryLog[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [stats, setStats] = useState<DisputeStats | null>(null);
    const [statsError, setStatsError] = useState<string | null>(null);
    const [logsScopeAccountId, setLogsScopeAccountId] = useState<number | null>(null);
    const [statsScopeAccountId, setStatsScopeAccountId] = useState<number | null>(null);
    const [page, setPage] = useState(1);
    const [totalPages, setTotalPages] = useState(1);
    const [total, setTotal] = useState(0);
    const [filter, setFilter] = useState<'all' | 'dispute'>('all');
    const [searchEmail, setSearchEmail] = useState('');
    const [selectedLog, setSelectedLog] = useState<DisputeQueryLog | null>(null);

    // Manual Check State
    const [manualEmail, setManualEmail] = useState('');
    const [manualChecking, setManualChecking] = useState(false);
    const [manualResult, setManualResult] = useState<ManualDisputeCheckResult | null>(null);
    const [manualResultScopeAccountId, setManualResultScopeAccountId] = useState<number | null>(null);
    const [showManualTool, setShowManualTool] = useState(false);
    const visibleStats = statsScopeAccountId === accountId ? stats : null;
    const visibleManualResult = manualResultScopeAccountId === accountId ? manualResult : null;

    useEffect(() => {
        accountIdRef.current = accountId;
    }, [accountId]);
    const disputeConfig = visibleStats?.disputeConfig;
    const isAccountPending = !accountId;
    const isDisputeApiUnconfigured = disputeConfig?.configured === false;
    const canShowDisputeLogs = statsScopeAccountId === accountId && disputeConfig?.configured !== false && !statsError;
    const visibleLogs = logsScopeAccountId === accountId && canShowDisputeLogs ? logs : [];
    const visibleTotal = logsScopeAccountId === accountId && canShowDisputeLogs ? total : 0;
    const configAccountCode = disputeConfig?.accountExternalCode || '当前业务线';
    const disputeApiUrlKey = disputeConfig?.accountExternalCode ? `DISPUTE_API_URL_${disputeConfig.accountExternalCode}` : 'DISPUTE_API_URL_<CODE>';
    const disputeApiKeyKey = disputeConfig?.accountExternalCode ? `DISPUTE_API_KEY_${disputeConfig.accountExternalCode}` : 'DISPUTE_API_KEY_<CODE>';

    const fetchLogs = useCallback(async () => {
        if (!accountId) {
            setLogs([]);
            setLogsScopeAccountId(null);
            setTotalPages(1);
            setTotal(0);
            setLoading(false);
            return;
        }
        setLoading(true);
        setError(null);
        try {
            const params = new URLSearchParams();
            params.set('page', String(page));
            params.set('limit', '20');
            if (filter === 'dispute') params.set('hasDispute', 'true');
            if (searchEmail) params.set('senderEmail', searchEmail);

            const data = await api.getDisputeLogs({
                page,
                limit: 20,
                hasDispute: filter === 'dispute' ? true : undefined,
                senderEmail: searchEmail || undefined,
                accountId: accountId || undefined
            });

            setLogs(data.logs);
            setLogsScopeAccountId(accountId);
            setTotalPages(data.pagination.totalPages);
            setTotal(data.pagination.total);
        } catch (err) {
            setError(err instanceof Error ? err.message : '加载失败');
        } finally {
            setLoading(false);
        }
    }, [accountId, filter, page, searchEmail]);

    const fetchStats = useCallback(async () => {
        if (!accountId) {
            setStats(null);
            setStatsScopeAccountId(null);
            setStatsError(null);
            return;
        }
        setStatsError(null);
        try {
            const data = await api.getDisputeStats({ accountId });
            setStats(data);
            setStatsScopeAccountId(accountId);
        } catch (err) {
            setStatsError(err instanceof Error ? err.message : '加载统计失败');
        }
    }, [accountId]);

    const handleManualCheck = async () => {
        if (!manualEmail || isAccountPending || isDisputeApiUnconfigured) return;
        const requestAccountId = accountId;
        setManualChecking(true);
        setManualResult(null);
        setManualResultScopeAccountId(null);
        try {
            const res = await api.checkDispute(manualEmail, { accountId: requestAccountId });
            if (requestAccountId !== accountIdRef.current) return;
            setManualResult(res);
            setManualResultScopeAccountId(requestAccountId);
            // Refresh logs if successful as manual check generates a log via service (if wired, but currently it's a dry run)
            // Note: Manual check through API might NOT generate a log if checkDispute doesn't.
            // In our implementation, checkDispute is pure query. checkAndUpdateDispute updates DB.
            // But we wanted manual check to facilitate troubleshooting.
        } catch (err) {
            if (requestAccountId !== accountIdRef.current) return;
            setManualResult({ error: err instanceof Error ? err.message : '查询失败' });
            setManualResultScopeAccountId(requestAccountId);
        } finally {
            if (requestAccountId === accountIdRef.current) {
                setManualChecking(false);
            }
        }
    };

    useEffect(() => {
        fetchLogs();
    }, [fetchLogs]);

    useEffect(() => {
        fetchStats();
    }, [fetchStats]);

    useEffect(() => {
        setManualResult(null);
        setManualResultScopeAccountId(null);
        setSelectedLog(null);
        setLogs([]);
        setLogsScopeAccountId(null);
        setStats(null);
        setStatsScopeAccountId(null);
        setPage(1);
        setTotalPages(1);
        setTotal(0);
        setError(null);
        setStatsError(null);
        setManualChecking(false);
    }, [accountId]);

    const handleSearch = () => {
        setPage(1);
        fetchLogs();
    };

    const formatDate = (dateStr: string) => {
        const date = new Date(dateStr);
        return date.toLocaleString('zh-CN', {
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit'
        });
    };

    return (
        <div className="dispute-logs-module">
            {/* Header / Toolbar */}
            <div className="module-toolbar">
                <div className="left-tools">
                    <div className="search-box-unified">
                        <Search size={16} className="search-icon" />
                        <input
                            type="text"
                            placeholder="搜索发件人邮箱..."
                            value={searchEmail}
                            onChange={(e) => setSearchEmail(e.target.value)}
                            onKeyDown={(e) => e.key === 'Enter' && handleSearch()}
                        />
                    </div>
                    <div className="filter-pills">
                        <button
                            className={filter === 'all' ? 'active' : ''}
                            onClick={() => { setFilter('all'); setPage(1); }}
                        >
                            全部
                        </button>
                        <button
                            className={filter === 'dispute' ? 'active dispute' : ''}
                            onClick={() => { setFilter('dispute'); setPage(1); }}
                        >
                            <AlertCircle size={14} />
                            有争议
                        </button>
                    </div>
                </div>
                {!isAccountPending && !isDisputeApiUnconfigured && !statsError && (
                    <div className="scope-stats-inline">
                        <div className="inline-stat-item"><span>总查询</span><strong>{visibleStats?.totalQueries ?? '-'}</strong></div>
                        <div className="inline-stat-item"><span>有争议</span><strong>{visibleStats?.disputeQueries ?? '-'}</strong></div>
                        <div className="inline-stat-item"><span>查询失败</span><strong>{visibleStats?.errorQueries ?? '-'}</strong></div>
                        <div className="inline-stat-item"><span>24h</span><strong>{visibleStats?.last24hQueries ?? '-'}</strong></div>
                        {disputeConfig?.configScope === 'default' && (
                            <div className="scope-legacy-note compact">默认争议 API 已配置</div>
                        )}
                    </div>
                )}
                <div className="right-tools">
                    <button
                        className={`tool-btn ${showManualTool ? 'active' : ''}`}
                        onClick={() => setShowManualTool(!showManualTool)}
                    >
                        <Shield size={16} />
                        手动检测
                    </button>
                    <button className="tool-btn icon-only" onClick={() => fetchLogs()} title="刷新">
                        <RefreshCw size={16} />
                    </button>
                </div>
            </div>

            {(isAccountPending || isDisputeApiUnconfigured || statsError) && (
                <div className={`dispute-scope-panel ${isDisputeApiUnconfigured ? 'not-configured' : ''}`}>
                    {isAccountPending ? (
                        <div className="scope-warning">
                            <AlertTriangle size={18} />
                            <div>
                                <strong>正在加载业务线</strong>
                                <span>业务线加载完成后才会启用争议查询，避免使用错误的争议源。</span>
                            </div>
                        </div>
                    ) : isDisputeApiUnconfigured ? (
                        <div className="scope-warning">
                            <AlertTriangle size={18} />
                            <div>
                                <strong>{configAccountCode} 暂未配置相关 API Key</strong>
                                <span>请按 `{disputeApiUrlKey}` / `{disputeApiKeyKey}` 模板补充配置后再查询。</span>
                            </div>
                        </div>
                    ) : statsError ? (
                        <div className="scope-warning">
                            <AlertTriangle size={18} />
                            <div>
                                <strong>争议统计加载失败</strong>
                                <span>{statsError}</span>
                            </div>
                        </div>
                    ) : null}
                </div>
            )}

            {/* Manual Check Panel */}
            {showManualTool && (
                <div className="manual-check-panel">
                    <div className="check-bar">
                        <input
                            type="text"
                            placeholder="输入邮箱进行手动检测..."
                            value={manualEmail}
                            onChange={(e) => setManualEmail(e.target.value)}
                            onKeyDown={(e) => e.key === 'Enter' && handleManualCheck()}
                            disabled={isAccountPending || isDisputeApiUnconfigured}
                        />
                        <button onClick={handleManualCheck} disabled={manualChecking || !manualEmail || isAccountPending || isDisputeApiUnconfigured}>
                            {manualChecking ? <Loader size={14} className="spinning" /> : '检测'}
                        </button>
                    </div>
                    {isDisputeApiUnconfigured && (
                        <div className="check-result">
                            <div className="result-item error">
                                <AlertTriangle size={16} />
                                <span>{configAccountCode} 暂未配置相关 API Key，无法进行手动检测。</span>
                            </div>
                        </div>
                    )}
                    {visibleManualResult && (
                        <div className={`check-result ${visibleManualResult.hasDispute ? 'has-dispute' : 'clean'}`}>
                            {visibleManualResult.error === 'API_NOT_CONFIGURED' ? (
                                <div className="result-item error">
                                    <AlertTriangle size={16} />
                                    <span>
                                        {visibleManualResult.disputeConfig?.accountExternalCode
                                            ? `${visibleManualResult.disputeConfig.accountExternalCode} 暂未配置相关 API Key`
                                            : '当前业务线暂未配置相关 API Key'}
                                    </span>
                                </div>
                            ) : visibleManualResult.error ? (
                                <div className="result-item error">
                                    <AlertTriangle size={16} />
                                    <span>{visibleManualResult.error}</span>
                                </div>
                            ) : visibleManualResult.hasDispute ? (
                                <div className="result-content">
                                    <div className="result-header">
                                        <AlertTriangle size={20} className="text-red-500" />
                                        <span className="text-lg font-bold text-red-500">发现争议记录</span>
                                    </div>
                                    <div className="result-details">
                                        <div className="detail-row">
                                            <span className="label">争议订单数:</span>
                                            <span className="value">{visibleManualResult.orderCount}</span>
                                        </div>
                                        <div className="detail-row">
                                            <span className="label">涉及金额:</span>
                                            <span className="value">{visibleManualResult.totalAmount}</span>
                                        </div>
                                        <div className="detail-row">
                                            <span className="label">最近争议:</span>
                                            <span className="value">{visibleManualResult.latestDisputeAt ? formatDate(visibleManualResult.latestDisputeAt) : '-'}</span>
                                        </div>
                                    </div>
                                </div>
                            ) : (
                                <div className="result-item clean">
                                    <CheckCircle size={18} />
                                    <span>未发现争议记录 (API响应正常)</span>
                                </div>
                            )}
                            {visibleManualResult.disputeConfig?.configScope === 'default' && (
                                <div className="result-scope-note">
                                    当前使用全局默认争议 API 配置；如需按业务线区分，可为对应邮箱配置专属 URL 和 API Key。
                                </div>
                            )}
                        </div>
                    )}
                </div>
            )}

            {/* Data Grid */}
            <div className="data-grid-container">
                {loading && !visibleLogs.length ? (
                    <div className="loading-state"><Loader size={24} className="spinning" /></div>
                ) : error ? (
                    <div className="error-state"><AlertTriangle size={24} /> {error}</div>
                ) : visibleLogs.length === 0 ? (
                    <div className="empty-state">
                        <div className="empty-icon">{isDisputeApiUnconfigured ? <AlertTriangle size={48} /> : <FileText size={48} />}</div>
                        <div className="empty-text">
                            {isDisputeApiUnconfigured ? `${configAccountCode} 暂未配置相关 API Key` : '暂无查询记录'}
                        </div>
                    </div>
                ) : (
                    <table className="modern-table">
                        <colgroup>
                            <col style={{ width: '15%' }} />
                            <col style={{ width: '20%' }} />
                            <col style={{ width: '25%' }} />
                            <col style={{ width: '10%' }} />
                            <col style={{ width: '10%' }} />
                            <col style={{ width: '15%' }} />
                            <col style={{ width: '5%' }} />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>查询时间</th>
                                <th>发件人</th>
                                <th>邮件主题</th>
                                <th>状态</th>
                                <th>争议金额</th>
                                <th>争议时间</th>
                                <th>操作</th>
                            </tr>
                        </thead>
                        <tbody>
                            {visibleLogs.map(log => {
                                // 尝试从 apiResponse 中获取最近的争议时间
                                let latestDisputeTime = '-';
                                if (log.hasDispute && Array.isArray(log.apiResponse) && log.apiResponse.length > 0) {
                                    /* 假设 apiResponse 是订单数组，尝试找 created_at 或类似字段 */
                                    /* 如果没有明确结构，暂时显示为查询时间或 - */
                                    /* 为了安全，我们先检查是否有 time/date 字段 */
                                    const latest = log.apiResponse[0]; // 假设最新的在第一个，或者需要排序
                                    if (latest && (latest.created_at || latest.bp_created || latest.time)) {
                                        latestDisputeTime = formatDate(latest.created_at || latest.bp_created || latest.time);
                                    }
                                }

                                return (
                                    <tr key={log.id} className="table-row">
                                        <td className="text-muted font-mono text-xs">{formatDate(log.queriedAt)}</td>
                                        <td>
                                            <div className="sender-info">
                                                <span className="sender-email" title={log.senderEmail}>{log.senderEmail}</span>
                                            </div>
                                        </td>
                                        <td>
                                            <div className="subject-truncate" title={log.email?.subject}>
                                                {log.email?.subject || '-'}
                                            </div>
                                        </td>
                                        <td>
                                            {log.error ? (
                                                <span className="status-badge error">查询失败</span>
                                            ) : log.hasDispute ? (
                                                <span className="status-badge dispute">发现争议</span>
                                            ) : (
                                                <span className="status-badge clean">无争议</span>
                                            )}
                                        </td>
                                        <td>
                                            {log.hasDispute ? (
                                                <div className="dispute-meta">
                                                    <span className="amount">{log.totalAmount}</span>
                                                    <span className="count text-xs text-muted">({log.orderCount} 笔)</span>
                                                </div>
                                            ) : (
                                                <span className="text-muted text-xs">-</span>
                                            )}
                                        </td>
                                        <td>
                                            {log.hasDispute ? (
                                                <span className="text-xs font-mono">{latestDisputeTime !== '-' ? latestDisputeTime : formatDate(log.queriedAt)}</span>
                                            ) : (
                                                <span className="text-muted text-xs">-</span>
                                            )}
                                        </td>
                                        <td style={{ textAlign: 'right' }}>
                                            <button
                                                className={`action-btn ${selectedLog?.id === log.id ? 'active' : ''}`}
                                                onClick={() => setSelectedLog(log)}
                                                title="查看详情"
                                            >
                                                <StickyNote size={16} />
                                            </button>
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                )}
            </div>

            {/* Pagination footer */}
            <div className="module-footer">
                <span className="total-count">共 {visibleTotal} 条记录</span>
                <div className="pagination-controls">
                    <button disabled={page <= 1} onClick={() => setPage(p => p - 1)}><ChevronLeft size={16} /></button>
                    <span className="page-num">{page} / {totalPages || 1}</span>
                    <button disabled={page >= totalPages} onClick={() => setPage(p => p + 1)}><ChevronRight size={16} /></button>
                </div>
            </div>

            {/* Details Drawer */}
            {selectedLog && (
                <div className="details-drawer-overlay" onClick={() => setSelectedLog(null)}>
                    <div className="details-drawer" onClick={e => e.stopPropagation()}>
                        <div className="drawer-header">
                            <h3>查询详情</h3>
                            <button onClick={() => setSelectedLog(null)}><X size={20} /></button>
                        </div>
                        <div className="drawer-content">
                            <div className="info-group">
                                <label>发件人</label>
                                <div className="value highlight">{selectedLog.senderEmail}</div>
                            </div>
                            <div className="info-group">
                                <label>关联邮件</label>
                                <div className="value">{selectedLog.email?.subject || 'N/A'}</div>
                            </div>
                            <div className="info-group">
                                <label>查询结果</label>
                                <div className="value">
                                    {selectedLog.hasDispute ? (
                                        <span className="text-red-500 font-bold">发现争议 ( {selectedLog.orderCount} 笔订单 )</span>
                                    ) : (
                                        <span className="text-green-500">无争议</span>
                                    )}
                                </div>
                            </div>
                            {selectedLog.error && (
                                <div className="info-group">
                                    <label>错误信息</label>
                                    <div className="value text-red-400">{selectedLog.error}</div>
                                </div>
                            )}
                            <div className="json-viewer-container">
                                <div className="viewer-header">API 原始响应</div>
                                <div className="json-wrapper">
                                    <div className="json-wrapper">
                                        <pre className="json-pre">
                                            {JSON.stringify(selectedLog.apiResponse, null, 2)}
                                        </pre>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
