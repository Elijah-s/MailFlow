import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, AlertTriangle, Check, CheckCircle, ChevronLeft, ChevronRight, Copy, Key, Loader, Plus, RefreshCw, Search, Trash2, X, Zap } from 'lucide-react';
import { api } from '../../api/client';
import type { ExternalApiKey, ExternalApiLog, ImapIdleStatus } from '../../api/client';
import { buildApiInfoContext } from '../../utils/apiInfoContext';
import type { MailAccount } from './types';

const EXTERNAL_API_LOG_PAGE_SIZE = 20;

// =============================================
// API Info Module - 接口信息管理
// =============================================

export function ApiInfoModule({
    account,
    accounts,
    canManage,
}: {
    account: MailAccount | null;
    accounts: MailAccount[];
    canManage: boolean;
}) {
    const apiInfoContext = buildApiInfoContext(account);
    const [apiKeys, setApiKeys] = useState<ExternalApiKey[]>([]);
    const [logs, setLogs] = useState<ExternalApiLog[]>([]);
    const [logsPage, setLogsPage] = useState(1);
    const [logsTotal, setLogsTotal] = useState(0);
    const [logsTotalPages, setLogsTotalPages] = useState(1);
    const [logsLoading, setLogsLoading] = useState(false);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);

    // 新增对话框
    const [showNewKeyDialog, setShowNewKeyDialog] = useState(false);
    const [newKeyName, setNewKeyName] = useState('');
    const [newKeyAccountId, setNewKeyAccountId] = useState<number | null>(account?.id ?? null);
    const [creating, setCreating] = useState(false);

    // 新创建的密钥（一次性展示）
    const [newlyCreatedKey, setNewlyCreatedKey] = useState<{ name: string; rawKey: string } | null>(null);

    // 复制状态
    const [copiedId, setCopiedId] = useState<number | 'endpoint' | 'newKey' | null>(null);

    // 删除确认
    const [deleteConfirmId, setDeleteConfirmId] = useState<number | null>(null);

    // 日志搜索
    const [logSearchEmail, setLogSearchEmail] = useState('');
    const [logSearchInput, setLogSearchInput] = useState('');

    // 自动刷新
    const [autoRefresh, setAutoRefresh] = useState(false);
    const autoRefreshIntervalRef = useRef<number | null>(null);
    const idleRefreshIntervalRef = useRef<number | null>(null);
    const idleInFlightRef = useRef(false);
    const logsInFlightRef = useRef(false);
    const copyTimeoutRef = useRef<number | null>(null);

    useEffect(() => {
        return () => {
            if (copyTimeoutRef.current !== null) {
                window.clearTimeout(copyTimeoutRef.current);
                copyTimeoutRef.current = null;
            }
        };
    }, []);

    // 清空日志确认
    const [showClearConfirm, setShowClearConfirm] = useState(false);

    // IMAP IDLE 连接状态
    const [idleStatus, setIdleStatus] = useState<ImapIdleStatus | null>(null);
    const [idleLoading, setIdleLoading] = useState(false);

    const applyLogsResponse = (logsRes: Awaited<ReturnType<typeof api.getExternalApiLogs>>) => {
        const totalPages = Math.max(1, logsRes.pagination.totalPages || 1);
        setLogs(logsRes.logs);
        setLogsPage(Math.min(Math.max(logsRes.pagination.page || 1, 1), totalPages));
        setLogsTotal(logsRes.pagination.total || 0);
        setLogsTotalPages(totalPages);
    };

    const fetchLogsOnly = useCallback(async (pageToLoad = logsPage, searchEmail = logSearchEmail, silent = false) => {
        if (silent && logsInFlightRef.current) return;
        logsInFlightRef.current = true;
        if (!silent) setLogsLoading(true);
        try {
            const logsRes = await api.getExternalApiLogs({
                page: pageToLoad,
                limit: EXTERNAL_API_LOG_PAGE_SIZE,
                queryEmail: searchEmail || undefined
            });
            const totalPages = Math.max(1, logsRes.pagination.totalPages || 1);
            if (logsRes.pagination.total > 0 && pageToLoad > totalPages) {
                const correctedLogsRes = await api.getExternalApiLogs({
                    page: totalPages,
                    limit: EXTERNAL_API_LOG_PAGE_SIZE,
                    queryEmail: searchEmail || undefined
                });
                applyLogsResponse(correctedLogsRes);
                return;
            }
            applyLogsResponse(logsRes);
        } catch {
            // 静默失败
        } finally {
            logsInFlightRef.current = false;
            if (!silent) setLogsLoading(false);
        }
    }, [logSearchEmail, logsPage]);

    const fetchData = useCallback(async (searchEmail?: string, pageToLoad = 1) => {
        setLoading(true);
        setLogsLoading(true);
        setError(null);
        const queryEmail = searchEmail ?? logSearchEmail;
        try {
            const [keysRes, logsRes] = await Promise.all([
                api.getExternalApiKeys(),
                api.getExternalApiLogs({
                    page: pageToLoad,
                    limit: EXTERNAL_API_LOG_PAGE_SIZE,
                    queryEmail: queryEmail || undefined
                })
            ]);
            setApiKeys(keysRes.keys);
            applyLogsResponse(logsRes);
        } catch (err) {
            setError(err instanceof Error ? err.message : '加载失败');
        } finally {
            setLogsLoading(false);
            setLoading(false);
        }
    }, [logSearchEmail]);

    // 获取 IMAP IDLE 连接状态
    const fetchIdleStatus = useCallback(async () => {
        if (!canManage || idleInFlightRef.current) return;
        idleInFlightRef.current = true;
        setIdleLoading(true);
        try {
            const status = await api.getImapIdleStatus();
            setIdleStatus(status);
        } catch {
            // 静默失败
        } finally {
            idleInFlightRef.current = false;
            setIdleLoading(false);
        }
    }, [canManage]);

    useEffect(() => {
        fetchData();
        if (canManage) {
            fetchIdleStatus();
        }
    }, [canManage, fetchData, fetchIdleStatus]);

    useEffect(() => {
        if (!canManage) return undefined;
        idleRefreshIntervalRef.current = window.setInterval(() => {
            if (document.hidden || idleInFlightRef.current) return;
            void fetchIdleStatus();
        }, 10000);

        return () => {
            if (idleRefreshIntervalRef.current) {
                clearInterval(idleRefreshIntervalRef.current);
                idleRefreshIntervalRef.current = null;
            }
        };
    }, [canManage, fetchIdleStatus]);

    useEffect(() => {
        setNewKeyAccountId(account?.id ?? null);
    }, [account?.id]);

    // 自动刷新
    useEffect(() => {
        if (autoRefresh) {
            autoRefreshIntervalRef.current = window.setInterval(() => {
                if (document.hidden || logsInFlightRef.current) return;
                void fetchLogsOnly(logsPage, logSearchEmail, true);
            }, 5000); // 每5秒刷新
        } else {
            if (autoRefreshIntervalRef.current) {
                clearInterval(autoRefreshIntervalRef.current);
                autoRefreshIntervalRef.current = null;
            }
        }
        return () => {
            if (autoRefreshIntervalRef.current) {
                clearInterval(autoRefreshIntervalRef.current);
                autoRefreshIntervalRef.current = null;
            }
        };
    }, [autoRefresh, fetchLogsOnly, logSearchEmail, logsPage]);

    const handleLogSearch = () => {
        const nextSearchEmail = logSearchInput.trim();
        setLogSearchEmail(nextSearchEmail);
        setLogsPage(1);
        fetchData(nextSearchEmail, 1);
    };

    const handleLogsPageChange = (nextPage: number) => {
        const boundedPage = Math.min(Math.max(nextPage, 1), logsTotalPages);
        if (boundedPage === logsPage || logsLoading) return;
        setLogsPage(boundedPage);
        fetchLogsOnly(boundedPage);
    };

    const handleClearLogs = async () => {
        if (!canManage) return;
        try {
            await api.clearExternalApiLogs();
            setShowClearConfirm(false);
            setLogs([]);
            setLogsPage(1);
            setLogsTotal(0);
            setLogsTotalPages(1);
        } catch (err) {
            alert(err instanceof Error ? err.message : '清空失败');
        }
    };

    const handleCreateKey = async () => {
        if (!canManage) return;
        if (!newKeyName.trim() || !newKeyAccountId) return;
        setCreating(true);
        try {
            const res = await api.createExternalApiKey(newKeyName.trim(), newKeyAccountId);
            setNewlyCreatedKey({ name: res.apiKey.name, rawKey: res.rawKey });
            setShowNewKeyDialog(false);
            setNewKeyName('');
            fetchData(undefined, logsPage); // 刷新列表
        } catch (err) {
            alert(err instanceof Error ? err.message : '创建失败');
        } finally {
            setCreating(false);
        }
    };

    const handleDeleteKey = async (keyId: number) => {
        if (!canManage) return;
        try {
            await api.deleteExternalApiKey(keyId);
            setDeleteConfirmId(null);
            fetchData(undefined, logsPage);
        } catch (err) {
            alert(err instanceof Error ? err.message : '删除失败');
        }
    };

    const handleCopy = async (text: string, id: number | 'endpoint' | 'newKey') => {
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(text);
            } else {
                // 回退方案
                const textarea = document.createElement('textarea');
                textarea.value = text;
                textarea.style.position = 'fixed';
                textarea.style.opacity = '0';
                document.body.appendChild(textarea);
                textarea.select();
                document.execCommand('copy');
                document.body.removeChild(textarea);
            }
            setCopiedId(id);
            if (copyTimeoutRef.current !== null) {
                window.clearTimeout(copyTimeoutRef.current);
            }
            copyTimeoutRef.current = window.setTimeout(() => {
                copyTimeoutRef.current = null;
                setCopiedId(null);
            }, 2000);
        } catch {
            console.error('复制失败');
        }
    };



    if (!apiInfoContext) {
        return (
            <div className="api-info-container fade-in">
                <div className="empty-state" style={{ padding: '60px 20px', textAlign: 'center' }}>
                    <Key size={48} style={{ opacity: 0.3, marginBottom: '16px' }} />
                    <h3 style={{ color: 'var(--text-secondary)', marginBottom: '8px' }}>暂无接口信息</h3>
                    <p style={{ color: 'var(--text-muted)', fontSize: '14px' }}>
                        当前业务线尚未配置接口信息
                    </p>
                </div>
            </div>
        );
    }

    if (loading && apiKeys.length === 0) {
        return (
            <div className="api-info-module">
                <div className="loading-state">
                    <Loader size={24} className="spin" />
                    <span>加载中...</span>
                </div>
            </div>
        );
    }

    return (
        <div className="api-info-module">
            {/* 标题 */}
            <div className="module-header">
                <h2><Key size={20} /> 接口信息</h2>
            </div>

            {error && (
                <div className="error-banner">
                    <AlertCircle size={16} />
                    <span>{error}</span>
                </div>
            )}

            {/* 新创建的密钥提示 */}
            {canManage && newlyCreatedKey && (
                <div className="new-key-banner">
                    <div className="banner-header">
                        <CheckCircle size={18} />
                        <span>密钥创建成功：{newlyCreatedKey.name}</span>
                    </div>
                    <div className="banner-content">
                        <div className="warning-text">
                            <AlertTriangle size={14} />
                            <span>请立即复制保存，此密钥仅展示一次</span>
                        </div>
                        <div className="key-display">
                            <code>{newlyCreatedKey.rawKey}</code>
                            <button
                                className="copy-btn"
                                onClick={() => handleCopy(newlyCreatedKey.rawKey, 'newKey')}
                            >
                                {copiedId === 'newKey' ? <Check size={14} /> : <Copy size={14} />}
                                {copiedId === 'newKey' ? '已复制' : '复制'}
                            </button>
                        </div>
                    </div>
                    <button className="close-banner" onClick={() => setNewlyCreatedKey(null)}>
                        <X size={16} />
                    </button>
                </div>
            )}
            {/* Connection Details Card (Single Line) */}
            <div className="connection-card single-line">
                <span className="method-badge get">GET</span>
                <span className="url-text">
                    <span className="protocol">{window.location.protocol}//</span>
                    <span className="host">{window.location.host}</span>
                    <span className="path">/api/email-check</span>
                </span>
                <span className="divider">|</span>
                <span className="auth-info">
                    <span className="label">AUTH HEADER:</span>
                    <code>X-API-Key</code>
                </span>
                <span className="divider">|</span>
                <span className="auth-info">
                    <span className="label">BUSINESS:</span>
                    <code>{apiInfoContext.businessCode}</code>
                </span>
                <span className="divider">|</span>
                <span className="desc-text">{apiInfoContext.description}</span>
                <button
                    className={`btn-copy-inline ${copiedId === 'endpoint' ? 'copied' : ''}`}
                    onClick={() => handleCopy(`${window.location.protocol}//${window.location.host}/api/email-check`, 'endpoint')}
                    title="复制完整接口链接"
                >
                    {copiedId === 'endpoint' ? <><Check size={14} /> 已复制</> : <><Copy size={14} /> 复制链接</>}
                </button>
            </div>

            {/* API Key 管理 和 IDLE 状态监控 并排布局 */}
            <div className="api-grid-row">
                {/* 左列：API Key 管理 */}
                <div className="section grid-column">
                    <div className="section-header">
                        <h3>API 密钥管理</h3>
                        {canManage && (
                            <button className="tool-btn" onClick={() => setShowNewKeyDialog(true)}>
                                <Plus size={14} />
                                <span>新增密钥</span>
                            </button>
                        )}
                    </div>

                    {apiKeys.length === 0 ? (
                        <div className="empty-state">
                            <div className="empty-icon-wrapper">
                                <Key size={32} />
                            </div>
                            <p>暂无 API 密钥</p>
                            {canManage && (
                                <button className="btn-primary-ghost" onClick={() => setShowNewKeyDialog(true)}>
                                    创建第一个密钥
                                </button>
                            )}
                        </div>
                    ) : (
                        <div className="api-keys-container">
                            <div className="api-keys-list">
                                {apiKeys.map(key => (
                                    <div key={key.id} className="api-key-item">
                                        <div className="api-key-item-row">
                                            <span className="status-dot connected" />
                                            <div className="api-key-main">
                                                <span className="email-address">{key.name}</span>
                                                <code className="api-key-subline">{key.keyPrefix}****</code>
                                            </div>
                                            <div className="api-key-meta">
                                                <span className="connection-status">
                                                    {key.account ? `${key.account.externalCode} · ${key.account.email}` : '未绑定账户'}
                                                </span>
                                                <span className="api-key-state">活跃</span>
                                            </div>
                                            <div className="api-key-side">
                                                <span className="last-activity">
                                                    创建于 {new Date(key.createdAt).toLocaleDateString('zh-CN')}
                                                </span>
                                            </div>
                                            {canManage && (
                                                <div className="api-key-actions">
                                                    {deleteConfirmId === key.id ? (
                                                        <div className="delete-confirm-wrapper">
                                                            <span className="delete-confirm-label">确认删除？</span>
                                                            <button
                                                                className="btn-inline-secondary"
                                                                onClick={() => setDeleteConfirmId(null)}
                                                            >
                                                                取消
                                                            </button>
                                                            <button
                                                                className="btn-inline-danger"
                                                                onClick={() => handleDeleteKey(key.id)}
                                                            >
                                                                删除
                                                            </button>
                                                        </div>
                                                    ) : (
                                                        <button
                                                            className="btn-icon-danger"
                                                            onClick={() => setDeleteConfirmId(key.id)}
                                                            title="删除密钥"
                                                        >
                                                            <Trash2 size={16} />
                                                        </button>
                                                    )}
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}
                </div>

                {canManage && (
                    <div className="section grid-column">
                        <div className="section-header">
                            <h3><Zap size={16} /> 实时连接状态 (IMAP IDLE)</h3>
                            <button
                                className="btn-icon"
                                onClick={() => fetchIdleStatus()}
                                disabled={idleLoading}
                                title="刷新状态"
                            >
                                <RefreshCw size={14} className={idleLoading ? 'spin' : ''} />
                            </button>
                        </div>
                        {idleStatus ? (
                            <div className="idle-status-grid">
                                <div className="idle-service-status">
                                    <span className={`status-indicator ${idleStatus.isRunning ? 'running' : 'stopped'}`} />
                                    <span>服务状态：{idleStatus.isRunning ? '运行中' : '已停止'}</span>
                                </div>
                                {idleStatus.connections.length > 0 ? (
                                    <div className="idle-connections">
                                        {idleStatus.connections.map(conn => (
                                            <div key={conn.accountId} className="idle-connection-row">
                                                <span className={`status-dot ${conn.connected ? 'connected' : conn.isConnecting ? 'connecting' : 'disconnected'}`} />
                                                <span className="email-address">{conn.email}</span>
                                                <span className="connection-status">
                                                    {conn.connected ? '已连接' : conn.isConnecting ? '连接中...' : `断开 (重试 ${conn.reconnectAttempts}/5)`}
                                                </span>
                                                <span className="last-activity">
                                                    {conn.lastActivity ? `活跃于 ${Math.round((Date.now() - conn.lastActivity) / 1000 / 60)} 分钟前` : '-'}
                                                </span>
                                            </div>
                                        ))}
                                    </div>
                                ) : (
                                    <div className="empty-state small">
                                        <p>暂无活跃连接</p>
                                    </div>
                                )}
                            </div>
                        ) : (
                            <div className="empty-state small">
                                <p>{idleLoading ? '加载中...' : '无法获取 IDLE 状态'}</p>
                            </div>
                        )}
                    </div>
                )}
            </div>

            {/* 调用日志 */}
            <div className="section">
                <div className="section-header">
                    <h3>调用日志</h3>
                    <div className="logs-toolbar">
                        <div className="search-box">
                            <input
                                type="text"
                                placeholder="搜索邮箱..."
                                value={logSearchInput}
                                onChange={e => setLogSearchInput(e.target.value)}
                                onKeyDown={e => e.key === 'Enter' && handleLogSearch()}
                            />
                            <button onClick={handleLogSearch}>
                                <Search size={14} />
                            </button>
                        </div>
                        <label className="auto-refresh-toggle">
                            <input
                                type="checkbox"
                                checked={autoRefresh}
                                onChange={e => setAutoRefresh(e.target.checked)}
                            />
                            <span>自动刷新</span>
                            {autoRefresh && <RefreshCw size={12} className="spin" />}
                        </label>
                        <button
                            onClick={() => fetchLogsOnly(logsPage)}
                            className="btn-icon"
                            title="刷新"
                            disabled={logsLoading}
                        >
                            <RefreshCw size={14} className={logsLoading ? 'spin' : ''} />
                        </button>
                        {canManage && (
                            <button
                                onClick={() => setShowClearConfirm(true)}
                                className="btn-danger-outline"
                                disabled={logsTotal === 0}
                            >
                                <Trash2 size={14} />
                                清空
                            </button>
                        )}
                    </div>
                </div>
                {logs.length === 0 ? (
                    <div className="empty-state small">
                        <p>{logSearchEmail ? '无匹配记录' : '暂无调用记录'}</p>
                    </div>
                ) : (
                    <div className="logs-container">
                        <table className="logs-table">
                            <thead>
                                <tr>
                                    <th>时间</th>
                                    <th>查询邮箱</th>
                                    <th>业务线</th>
                                    <th>结果</th>
                                    <th>使用密钥</th>
                                </tr>
                            </thead>
                            <tbody>
                                {logs.map(log => (
                                    <tr key={log.id} className={log.success ? '' : 'error-row'}>
                                        <td className="time-cell">
                                            {new Date(log.createdAt).toLocaleString('zh-CN')}
                                        </td>
                                        <td className="email-cell">
                                            {log.queryEmail || '-'}
                                        </td>
                                        <td>
                                            {log.account ? `${log.account.externalCode} · ${log.account.email}` : '-'}
                                        </td>
                                        <td>
                                            {log.success ? (
                                                log.resultFound ? (
                                                    <span className="status-badge found">
                                                        找到 {log.resultCount} 封
                                                    </span>
                                                ) : (
                                                    <span className="status-badge not-found">
                                                        未找到
                                                    </span>
                                                )
                                            ) : (
                                                <span className="status-badge error">
                                                    {log.errorMessage || '失败'}
                                                </span>
                                            )}
                                        </td>
                                        <td>
                                            {log.apiKey ? log.apiKey.name : '-'}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                )}
                {logsTotal > 0 && (
                    <div className="api-log-pagination">
                        <div className="api-log-pagination-info">
                            共 <strong>{logsTotal}</strong> 条记录，每页 {EXTERNAL_API_LOG_PAGE_SIZE} 条，第 {logsPage} / {logsTotalPages} 页
                        </div>
                        <div className="api-log-pagination-controls">
                            <button
                                className="api-log-page-btn"
                                disabled={logsPage <= 1 || logsLoading}
                                onClick={() => handleLogsPageChange(logsPage - 1)}
                            >
                                <ChevronLeft size={14} />
                                上一页
                            </button>
                            <button
                                className="api-log-page-btn"
                                disabled={logsPage >= logsTotalPages || logsLoading}
                                onClick={() => handleLogsPageChange(logsPage + 1)}
                            >
                                下一页
                                <ChevronRight size={14} />
                            </button>
                        </div>
                    </div>
                )}
            </div>

            {/* 新增密钥对话框 */}
            {canManage && showNewKeyDialog && (
                <div className="dialog-overlay" onClick={() => setShowNewKeyDialog(false)}>
                    <div className="dialog" onClick={e => e.stopPropagation()}>
                        <div className="dialog-header">
                            <h4>新增 API 密钥</h4>
                            <button className="close-btn" onClick={() => setShowNewKeyDialog(false)}>
                                <X size={18} />
                            </button>
                        </div>
                        <div className="dialog-body">
                            <label>
                                密钥名称
                                <input
                                    type="text"
                                    value={newKeyName}
                                    onChange={e => setNewKeyName(e.target.value)}
                                    placeholder="如：合作方 A"
                                    autoFocus
                                />
                            </label>
                            <label style={{ marginTop: '16px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                绑定账户
                                <select
                                    value={newKeyAccountId ?? ''}
                                    onChange={e => setNewKeyAccountId(Number(e.target.value))}
                                >
                                    {accounts.map((item) => (
                                        <option key={item.id} value={item.id}>
                                            {item.externalCode} · {item.email}
                                        </option>
                                    ))}
                                </select>
                            </label>
                        </div>
                        <div className="dialog-footer">
                            <button className="btn-secondary" onClick={() => setShowNewKeyDialog(false)}>
                                取消
                            </button>
                            <button
                                className="tool-btn"
                                onClick={handleCreateKey}
                                disabled={!newKeyName.trim() || !newKeyAccountId || creating}
                            >
                                {creating ? <Loader size={14} className="spin" /> : <Plus size={14} />}
                                {creating ? '创建中...' : '创建'}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* 清空日志确认对话框 */}
            {canManage && showClearConfirm && (
                <div className="dialog-overlay" onClick={() => setShowClearConfirm(false)}>
                    <div className="dialog dialog-small" onClick={e => e.stopPropagation()}>
                        <div className="dialog-header">
                            <h4>确认清空</h4>
                            <button className="close-btn" onClick={() => setShowClearConfirm(false)}>
                                <X size={18} />
                            </button>
                        </div>
                        <div className="dialog-body">
                            <p>确定要清空所有调用日志吗？此操作不可撤销。</p>
                        </div>
                        <div className="dialog-footer">
                            <button className="btn-secondary" onClick={() => setShowClearConfirm(false)}>
                                取消
                            </button>
                            <button className="btn-danger" onClick={handleClearLogs}>
                                <Trash2 size={14} />
                                确认清空
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
