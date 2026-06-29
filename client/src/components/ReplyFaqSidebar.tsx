import { useCallback, useDeferredValue, useEffect, useRef, useState } from 'react';
import type { MouseEvent } from 'react';
import { Check, ChevronDown, FileText, Pencil, Plus, Search, X } from 'lucide-react';
import { api } from '../api/client';
import type { Email, ReplyFaqAccountSummary, ReplyFaqItem } from '../api/client';
import {
    createEmptyReplyFaqForm,
    createReplyFaqFormFromItem,
    createReplyFaqPayload,
    formatReplyFaqSnippet,
    getReplyFaqBody,
} from '../utils/replyFaqForm';
import { requireReplyFaqCategories } from '../utils/replyFaqAvailable';
import type { ReplyFaqFormState } from '../utils/replyFaqForm';
import './ReplyFaqSidebar.css';

interface ReplyFaqSidebarProps {
    email: Email;
    canManage: boolean;
    onInsert: (body: string) => void;
}

export default function ReplyFaqSidebar({ email, canManage, onInsert }: ReplyFaqSidebarProps) {
    const [items, setItems] = useState<ReplyFaqItem[]>([]);
    const [categoryOptions, setCategoryOptions] = useState<string[]>([]);
    const [account, setAccount] = useState<ReplyFaqAccountSummary | null>(null);
    const [search, setSearch] = useState('');
    const [category, setCategory] = useState('');
    const [expandedId, setExpandedId] = useState<number | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [success, setSuccess] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    const [editorMode, setEditorMode] = useState<'create' | 'edit' | null>(null);
    const [editingItemId, setEditingItemId] = useState<number | null>(null);
    const [form, setForm] = useState<ReplyFaqFormState>(createEmptyReplyFaqForm);
    const [categoryMenuOpen, setCategoryMenuOpen] = useState(false);
    const categoryDropdownRef = useRef<HTMLDivElement>(null);
    const deferredSearch = useDeferredValue(search);
    const categoryLabel = category || '全部类型';

    const loadFaqs = useCallback(async (preferredExpandedId?: number | null) => {
        setLoading(true);
        setError(null);
        try {
            const response = await api.getReplyFaqAvailable({
                emailId: email.id,
                q: deferredSearch.trim() || undefined,
                category: category || undefined,
            });
            const nextCategories = requireReplyFaqCategories(response);
            setItems(response.items);
            setCategoryOptions(nextCategories);
            if (category && !nextCategories.includes(category)) {
                setCategory('');
            }
            setAccount(response.account);
            setExpandedId((currentId) => {
                const candidate = preferredExpandedId ?? currentId;
                if (candidate && response.items.some(item => item.id === candidate)) {
                    return candidate;
                }
                return null;
            });
        } catch (loadError) {
            setItems([]);
            setCategoryOptions([]);
            setExpandedId(null);
            setError(loadError instanceof Error ? loadError.message : '加载 FAQ 失败');
        } finally {
            setLoading(false);
        }
    }, [category, deferredSearch, email.id]);

    useEffect(() => {
        setEditorMode(null);
        setEditingItemId(null);
        setForm(createEmptyReplyFaqForm());
        setExpandedId(null);
        setSearch('');
        setCategory('');
        setCategoryOptions([]);
        setCategoryMenuOpen(false);
        setSuccess(null);
    }, [email.id]);

    useEffect(() => {
        void loadFaqs();
    }, [loadFaqs]);

    useEffect(() => {
        if (!categoryMenuOpen) return;

        const handleClickOutside = (event: globalThis.MouseEvent) => {
            if (categoryDropdownRef.current && !categoryDropdownRef.current.contains(event.target as Node)) {
                setCategoryMenuOpen(false);
            }
        };

        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, [categoryMenuOpen]);

    const handleCategorySelect = (value: string) => {
        setCategory(value);
        setCategoryMenuOpen(false);
    };

    const openCreate = () => {
        setEditorMode('create');
        setEditingItemId(null);
        setForm(createEmptyReplyFaqForm());
        setSuccess(null);
        setError(null);
    };

    const openEdit = (item: ReplyFaqItem) => {
        setExpandedId(item.id);
        setEditingItemId(item.id);
        setEditorMode('edit');
        setForm(createReplyFaqFormFromItem(item));
        setSuccess(null);
        setError(null);
    };

    const closeEditor = () => {
        setEditorMode(null);
        setEditingItemId(null);
        setForm(createEmptyReplyFaqForm());
    };

    const handleSave = async () => {
        if (!account?.id) {
            setError('当前业务线信息缺失，无法保存');
            return;
        }

        try {
            setSaving(true);
            setError(null);
            setSuccess(null);
            const payload = createReplyFaqPayload(form, account.id);

            const response = editorMode === 'edit' && editingItemId
                ? await api.updateReplyFaq(editingItemId, payload)
                : await api.createReplyFaq(payload);

            closeEditor();
            setSuccess(editorMode === 'edit' ? '已修正话术。' : '已新增话术。');
            await loadFaqs(response.item.id);
        } catch (saveError) {
            setError(saveError instanceof Error ? saveError.message : '保存 FAQ 失败');
        } finally {
            setSaving(false);
        }
    };

    const handleInsert = (event: MouseEvent, item: ReplyFaqItem) => {
        event.stopPropagation();
        onInsert(getReplyFaqBody(item));
    };

    return (
        <aside className="reply-faq-sidebar">
            <div className="reply-faq-sidebar-header">
                <div className="reply-faq-title-block">
                    <span className="reply-faq-title">
                        <FileText size={16} />
                        FAQ
                    </span>
                    <span className="reply-faq-account">
                        {account?.externalCode || account?.email || `账号 #${email.accountId}`}
                    </span>
                </div>
                {canManage && (
                    <button className="reply-faq-icon-btn" onClick={openCreate} title="新增 FAQ" aria-label="新增 FAQ" type="button">
                        <Plus size={16} />
                    </button>
                )}
            </div>

            <div className="reply-faq-toolbar">
                <label className="reply-faq-search">
                    <Search size={14} />
                    <input
                        type="text"
                        value={search}
                        onChange={(event) => setSearch(event.target.value)}
                        placeholder="搜标题、类型、内容"
                        aria-label="搜索 FAQ"
                    />
                </label>
                <div className="custom-dropdown-container reply-faq-category-dropdown" ref={categoryDropdownRef}>
                    <button
                        className={`custom-select-trigger ${category || categoryMenuOpen ? 'active' : ''}`}
                        type="button"
                        aria-label="筛选 FAQ 类型"
                        aria-haspopup="listbox"
                        aria-expanded={categoryMenuOpen}
                        onClick={() => setCategoryMenuOpen(open => !open)}
                    >
                        <span className="custom-select-label">{categoryLabel}</span>
                        <ChevronDown size={14} className={`chevron ${categoryMenuOpen ? 'rotated' : ''}`} />
                    </button>
                    {categoryMenuOpen && (
                        <div className="custom-dropdown-menu reply-faq-category-menu">
                            <div className="custom-dropdown-header">FAQ 类型</div>
                            <div className="custom-dropdown-list" role="listbox" aria-label="FAQ 类型选项">
                                {['', ...categoryOptions].map(option => {
                                    const value = option;
                                    const label = option || '全部类型';
                                    const selected = value === category;
                                    return (
                                        <button
                                            key={label}
                                            className={`custom-dropdown-item ${selected ? 'selected' : ''}`}
                                            type="button"
                                            role="option"
                                            aria-selected={selected}
                                            onClick={() => handleCategorySelect(value)}
                                        >
                                            <span>{label}</span>
                                            {selected && <Check size={14} className="custom-check-icon" />}
                                        </button>
                                    );
                                })}
                            </div>
                        </div>
                    )}
                </div>
            </div>

            {success && <div className="reply-faq-success">{success}</div>}
            {error && <div className="reply-faq-error">{error}</div>}

            <div className="reply-faq-content">
                {loading && items.length === 0 ? (
                    <div className="reply-faq-empty">加载中...</div>
                ) : items.length === 0 ? (
                    <div className="reply-faq-empty">当前业务线暂无可用 FAQ</div>
                ) : (
                    items.map(item => {
                        const isExpanded = expandedId === item.id;
                        const body = getReplyFaqBody(item);
                        return (
                            <article key={item.id} className={`reply-faq-card ${isExpanded ? 'expanded' : ''}`}>
                                <button
                                    className="reply-faq-card-main"
                                    onClick={() => setExpandedId(isExpanded ? null : item.id)}
                                    type="button"
                                >
                                    <span className="reply-faq-card-title-row">
                                        <strong>{item.title}</strong>
                                        {item.category && <span>{item.category}</span>}
                                    </span>
                                    <span className="reply-faq-card-snippet">
                                        {formatReplyFaqSnippet(body, 120)}
                                    </span>
                                </button>
                                <div className="reply-faq-card-actions">
                                    {canManage && (
                                        <button
                                            className="reply-faq-icon-btn"
                                            onClick={() => openEdit(item)}
                                            title="修正话术"
                                            aria-label="修正话术"
                                            type="button"
                                        >
                                            <Pencil size={14} />
                                        </button>
                                    )}
                                    <button className="reply-faq-btn primary" onClick={(event) => handleInsert(event, item)} type="button">
                                        插入
                                    </button>
                                </div>
                                {isExpanded && (
                                    <pre className="reply-faq-card-preview">{body}</pre>
                                )}
                            </article>
                        );
                    })
                )}
            </div>

            {editorMode && canManage && (
                <div className="reply-faq-drawer" role="dialog" aria-modal="false" aria-label={editorMode === 'edit' ? '修正 FAQ' : '新增 FAQ'}>
                    <div className="reply-faq-drawer-header">
                        <div>
                            <strong>{editorMode === 'edit' ? '修正话术' : '新增话术'}</strong>
                            <span>{account?.externalCode || account?.email || '当前业务线'}</span>
                        </div>
                        <button className="reply-faq-icon-btn" onClick={closeEditor} title="关闭" aria-label="关闭 FAQ 编辑" type="button">
                            <X size={14} />
                        </button>
                    </div>
                    <div className="reply-faq-form-grid">
                        <label>
                            <span>标题</span>
                            <input
                                type="text"
                                value={form.title}
                                onChange={(event) => setForm(prev => ({ ...prev, title: event.target.value }))}
                                placeholder="话术标题"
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
                        <label className="reply-faq-body-field">
                            <span>话术内容</span>
                            <textarea
                                value={form.body}
                                onChange={(event) => setForm(prev => ({ ...prev, body: event.target.value }))}
                                placeholder="可直接插入回复框的话术"
                                rows={8}
                            />
                        </label>
                        <label className="reply-faq-body-field">
                            <span>变更说明</span>
                            <input
                                type="text"
                                value={form.changeSummary}
                                onChange={(event) => setForm(prev => ({ ...prev, changeSummary: event.target.value }))}
                                placeholder="可选"
                            />
                        </label>
                        <label className="reply-faq-enabled-toggle">
                            <input
                                type="checkbox"
                                checked={form.enabled}
                                onChange={(event) => setForm(prev => ({ ...prev, enabled: event.target.checked }))}
                            />
                            启用
                        </label>
                    </div>
                    <div className="reply-faq-drawer-actions">
                        <button className="reply-faq-btn secondary" onClick={closeEditor} disabled={saving} type="button">
                            取消
                        </button>
                        <button className="reply-faq-btn primary" onClick={handleSave} disabled={saving} type="button">
                            {saving ? '保存中...' : '保存'}
                        </button>
                    </div>
                </div>
            )}
        </aside>
    );
}
