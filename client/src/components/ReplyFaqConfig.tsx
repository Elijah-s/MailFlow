import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { History, Plus, RotateCcw, Save, Search, Trash2 } from 'lucide-react';
import { api } from '../api/client';
import type {
    MailAccount,
    ReplyFaqItem,
    ReplyFaqRevision,
} from '../api/client';
import {
    createEmptyReplyFaqForm,
    createReplyFaqFormFromItem,
    createReplyFaqPayload,
    formatReplyFaqSnippet,
    getReplyFaqBody,
    reconcileReplyFaqWorkspace,
} from '../utils/replyFaqForm';
import type { ReplyFaqFormState, ReplyFaqWorkspaceState } from '../utils/replyFaqForm';
import './ReplyFaqConfig.css';

interface ReplyFaqConfigProps {
    accounts: MailAccount[];
}

type DetailTab = 'edit' | 'history';

function formatRevisionType(type: string) {
    switch (type) {
        case 'create':
            return '创建';
        case 'update':
            return '更新';
        case 'enable':
            return '启用';
        case 'disable':
            return '停用';
        case 'delete':
            return '删除';
        case 'reorder':
            return '排序';
        case 'rollback':
            return '回滚';
        default:
            return type;
    }
}

export default function ReplyFaqConfig({ accounts }: ReplyFaqConfigProps) {
    const [accountId, setAccountId] = useState<string>('');
    const [search, setSearch] = useState('');
    const [category, setCategory] = useState('');
    const [enabled, setEnabled] = useState<'all' | 'true' | 'false'>('all');
    const [items, setItems] = useState<ReplyFaqItem[]>([]);
    const [workspace, setWorkspace] = useState<ReplyFaqWorkspaceState>({ mode: 'idle', selectedId: null });
    const [form, setForm] = useState<ReplyFaqFormState>(createEmptyReplyFaqForm);
    const [revisions, setRevisions] = useState<ReplyFaqRevision[]>([]);
    const [detailTab, setDetailTab] = useState<DetailTab>('edit');
    const [loading, setLoading] = useState(false);
    const [saving, setSaving] = useState(false);
    const [historyLoading, setHistoryLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [success, setSuccess] = useState<string | null>(null);
    const workspaceRef = useRef(workspace);

    const selectedItem = items.find(item => item.id === workspace.selectedId) || null;
    const selectedAccount = useMemo(
        () => accounts.find(account => String(account.id) === accountId) || null,
        [accounts, accountId]
    );

    useEffect(() => {
        workspaceRef.current = workspace;
    }, [workspace]);

    useEffect(() => {
        if (!accountId && accounts.length > 0) {
            setAccountId(String(accounts[0].id));
        }
    }, [accounts, accountId]);

    const loadRevisions = useCallback(async (faqId: number | null) => {
        if (!faqId) {
            setRevisions([]);
            return;
        }

        setHistoryLoading(true);
        try {
            const response = await api.getReplyFaqRevisions(faqId);
            setRevisions(response.items);
        } catch (historyError) {
            setError(historyError instanceof Error ? historyError.message : '加载历史失败');
        } finally {
            setHistoryLoading(false);
        }
    }, []);

    const applyEditSelection = useCallback((item: ReplyFaqItem) => {
        const nextWorkspace = { mode: 'edit' as const, selectedId: item.id };
        workspaceRef.current = nextWorkspace;
        setWorkspace(nextWorkspace);
        setForm(createReplyFaqFormFromItem(item));
        setDetailTab('edit');
        setSuccess(null);
        void loadRevisions(item.id);
    }, [loadRevisions]);

    const loadItems = useCallback(async (options: {
        preferredSelectedId?: number | null;
        syncFormItem?: ReplyFaqItem;
    } = {}) => {
        if (!accountId) return;

        setLoading(true);
        setError(null);
        try {
            const response = await api.getReplyFaqManage({
                accountId: Number(accountId),
                q: search || undefined,
                category: category || undefined,
                enabled: enabled === 'all' ? undefined : enabled === 'true',
            });
            setItems(response.items);

            const current = workspaceRef.current;
            const nextWorkspace = reconcileReplyFaqWorkspace(current, response.items, {
                preferredSelectedId: options.preferredSelectedId,
                initialAutoSelect: current.mode === 'idle' && current.selectedId === null,
            });
            setWorkspace(nextWorkspace);

            if (options.syncFormItem) {
                setForm(createReplyFaqFormFromItem(options.syncFormItem));
                void loadRevisions(options.syncFormItem.id);
                return;
            }

            if (current.mode === 'idle' && nextWorkspace.mode === 'edit') {
                const nextItem = response.items.find(item => item.id === nextWorkspace.selectedId);
                if (nextItem) {
                    setForm(createReplyFaqFormFromItem(nextItem));
                    void loadRevisions(nextItem.id);
                }
            }
        } catch (loadError) {
            setError(loadError instanceof Error ? loadError.message : '加载 FAQ 失败');
        } finally {
            setLoading(false);
        }
    }, [accountId, category, enabled, loadRevisions, search]);

    useEffect(() => {
        void loadItems();
    }, [loadItems]);

    const handleAccountChange = (nextAccountId: string) => {
        const nextWorkspace = { mode: 'idle' as const, selectedId: null };
        setAccountId(nextAccountId);
        workspaceRef.current = nextWorkspace;
        setWorkspace(nextWorkspace);
        setForm(createEmptyReplyFaqForm());
        setRevisions([]);
        setDetailTab('edit');
        setSuccess(null);
        setError(null);
    };

    const handleNew = () => {
        const nextWorkspace = { mode: 'create' as const, selectedId: null };
        workspaceRef.current = nextWorkspace;
        setWorkspace(nextWorkspace);
        setRevisions([]);
        setDetailTab('edit');
        setForm(createEmptyReplyFaqForm());
        setSuccess(null);
        setError(null);
    };

    const handleSave = async () => {
        if (!accountId) {
            setError('请先选择业务线');
            return;
        }

        try {
            setSaving(true);
            setError(null);
            setSuccess(null);
            const payload = createReplyFaqPayload(form, Number(accountId));

            if (workspace.mode === 'create') {
                await api.createReplyFaq(payload);
                const nextWorkspace = { mode: 'create' as const, selectedId: null };
                workspaceRef.current = nextWorkspace;
                setWorkspace(nextWorkspace);
                setForm(createEmptyReplyFaqForm());
                setRevisions([]);
                setSuccess('已新增 FAQ，可继续新增下一条。');
                await loadItems();
                return;
            }

            if (workspace.mode !== 'edit' || !workspace.selectedId) {
                setError('请先选择要编辑的 FAQ，或点击新增 FAQ');
                return;
            }

            const response = await api.updateReplyFaq(workspace.selectedId, payload);
            const nextWorkspace = { mode: 'edit' as const, selectedId: response.item.id };
            workspaceRef.current = nextWorkspace;
            setWorkspace(nextWorkspace);
            setForm(createReplyFaqFormFromItem(response.item));
            setSuccess('已保存修改。');
            await loadItems({ preferredSelectedId: response.item.id, syncFormItem: response.item });
        } catch (saveError) {
            setError(saveError instanceof Error ? saveError.message : '保存 FAQ 失败');
        } finally {
            setSaving(false);
        }
    };

    const handleRollback = async (revision: ReplyFaqRevision) => {
        if (workspace.mode !== 'edit' || !workspace.selectedId) return;

        try {
            setSaving(true);
            setError(null);
            setSuccess(null);
            const response = await api.rollbackReplyFaq(
                workspace.selectedId,
                revision.revision,
                `回滚到版本 ${revision.revision}`
            );
            const nextWorkspace = { mode: 'edit' as const, selectedId: response.item.id };
            workspaceRef.current = nextWorkspace;
            setWorkspace(nextWorkspace);
            setForm(createReplyFaqFormFromItem(response.item));
            setSuccess(`已回滚到版本 ${revision.revision}。`);
            await loadItems({ preferredSelectedId: response.item.id, syncFormItem: response.item });
        } catch (rollbackError) {
            setError(rollbackError instanceof Error ? rollbackError.message : '回滚 FAQ 失败');
        } finally {
            setSaving(false);
        }
    };

    const handleDelete = async () => {
        if (workspace.mode !== 'edit' || !workspace.selectedId || !selectedItem) return;

        const confirmed = window.confirm(`确认删除 FAQ「${selectedItem.title}」？删除后不会出现在配置列表和回复弹窗中。`);
        if (!confirmed) return;

        try {
            setSaving(true);
            setError(null);
            setSuccess(null);
            await api.deleteReplyFaq(workspace.selectedId, `删除 FAQ：${selectedItem.title}`);
            const nextWorkspace = { mode: 'idle' as const, selectedId: null };
            workspaceRef.current = nextWorkspace;
            setWorkspace(nextWorkspace);
            setForm(createEmptyReplyFaqForm());
            setRevisions([]);
            setDetailTab('edit');
            setSuccess('已删除 FAQ。');
            await loadItems();
        } catch (deleteError) {
            setError(deleteError instanceof Error ? deleteError.message : '删除 FAQ 失败');
        } finally {
            setSaving(false);
        }
    };

    const isCreateMode = workspace.mode === 'create';
    const isEditMode = workspace.mode === 'edit';
    const canViewHistory = isEditMode && Boolean(workspace.selectedId);

    return (
        <section className="reply-faq-config-page">
            <header className="reply-faq-config-header">
                <div>
                    <h2>FAQ 配置</h2>
                    <p>集中维护当前业务线话术；客服和运营只在回复弹窗使用。</p>
                </div>
                <button className="reply-faq-config-primary" onClick={handleNew} type="button">
                    <Plus size={16} />
                    新增 FAQ
                </button>
            </header>

            <div className="reply-faq-config-toolbar">
                <label>
                    <span>业务线</span>
                    <select value={accountId} onChange={(event) => handleAccountChange(event.target.value)}>
                        {accounts.map(account => (
                            <option key={account.id} value={account.id}>
                                {account.externalCode || account.email}
                            </option>
                        ))}
                    </select>
                </label>
                <label className="reply-faq-config-search">
                    <span>搜索</span>
                    <div>
                        <Search size={14} />
                        <input
                            type="text"
                            value={search}
                            onChange={(event) => setSearch(event.target.value)}
                            placeholder="搜标题、类型、内容"
                        />
                    </div>
                </label>
                <label>
                    <span>问题类型</span>
                    <input
                        type="text"
                        value={category}
                        onChange={(event) => setCategory(event.target.value)}
                        placeholder="筛选问题类型"
                    />
                </label>
                <label>
                    <span>状态</span>
                    <select value={enabled} onChange={(event) => setEnabled(event.target.value as 'all' | 'true' | 'false')}>
                        <option value="all">全部状态</option>
                        <option value="true">仅启用</option>
                        <option value="false">仅停用</option>
                    </select>
                </label>
            </div>

            {error && <div className="reply-faq-config-error">{error}</div>}
            {success && <div className="reply-faq-config-success">{success}</div>}

            <div className="reply-faq-config-layout">
                <aside className="reply-faq-config-list">
                    <div className="reply-faq-config-list-header">
                        <div>
                            <strong>{selectedAccount?.externalCode || selectedAccount?.email || '业务线'}</strong>
                            <span>{loading ? '加载中...' : `${items.length} 条话术`}</span>
                        </div>
                    </div>
                    <div className="reply-faq-config-list-body">
                        {items.map(item => (
                            <button
                                key={item.id}
                                className={`reply-faq-config-list-item ${workspace.selectedId === item.id ? 'active' : ''}`}
                                onClick={() => applyEditSelection(item)}
                                type="button"
                            >
                                <div className="reply-faq-config-list-item-top">
                                    <strong>{item.title}</strong>
                                    <span className={item.enabled ? 'enabled' : 'disabled'}>
                                        {item.enabled ? '启用' : '停用'}
                                    </span>
                                </div>
                                <div className="reply-faq-config-list-item-meta">
                                    {item.category || '未分类'} · 排序 {item.sortOrder}
                                </div>
                                <p>{formatReplyFaqSnippet(getReplyFaqBody(item), 64)}</p>
                            </button>
                        ))}
                        {!loading && items.length === 0 && (
                            <div className="reply-faq-config-empty">当前筛选下暂无 FAQ</div>
                        )}
                    </div>
                </aside>

                <section className="reply-faq-config-editor">
                    <div className="reply-faq-config-panel-header">
                        <div>
                            <strong>{isCreateMode ? '新增 FAQ' : isEditMode ? '编辑 FAQ' : '选择或新增 FAQ'}</strong>
                            <span>
                                {isCreateMode && '正在创建新话术'}
                                {isEditMode && selectedItem && `最后更新：${selectedItem.updater?.displayName || '未知'} · ${new Date(selectedItem.updatedAt).toLocaleString('zh-CN')}`}
                                {isEditMode && !selectedItem && `正在编辑 ID #${workspace.selectedId}，当前筛选结果未显示该条`}
                                {workspace.mode === 'idle' && '从左侧选择话术，或点击新增 FAQ'}
                            </span>
                        </div>
                        <div className="reply-faq-config-panel-tools">
                            {detailTab === 'edit' && workspace.mode !== 'idle' && (
                                <label className={`reply-faq-config-status-switch ${form.enabled ? 'enabled' : 'disabled'}`}>
                                    <input
                                        type="checkbox"
                                        checked={form.enabled}
                                        onChange={(event) => setForm(prev => ({ ...prev, enabled: event.target.checked }))}
                                    />
                                    <span aria-hidden="true" />
                                    <strong>{form.enabled ? '启用' : '停用'}</strong>
                                </label>
                            )}
                            <div className="reply-faq-config-tabs">
                                <button
                                    className={detailTab === 'edit' ? 'active' : ''}
                                    onClick={() => setDetailTab('edit')}
                                    type="button"
                                >
                                    编辑
                                </button>
                                <button
                                    className={detailTab === 'history' ? 'active' : ''}
                                    onClick={() => setDetailTab('history')}
                                    disabled={!canViewHistory}
                                    type="button"
                                >
                                    <History size={13} />
                                    历史
                                </button>
                            </div>
                        </div>
                    </div>

                    {detailTab === 'edit' ? (
                        <>
                            <div className="reply-faq-config-form">
                                <label>
                                    <span>标题</span>
                                    <input
                                        type="text"
                                        value={form.title}
                                        onChange={(event) => setForm(prev => ({ ...prev, title: event.target.value }))}
                                        placeholder="例如：退款婉拒首次回复"
                                    />
                                </label>
                                <label>
                                    <span>问题类型</span>
                                    <input
                                        type="text"
                                        value={form.category}
                                        onChange={(event) => setForm(prev => ({ ...prev, category: event.target.value }))}
                                        placeholder="例如：退款"
                                    />
                                </label>
                                <label>
                                    <span>关键词</span>
                                    <input
                                        type="text"
                                        value={form.keywords}
                                        onChange={(event) => setForm(prev => ({ ...prev, keywords: event.target.value }))}
                                        placeholder="逗号分隔"
                                    />
                                </label>
                                <label>
                                    <span>排序</span>
                                    <input
                                        type="number"
                                        value={form.sortOrder}
                                        onChange={(event) => setForm(prev => ({ ...prev, sortOrder: event.target.value }))}
                                        placeholder="0"
                                    />
                                </label>
                                <label className="reply-faq-config-body-field">
                                    <span>话术内容</span>
                                    <textarea
                                        value={form.body}
                                        onChange={(event) => setForm(prev => ({ ...prev, body: event.target.value }))}
                                        placeholder="填写可直接插入回复框的话术"
                                        rows={14}
                                    />
                                </label>
                                <label className="reply-faq-config-summary-field">
                                    <span>本次变更说明</span>
                                    <input
                                        type="text"
                                        value={form.changeSummary}
                                        onChange={(event) => setForm(prev => ({ ...prev, changeSummary: event.target.value }))}
                                        placeholder="可选，例如：修正退款话术"
                                    />
                                </label>
                            </div>
                            <div className="reply-faq-config-actions">
                                {isEditMode && selectedItem && (
                                    <button className="reply-faq-config-danger" onClick={handleDelete} disabled={saving} type="button">
                                        <Trash2 size={16} />
                                        删除
                                    </button>
                                )}
                                <button className="reply-faq-config-secondary" onClick={handleNew} disabled={saving} type="button">
                                    重新新建
                                </button>
                                <button className="reply-faq-config-primary" onClick={handleSave} disabled={saving} type="button">
                                    <Save size={16} />
                                    {saving ? '保存中...' : isCreateMode ? '创建 FAQ' : '保存修改'}
                                </button>
                            </div>
                        </>
                    ) : (
                        <div className="reply-faq-config-history-body">
                            {revisions.map(revision => (
                                <div key={revision.id} className="reply-faq-config-history-item">
                                    <div className="reply-faq-config-history-top">
                                        <strong>v{revision.revision}</strong>
                                        <span>{formatRevisionType(revision.changeType)}</span>
                                    </div>
                                    <div className="reply-faq-config-history-meta">
                                        {revision.actor?.displayName || '未知'} · {new Date(revision.createdAt).toLocaleString('zh-CN')}
                                    </div>
                                    {revision.changeSummary && (
                                        <div className="reply-faq-config-history-summary">{revision.changeSummary}</div>
                                    )}
                                    {revision.revision !== revisions[0]?.revision && (
                                        <button
                                            className="reply-faq-config-secondary history"
                                            onClick={() => handleRollback(revision)}
                                            disabled={saving}
                                            type="button"
                                        >
                                            <RotateCcw size={14} />
                                            回滚到此版本
                                        </button>
                                    )}
                                </div>
                            ))}
                            {historyLoading && <div className="reply-faq-config-empty">历史加载中...</div>}
                            {!historyLoading && revisions.length === 0 && (
                                <div className="reply-faq-config-empty">选择 FAQ 后可查看版本历史</div>
                            )}
                        </div>
                    )}
                </section>
            </div>
        </section>
    );
}
