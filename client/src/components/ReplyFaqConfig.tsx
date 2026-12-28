import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Copy, GripVertical, History, Plus, RotateCcw, Save, Search, Trash2 } from 'lucide-react';
import { api } from '../api/client';
import type {
    MailAccount,
    ReplyFaqItem,
    ReplyFaqRevision,
} from '../api/client';
import type { ReplyFaqCopyResponse } from '../api/types/replyFaq';
import {
    createEmptyReplyFaqForm,
    createReplyFaqFormFromItem,
    createReplyFaqPayload,
    formatReplyFaqSnippet,
    getReplyFaqBody,
    reconcileReplyFaqWorkspace,
} from '../utils/replyFaqForm';
import type { ReplyFaqFormState, ReplyFaqWorkspaceState } from '../utils/replyFaqForm';
import { DataPageTop } from './dataPage/DataPage';
import { Field, StatusDot } from './settingsPage/SettingsPage';
import ReplyFaqCopyModal from './ReplyFaqCopyModal';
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
            return '调整顺序';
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
    const [reordering, setReordering] = useState(false);
    const [dragId, setDragId] = useState<number | null>(null);
    const [dropTarget, setDropTarget] = useState<{ index: number; after: boolean } | null>(null);
    const [copyModalOpen, setCopyModalOpen] = useState(false);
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

    // The list is the order agents see in the reply popup; drag (or Alt+Up/Down) rewrites sortOrder as 0..n-1.
    // Only the full list can be reordered, otherwise hidden items would be renumbered blindly.
    const isFiltered = Boolean(search || category || enabled !== 'all');
    const knownCategories = useMemo(() => [...new Set(items.map(item => item.category).filter((name): name is string => Boolean(name)))].sort(), [items]);
    const canReorder = !isFiltered && !loading && !reordering && !saving && items.length > 1;
    const selectedIndex = selectedItem ? items.findIndex(item => item.id === selectedItem.id) : -1;
    const lastSortOrder = items.reduce((max, item) => Math.max(max, item.sortOrder), 0);

    const persistOrder = async (next: ReplyFaqItem[]) => {
        const changed = next.map((item, order) => ({ item, order })).filter(({ item, order }) => item.sortOrder !== order);
        if (changed.length === 0) return;
        setItems(next.map((item, order) => ({ ...item, sortOrder: order })));
        setReordering(true);
        setError(null);
        setSuccess(null);
        try {
            for (const { item, order } of changed) {
                await api.updateReplyFaq(item.id, { sortOrder: order });
            }
            const selectedChange = changed.find(({ item }) => item.id === workspaceRef.current.selectedId);
            if (selectedChange && workspaceRef.current.mode === 'edit') {
                setForm(prev => ({ ...prev, sortOrder: String(selectedChange.order) }));
                void loadRevisions(selectedChange.item.id);
            }
            setSuccess('已调整顺序，回复弹窗里的 FAQ 会按新顺序显示。');
        } catch (reorderError) {
            setError(reorderError instanceof Error ? reorderError.message : '调整顺序失败');
            await loadItems();
        } finally {
            setReordering(false);
        }
    };

    const moveItem = (fromId: number, toIndex: number) => {
        const fromIndex = items.findIndex(item => item.id === fromId);
        if (fromIndex < 0) return;
        const target = Math.max(0, Math.min(items.length - 1, toIndex > fromIndex ? toIndex - 1 : toIndex));
        if (target === fromIndex) return;
        const next = [...items];
        const [moved] = next.splice(fromIndex, 1);
        next.splice(target, 0, moved);
        void persistOrder(next);
    };

    const handleCopied = async (result: ReplyFaqCopyResponse) => {
        setCopyModalOpen(false);
        setError(null);
        const sourceLabel = result.sourceAccount.externalCode || result.sourceAccount.email;
        const skippedText = result.skippedCount > 0 ? `，跳过 ${result.skippedCount} 条同名记录` : '';
        const filterHint = isFiltered ? '（当前列表存在筛选条件，可清除筛选查看全部新条目）' : '';
        setSuccess(`已从 ${sourceLabel} 搬运 ${result.createdCount} 条 FAQ${skippedText}。${filterHint}`);
        const firstCreated = result.items[0];
        if (firstCreated) {
            const nextWorkspace = { mode: 'edit' as const, selectedId: firstCreated.id };
            workspaceRef.current = nextWorkspace;
            setWorkspace(nextWorkspace);
            setDetailTab('edit');
            await loadItems({ preferredSelectedId: firstCreated.id, syncFormItem: firstCreated });
        } else {
            await loadItems();
        }
    };

    const isCreateMode = workspace.mode === 'create';
    const isEditMode = workspace.mode === 'edit';
    const canViewHistory = isEditMode && Boolean(workspace.selectedId);

    return (
        <div className="dp settings-faq">
            <DataPageTop
                title="FAQ 配置"
                meta={`${selectedAccount?.externalCode || selectedAccount?.email || '业务线'} · ${loading ? '加载中...' : `${items.length} 条话术`}`}
                tools={(
                    <div className="faq-top-tools">
                        <button
                            className="sp-btn"
                            onClick={() => setCopyModalOpen(true)}
                            disabled={!selectedAccount || accounts.length < 2}
                            type="button"
                        >
                            <Copy size={15} />
                            从其他业务线搬运
                        </button>
                        <button className="sp-btn is-primary" onClick={handleNew} type="button">
                            <Plus size={15} />
                            新增 FAQ
                        </button>
                    </div>
                )}
            />
            <p className="faq-lede">集中维护当前业务线话术；客服和运营只在回复弹窗使用。</p>

            <div className="faq-filters">
                <Field label="业务线">
                    <select className="sp-select" value={accountId} onChange={(event) => handleAccountChange(event.target.value)}>
                        {accounts.map(account => (
                            <option key={account.id} value={account.id}>
                                {account.externalCode || account.email}
                            </option>
                        ))}
                    </select>
                </Field>
                <Field label="搜索">
                    <span className="faq-search">
                        <Search size={14} />
                        <input
                            className="sp-input"
                            type="text"
                            value={search}
                            onChange={(event) => setSearch(event.target.value)}
                            placeholder="搜标题、类型、内容"
                        />
                    </span>
                </Field>
                <Field label="问题类型">
                    <input
                        className="sp-input"
                        type="text"
                        value={category}
                        list="faq-category-options"
                        onChange={(event) => setCategory(event.target.value)}
                        placeholder="筛选问题类型"
                    />
                </Field>
                <Field label="状态">
                    <select className="sp-select" value={enabled} onChange={(event) => setEnabled(event.target.value as 'all' | 'true' | 'false')}>
                        <option value="all">全部状态</option>
                        <option value="true">仅启用</option>
                        <option value="false">仅停用</option>
                    </select>
                </Field>
            </div>

            <datalist id="faq-category-options">{knownCategories.map(name => <option key={name} value={name} />)}</datalist>
            {error && <div className="sp-notice is-error">{error}</div>}
            {success && <div className="sp-notice is-ok">{success}</div>}

            <div className="faq-layout">
                <aside className="faq-list" aria-label="话术列表">
                    <div className="faq-list-head">
                        <span>{reordering ? '正在保存顺序…' : canReorder ? '按回复弹窗中的顺序排列，拖动可调整' : isFiltered ? '按回复弹窗中的顺序排列，清除筛选后可拖动调整' : '按回复弹窗中的顺序排列'}</span>
                    </div>
                    {items.map((item, index) => (
                        <button
                            key={item.id}
                            className={`faq-item${workspace.selectedId === item.id ? ' is-active' : ''}${dragId === item.id ? ' is-dragging' : ''}${dropTarget?.index === index ? (dropTarget.after ? ' is-drop-after' : ' is-drop-before') : ''}${canReorder ? ' can-drag' : ''}`}
                            onClick={() => applyEditSelection(item)}
                            type="button"
                            draggable={canReorder}
                            title={canReorder ? '拖动调整顺序，或按 Alt + 上/下方向键' : undefined}
                            onDragStart={(event) => { setDragId(item.id); event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', String(item.id)); }}
                            onDragOver={(event) => {
                                if (dragId === null) return;
                                event.preventDefault();
                                const rect = event.currentTarget.getBoundingClientRect();
                                const after = event.clientY > rect.top + rect.height / 2;
                                if (dropTarget?.index !== index || dropTarget.after !== after) setDropTarget({ index, after });
                            }}
                            onDrop={(event) => {
                                event.preventDefault();
                                if (dragId !== null && dropTarget) moveItem(dragId, dropTarget.index + (dropTarget.after ? 1 : 0));
                                setDragId(null);
                                setDropTarget(null);
                            }}
                            onDragEnd={() => { setDragId(null); setDropTarget(null); }}
                            onKeyDown={(event) => {
                                if (!canReorder || !event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
                                event.preventDefault();
                                moveItem(item.id, event.key === 'ArrowUp' ? index - 1 : index + 2);
                            }}
                        >
                            <span className="faq-item-index" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
                            <span className="faq-item-body">
                                <span className="faq-item-top">
                                    <strong>{item.title}</strong>
                                    <StatusDot tone={item.enabled ? 'ok' : 'off'}>{item.enabled ? '启用' : '停用'}</StatusDot>
                                </span>
                                <span className="faq-item-meta">{item.category || '未分类'}</span>
                                <span className="faq-item-snippet">{formatReplyFaqSnippet(getReplyFaqBody(item), 64)}</span>
                            </span>
                            {canReorder && <GripVertical className="faq-item-grip" size={14} aria-hidden="true" />}
                        </button>
                    ))}
                    {!loading && items.length === 0 && (
                        <div className="sp-empty">当前筛选下暂无 FAQ</div>
                    )}
                </aside>

                <section className="faq-editor">
                    <div className="faq-editor-head">
                        <div className="faq-editor-title">
                            <strong>{isCreateMode ? '新增 FAQ' : isEditMode ? '编辑 FAQ' : '选择或新增 FAQ'}</strong>
                            <span>
                                {isCreateMode && '正在创建新话术'}
                                {isEditMode && selectedItem && `最后更新：${selectedItem.updater?.displayName || '未知'} · ${new Date(selectedItem.updatedAt).toLocaleString('zh-CN')}`}
                                {isEditMode && !selectedItem && `正在编辑 ID #${workspace.selectedId}，当前筛选结果未显示该条`}
                                {workspace.mode === 'idle' && '从左侧选择话术，或点击新增 FAQ'}
                            </span>
                        </div>
                        <div className="faq-editor-tools">
                            {detailTab === 'edit' && workspace.mode !== 'idle' && (
                                <label className="sp-switch">
                                    <input
                                        type="checkbox"
                                        checked={form.enabled}
                                        onChange={(event) => setForm(prev => ({ ...prev, enabled: event.target.checked }))}
                                    />
                                    <span className="sp-switch-track" aria-hidden="true" />
                                    <span>{form.enabled ? '启用' : '停用'}</span>
                                </label>
                            )}
                            <div className="faq-tabs" role="tablist" aria-label="FAQ 详情">
                                <button
                                    className="faq-tab"
                                    role="tab"
                                    aria-selected={detailTab === 'edit'}
                                    onClick={() => setDetailTab('edit')}
                                    type="button"
                                >
                                    编辑
                                </button>
                                <button
                                    className="faq-tab"
                                    role="tab"
                                    aria-selected={detailTab === 'history'}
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
                            <div className="faq-form">
                                <Field label="标题">
                                    <input
                                        className="sp-input faq-title-input"
                                        type="text"
                                        value={form.title}
                                        onChange={(event) => setForm(prev => ({ ...prev, title: event.target.value }))}
                                        placeholder="例如：退款婉拒首次回复"
                                    />
                                </Field>
                                <div className="faq-meta-row">
                                    <Field label="问题类型">
                                        <input
                                            className="sp-input"
                                            type="text"
                                            value={form.category}
                                            list="faq-category-options"
                                            onChange={(event) => setForm(prev => ({ ...prev, category: event.target.value }))}
                                            placeholder="例如：退款"
                                        />
                                    </Field>
                                    <Field label="关键词">
                                        <input
                                            className="sp-input"
                                            type="text"
                                            value={form.keywords}
                                            onChange={(event) => setForm(prev => ({ ...prev, keywords: event.target.value }))}
                                            placeholder="逗号分隔"
                                        />
                                    </Field>
                                    {isCreateMode ? (
                                        <Field label="放在列表">
                                            <select
                                                className="sp-select"
                                                value={form.sortOrder === '0' ? 'top' : 'bottom'}
                                                onChange={(event) => setForm(prev => ({ ...prev, sortOrder: event.target.value === 'top' ? '0' : String(lastSortOrder + 1) }))}
                                            >
                                                <option value="top">最前面</option>
                                                <option value="bottom">最后面</option>
                                            </select>
                                        </Field>
                                    ) : (
                                        <Field label="位置" hint={selectedIndex >= 0 ? '在左侧列表拖动调整' : undefined}>
                                            <span className="faq-position">
                                                {selectedIndex >= 0 ? <>第 <b>{selectedIndex + 1}</b> 条</> : '—'}
                                            </span>
                                        </Field>
                                    )}
                                </div>
                                <div className="faq-body-field">
                                    <Field label="话术内容">
                                        <textarea
                                            className="sp-textarea"
                                            value={form.body}
                                            onChange={(event) => setForm(prev => ({ ...prev, body: event.target.value }))}
                                            placeholder="填写可直接插入回复框的话术"
                                            rows={14}
                                        />
                                    </Field>
                                </div>
                                <Field label="本次变更说明">
                                    <input
                                        className="sp-input"
                                        type="text"
                                        value={form.changeSummary}
                                        onChange={(event) => setForm(prev => ({ ...prev, changeSummary: event.target.value }))}
                                        placeholder="可选，例如：修正退款话术"
                                    />
                                </Field>
                            </div>
                            <div className="faq-actions">
                                {isEditMode && selectedItem && (
                                    <button className="sp-btn is-danger faq-delete" onClick={handleDelete} disabled={saving} type="button">
                                        <Trash2 size={15} />
                                        删除
                                    </button>
                                )}
                                <button className="sp-btn" onClick={handleNew} disabled={saving} type="button">
                                    重新新建
                                </button>
                                <button className="sp-btn is-primary" onClick={handleSave} disabled={saving} type="button">
                                    <Save size={15} />
                                    {saving ? '保存中...' : isCreateMode ? '创建 FAQ' : '保存修改'}
                                </button>
                            </div>
                        </>
                    ) : (
                        <div className="faq-history">
                            {revisions.map(revision => (
                                <div key={revision.id} className="faq-rev">
                                    <div className="faq-rev-main">
                                        <div className="faq-rev-top">
                                            <strong>v{revision.revision}</strong>
                                            <span>{formatRevisionType(revision.changeType)}</span>
                                            <small>{revision.actor?.displayName || '未知'} · {new Date(revision.createdAt).toLocaleString('zh-CN')}</small>
                                        </div>
                                        {revision.changeSummary && (
                                            <div className="faq-rev-summary">{revision.changeSummary}</div>
                                        )}
                                    </div>
                                    {revision.revision !== revisions[0]?.revision && (
                                        <button
                                            className="sp-btn"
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
                            {historyLoading && <div className="sp-empty">历史加载中...</div>}
                            {!historyLoading && revisions.length === 0 && (
                                <div className="sp-empty">选择 FAQ 后可查看版本历史</div>
                            )}
                        </div>
                    )}
                </section>
            </div>

            {copyModalOpen && selectedAccount && (
                <ReplyFaqCopyModal
                    accounts={accounts}
                    targetAccount={selectedAccount}
                    onClose={() => setCopyModalOpen(false)}
                    onCopied={handleCopied}
                />
            )}
        </div>
    );
}
