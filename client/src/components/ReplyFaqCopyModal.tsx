import { useEffect, useMemo, useRef, useState } from 'react';
import {
    AlertCircle,
    ArrowRight,
    Copy,
    Link2,
    Loader2,
    Plus,
    RotateCcw,
    Search,
    Trash2,
    X,
} from 'lucide-react';
import { api } from '../api/client';
import type { MailAccount, ReplyFaqItem } from '../api/client';
import type {
    ReplyFaqCopyDuplicateMode,
    ReplyFaqCopyEnabledMode,
    ReplyFaqCopyReplacementRule,
    ReplyFaqCopyResponse,
} from '../api/types/replyFaq';
import {
    buildDefaultCopyReplacements,
    buildFaqCopyPlan,
    buildReplacementPreviewSegments,
    normalizeCopyReplacementRules,
} from '../utils/replyFaqCopy';
import { Field, StatusDot } from './settingsPage/SettingsPage';

interface ReplyFaqCopyModalProps {
    accounts: MailAccount[];
    targetAccount: MailAccount;
    onClose: () => void;
    onCopied: (result: ReplyFaqCopyResponse) => Promise<void> | void;
}

interface EditableRuleRow extends ReplyFaqCopyReplacementRule {
    key: number;
}

interface CategoryGroup {
    category: string;
    items: ReplyFaqItem[];
}

function getAccountLabel(account: Pick<MailAccount, 'externalCode' | 'email'>): string {
    return account.externalCode ? `${account.externalCode} · ${account.email}` : account.email;
}

function CategoryCheckbox({
    checked,
    indeterminate,
    disabled,
    label,
    onChange,
}: {
    checked: boolean;
    indeterminate: boolean;
    disabled: boolean;
    label: string;
    onChange: () => void;
}) {
    const ref = useRef<HTMLInputElement>(null);
    useEffect(() => {
        if (ref.current) {
            ref.current.indeterminate = indeterminate;
        }
    }, [indeterminate]);

    return (
        <input
            ref={ref}
            type="checkbox"
            checked={checked}
            disabled={disabled}
            aria-label={label}
            onChange={onChange}
        />
    );
}

export default function ReplyFaqCopyModal({
    accounts,
    targetAccount,
    onClose,
    onCopied,
}: ReplyFaqCopyModalProps) {
    const sourceCandidates = useMemo(
        () => accounts.filter(account => account.id !== targetAccount.id),
        [accounts, targetAccount.id],
    );
    const nextRuleKeyRef = useRef(1);

    const makeRuleRows = (rules: ReplyFaqCopyReplacementRule[]): EditableRuleRow[] =>
        rules.map(rule => ({
            key: nextRuleKeyRef.current++,
            from: rule.from,
            to: rule.to,
        }));

    const [sourceAccountId, setSourceAccountId] = useState<string>(() =>
        sourceCandidates.length > 0 ? String(sourceCandidates[0].id) : '',
    );
    const [duplicateMode, setDuplicateMode] = useState<ReplyFaqCopyDuplicateMode>('skip');
    const [targetEnabledMode, setTargetEnabledMode] = useState<ReplyFaqCopyEnabledMode>('enable');
    const [ruleRows, setRuleRows] = useState<EditableRuleRow[]>(() =>
        sourceCandidates.length > 0
            ? makeRuleRows(buildDefaultCopyReplacements(sourceCandidates[0], targetAccount))
            : [],
    );

    const [targetItems, setTargetItems] = useState<ReplyFaqItem[]>([]);
    const [sourceItems, setSourceItems] = useState<ReplyFaqItem[]>([]);
    const [loadingTarget, setLoadingTarget] = useState(false);
    const [loadingSource, setLoadingSource] = useState(false);
    const [targetLoadError, setTargetLoadError] = useState<string | null>(null);
    const [sourceLoadError, setSourceLoadError] = useState<string | null>(null);
    const [submitError, setSubmitError] = useState<string | null>(null);
    const [submitting, setSubmitting] = useState(false);

    const [selectedIds, setSelectedIds] = useState<Set<number>>(() => new Set());
    const [focusedFaqId, setFocusedFaqId] = useState<number | null>(null);
    const [searchQuery, setSearchQuery] = useState('');
    const [compareOriginal, setCompareOriginal] = useState(false);

    const sourceAccount = useMemo(
        () => sourceCandidates.find(account => String(account.id) === sourceAccountId) || null,
        [sourceCandidates, sourceAccountId],
    );

    // Fetch full unfiltered target FAQs on open for accurate duplicate detection
    useEffect(() => {
        let cancelled = false;
        setLoadingTarget(true);
        setTargetLoadError(null);
        api.getReplyFaqManage({ accountId: targetAccount.id })
            .then(response => {
                if (!cancelled) setTargetItems(response.items);
            })
            .catch(err => {
                if (!cancelled) {
                    setTargetLoadError(err instanceof Error ? err.message : '加载目标业务线 FAQ 失败');
                }
            })
            .finally(() => {
                if (!cancelled) setLoadingTarget(false);
            });
        return () => { cancelled = true; };
    }, [targetAccount.id]);

    // Fetch full unfiltered source FAQs whenever sourceAccountId changes
    useEffect(() => {
        if (!sourceAccountId) {
            setSourceItems([]);
            setSelectedIds(new Set());
            setFocusedFaqId(null);
            return;
        }
        let cancelled = false;
        setLoadingSource(true);
        setSourceLoadError(null);
        setSubmitError(null);
        api.getReplyFaqManage({ accountId: Number(sourceAccountId) })
            .then(response => {
                if (cancelled) return;
                setSourceItems(response.items);
                const enabledIds = response.items.filter(item => item.enabled).map(item => item.id);
                const defaultSelected = enabledIds.length > 0
                    ? enabledIds
                    : response.items.map(item => item.id);
                setSelectedIds(new Set(defaultSelected));
                setFocusedFaqId(response.items[0]?.id ?? null);
            })
            .catch(err => {
                if (cancelled) return;
                setSourceItems([]);
                setSelectedIds(new Set());
                setFocusedFaqId(null);
                setSourceLoadError(err instanceof Error ? err.message : '加载来源业务线 FAQ 失败');
            })
            .finally(() => {
                if (!cancelled) setLoadingSource(false);
            });
        return () => { cancelled = true; };
    }, [sourceAccountId]);

    // Escape closes modal unless currently submitting
    useEffect(() => {
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape' && !submitting) {
                event.preventDefault();
                onClose();
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [onClose, submitting]);

    const handleSourceAccountChange = (nextId: string) => {
        setSourceAccountId(nextId);
        setSearchQuery('');
        setSubmitError(null);
        const nextSource = sourceCandidates.find(account => String(account.id) === nextId) || null;
        setRuleRows(makeRuleRows(buildDefaultCopyReplacements(nextSource, targetAccount)));
    };

    const activeRules = useMemo<ReplyFaqCopyReplacementRule[]>(
        () => ruleRows.map(({ from, to }) => ({ from, to })),
        [ruleRows],
    );

    const copyPlan = useMemo(
        () => buildFaqCopyPlan(sourceItems, selectedIds, activeRules, targetItems, duplicateMode),
        [sourceItems, selectedIds, activeRules, targetItems, duplicateMode],
    );

    const filteredSourceItems = useMemo(() => {
        const q = searchQuery.trim().toLowerCase();
        if (!q) return sourceItems;
        return sourceItems.filter(item => {
            const preview = copyPlan.previewById.get(item.id);
            const haystack = [
                item.title,
                item.category || '',
                preview?.replacedTitle || '',
                preview?.originalDisplayBody || '',
            ].join(' ').toLowerCase();
            return haystack.includes(q);
        });
    }, [sourceItems, searchQuery, copyPlan.previewById]);

    const groupedSourceItems = useMemo<CategoryGroup[]>(() => {
        const groups = new Map<string, ReplyFaqItem[]>();
        for (const item of filteredSourceItems) {
            const name = item.category || '未分类';
            const list = groups.get(name);
            if (list) list.push(item);
            else groups.set(name, [item]);
        }
        return [...groups.entries()].map(([category, items]) => ({ category, items }));
    }, [filteredSourceItems]);

    const focusedPreview = useMemo(() => {
        if (focusedFaqId !== null) {
            const found = copyPlan.previewById.get(focusedFaqId);
            if (found) return found;
        }
        return copyPlan.previews[0] || null;
    }, [focusedFaqId, copyPlan.previewById, copyPlan.previews]);

    const titlePreviewSegments = useMemo(
        () => (focusedPreview
            ? buildReplacementPreviewSegments(focusedPreview.sourceFaq.title || '', activeRules)
            : []),
        [focusedPreview, activeRules],
    );

    const bodyPreviewSegments = useMemo(
        () => (focusedPreview
            ? buildReplacementPreviewSegments(focusedPreview.previewSourceBody, activeRules)
            : []),
        [focusedPreview, activeRules],
    );

    const toggleItem = (id: number) => {
        setSelectedIds(prev => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    };

    const toggleCategory = (items: ReplyFaqItem[]) => {
        const allChecked = items.every(item => selectedIds.has(item.id));
        setSelectedIds(prev => {
            const next = new Set(prev);
            for (const item of items) {
                if (allChecked) next.delete(item.id);
                else next.add(item.id);
            }
            return next;
        });
    };

    const selectAllEnabled = () => {
        setSelectedIds(new Set(sourceItems.filter(item => item.enabled).map(item => item.id)));
    };

    const selectAllItems = () => {
        setSelectedIds(new Set(sourceItems.map(item => item.id)));
    };

    const clearSelection = () => {
        setSelectedIds(new Set());
    };

    const handleAddRule = () => {
        if (ruleRows.length >= 20) return;
        setRuleRows(prev => [...prev, { key: nextRuleKeyRef.current++, from: '', to: '' }]);
    };

    const handleResetRules = () => {
        setRuleRows(makeRuleRows(buildDefaultCopyReplacements(sourceAccount, targetAccount)));
    };

    const handleClearRules = () => {
        setRuleRows([]);
    };

    const handleUpdateRule = (key: number, field: 'from' | 'to', value: string) => {
        setRuleRows(prev => prev.map(row => (row.key === key ? { ...row, [field]: value } : row)));
    };

    const handleRemoveRule = (key: number) => {
        setRuleRows(prev => prev.filter(row => row.key !== key));
    };

    const isLoading = loadingTarget || loadingSource;
    const activeLoadError = targetLoadError || sourceLoadError;
    const exceedsBatchLimit = copyPlan.selectedCount > 200;
    const hasInvalidSelected = copyPlan.invalidItems.length > 0;
    const canSubmit = !submitting
        && !isLoading
        && Boolean(sourceAccount)
        && copyPlan.willCreateCount > 0
        && !exceedsBatchLimit
        && !hasInvalidSelected;

    const handleSubmit = async () => {
        if (!sourceAccount || !canSubmit) return;
        const orderedFaqIds = sourceItems
            .filter(item => selectedIds.has(item.id))
            .map(item => item.id);
        if (orderedFaqIds.length === 0) return;

        setSubmitting(true);
        setSubmitError(null);
        try {
            const result = await api.copyReplyFaqs({
                sourceAccountId: sourceAccount.id,
                targetAccountId: targetAccount.id,
                faqIds: orderedFaqIds,
                replacements: normalizeCopyReplacementRules(activeRules),
                duplicateMode,
                targetEnabledMode,
            });
            await onCopied(result);
        } catch (err) {
            setSubmitError(err instanceof Error ? err.message : '搬运 FAQ 失败');
        } finally {
            setSubmitting(false);
        }
    };

    return (
        <div
            className="faq-copy-backdrop"
            role="presentation"
            onMouseDown={event => {
                if (event.target === event.currentTarget && !submitting) {
                    onClose();
                }
            }}
        >
            <div
                className="faq-copy-modal"
                role="dialog"
                aria-modal="true"
                aria-labelledby="faq-copy-modal-title"
            >
                <header className="faq-copy-header">
                    <div className="faq-copy-title-block">
                        <h3 id="faq-copy-modal-title">
                            <Copy size={16} aria-hidden="true" />
                            从其他业务线搬运 FAQ
                        </h3>
                        <p>
                            目标业务线：<strong>{getAccountLabel(targetAccount)}</strong>
                            <span>（现有 {loadingTarget ? '…' : targetItems.length} 条）</span>
                        </p>
                    </div>
                    <button
                        type="button"
                        className="sp-icon-btn"
                        aria-label="关闭弹窗"
                        disabled={submitting}
                        onClick={onClose}
                    >
                        <X size={16} />
                    </button>
                </header>

                <div className="faq-copy-controls">
                    <Field label="来源业务线">
                        <select
                            aria-label="来源业务线"
                            className="sp-select"
                            value={sourceAccountId}
                            disabled={submitting || sourceCandidates.length === 0}
                            onChange={event => handleSourceAccountChange(event.target.value)}
                        >
                            {sourceCandidates.map(account => (
                                <option key={account.id} value={account.id}>
                                    {getAccountLabel(account)}
                                </option>
                            ))}
                        </select>
                    </Field>
                    <Field label="同名处理">
                        <select
                            aria-label="同名处理"
                            className="sp-select"
                            value={duplicateMode}
                            disabled={submitting}
                            onChange={event => setDuplicateMode(event.target.value as ReplyFaqCopyDuplicateMode)}
                        >
                            <option value="skip">跳过目标已存在同名</option>
                            <option value="keep">保留为副本（自动加后缀）</option>
                        </select>
                    </Field>
                    <Field label="搬入后状态">
                        <select
                            aria-label="搬入后状态"
                            className="sp-select"
                            value={targetEnabledMode}
                            disabled={submitting}
                            onChange={event => setTargetEnabledMode(event.target.value as ReplyFaqCopyEnabledMode)}
                        >
                            <option value="enable">直接启用</option>
                            <option value="disable">先置为停用（待核对）</option>
                            <option value="preserve">沿用原状态</option>
                        </select>
                    </Field>
                </div>

                <div className="faq-copy-rules">
                    <div className="faq-copy-rules-head">
                        <div className="faq-copy-rules-title">
                            <strong>品牌词与网址批量替换（可选）</strong>
                            <span>不区分大小写、按最长词优先一次性替换，实时反映在右侧预览</span>
                        </div>
                        <div className="faq-copy-rules-actions">
                            <button
                                type="button"
                                className="sp-btn is-ghost"
                                disabled={submitting || ruleRows.length >= 20}
                                onClick={handleAddRule}
                            >
                                <Plus size={13} />
                                添加规则
                            </button>
                            <button
                                type="button"
                                className="sp-btn is-ghost"
                                disabled={submitting || !sourceAccount}
                                onClick={handleResetRules}
                            >
                                <RotateCcw size={13} />
                                恢复默认
                            </button>
                            {ruleRows.length > 0 && (
                                <button
                                    type="button"
                                    className="sp-btn is-ghost"
                                    disabled={submitting}
                                    onClick={handleClearRules}
                                >
                                    清空
                                </button>
                            )}
                        </div>
                    </div>

                    {ruleRows.length > 0 ? (
                        <div className="faq-copy-rules-list">
                            {ruleRows.map((row, idx) => {
                                const trimmedFrom = row.from.trim().toLowerCase();
                                const hitFaqCount = trimmedFrom
                                    ? (copyPlan.ruleHitFaqCounts.get(trimmedFrom) || 0)
                                    : 0;
                                return (
                                    <div key={row.key} className="faq-copy-rule-row">
                                        <input
                                            type="text"
                                            className="sp-input"
                                            aria-label={`替换原文 ${idx + 1}`}
                                            placeholder="原词，如旧产品名或旧域名"
                                            value={row.from}
                                            maxLength={200}
                                            disabled={submitting}
                                            onChange={event => handleUpdateRule(row.key, 'from', event.target.value)}
                                        />
                                        <ArrowRight size={14} className="faq-copy-rule-arrow" aria-hidden="true" />
                                        <input
                                            type="text"
                                            className="sp-input"
                                            aria-label={`替换为 ${idx + 1}`}
                                            placeholder="替换为（留空表示删除原词）"
                                            value={row.to}
                                            maxLength={200}
                                            disabled={submitting}
                                            onChange={event => handleUpdateRule(row.key, 'to', event.target.value)}
                                        />
                                        <span className={`faq-copy-rule-hits${hitFaqCount > 0 ? ' is-hit' : ''}`}>
                                            {trimmedFrom ? `命中 ${hitFaqCount} 条` : '未生效'}
                                        </span>
                                        <button
                                            type="button"
                                            className="sp-icon-btn is-danger"
                                            aria-label={`删除替换规则 ${idx + 1}`}
                                            disabled={submitting}
                                            onClick={() => handleRemoveRule(row.key)}
                                        >
                                            <Trash2 size={14} />
                                        </button>
                                    </div>
                                );
                            })}
                        </div>
                    ) : (
                        <p className="faq-copy-rules-empty">当前未设置替换规则，将按原文搬运。</p>
                    )}
                </div>

                {(activeLoadError || submitError) && (
                    <div className="faq-copy-alert is-error" role="alert">
                        <AlertCircle size={15} />
                        <span>{submitError || activeLoadError}</span>
                    </div>
                )}

                {exceedsBatchLimit && (
                    <div className="faq-copy-alert is-error" role="alert">
                        <AlertCircle size={15} />
                        <span>单次最多搬运 200 条 FAQ，当前已选 {copyPlan.selectedCount} 条，请先取消部分条目或分批搬运。</span>
                    </div>
                )}

                {hasInvalidSelected && (
                    <div className="faq-copy-alert is-error" role="alert">
                        <AlertCircle size={15} />
                        <span>
                            有 {copyPlan.invalidItems.length} 条已选 FAQ 替换后不符合要求（例如「{copyPlan.invalidItems[0].sourceFaq.title}」：{copyPlan.invalidItems[0].validationError}），请调整替换规则或取消勾选。
                        </span>
                    </div>
                )}

                {!hasInvalidSelected && copyPlan.urlWarningCount > 0 && (
                    <div className="faq-copy-alert is-warn">
                        <Link2 size={15} />
                        <span>
                            待搬运条目中有 {copyPlan.urlWarningCount} 条正文包含网址链接，建议右侧预览核对或搬运后检查对应页面路径是否可用。
                        </span>
                    </div>
                )}

                <div className="faq-copy-body">
                    <div className="faq-copy-list-pane">
                        <div className="faq-copy-list-toolbar">
                            <span className="faq-search">
                                <Search size={14} />
                                <input
                                    type="text"
                                    className="sp-input"
                                    aria-label="筛选来源 FAQ"
                                    placeholder="按标题、分类、正文筛选来源话术"
                                    value={searchQuery}
                                    onChange={event => setSearchQuery(event.target.value)}
                                />
                            </span>
                            <div className="faq-copy-quick-select">
                                <span>已选 {copyPlan.selectedCount} / {sourceItems.length} 条</span>
                                <button type="button" className="faq-copy-link" disabled={submitting || sourceItems.length === 0} onClick={selectAllEnabled}>
                                    全选已启用
                                </button>
                                <button type="button" className="faq-copy-link" disabled={submitting || sourceItems.length === 0} onClick={selectAllItems}>
                                    全选全部
                                </button>
                                <button type="button" className="faq-copy-link" disabled={submitting || selectedIds.size === 0} onClick={clearSelection}>
                                    清空
                                </button>
                            </div>
                        </div>

                        <div className="faq-copy-list-scroll">
                            {isLoading ? (
                                <div className="faq-copy-empty">
                                    <Loader2 size={16} className="faq-copy-spin" />
                                    <span>正在加载 FAQ 列表…</span>
                                </div>
                            ) : groupedSourceItems.length === 0 ? (
                                <div className="faq-copy-empty">
                                    <span>{sourceItems.length === 0 ? '来源业务线暂无可搬运的 FAQ' : '当前筛选条件下没有匹配的 FAQ'}</span>
                                </div>
                            ) : (
                                groupedSourceItems.map(group => {
                                    const selectedInGroup = group.items.filter(item => selectedIds.has(item.id)).length;
                                    const allChecked = selectedInGroup === group.items.length;
                                    const indeterminate = selectedInGroup > 0 && selectedInGroup < group.items.length;
                                    return (
                                        <div key={group.category} className="faq-copy-group">
                                            <div className="faq-copy-group-head">
                                                <label className="faq-copy-check-label">
                                                    <CategoryCheckbox
                                                        checked={allChecked}
                                                        indeterminate={indeterminate}
                                                        disabled={submitting}
                                                        label={`选择分类 ${group.category}`}
                                                        onChange={() => toggleCategory(group.items)}
                                                    />
                                                    <strong>{group.category}</strong>
                                                </label>
                                                <span className="faq-copy-group-count">
                                                    {selectedInGroup}/{group.items.length}
                                                </span>
                                            </div>
                                            {group.items.map(item => {
                                                const preview = copyPlan.previewById.get(item.id);
                                                const isChecked = selectedIds.has(item.id);
                                                const isFocused = focusedPreview?.sourceFaq.id === item.id;
                                                return (
                                                    <div
                                                        key={item.id}
                                                        className={`faq-copy-item${isFocused ? ' is-focused' : ''}${preview?.willSkip && isChecked ? ' is-skip' : ''}`}
                                                        onClick={() => setFocusedFaqId(item.id)}
                                                    >
                                                        <input
                                                            type="checkbox"
                                                            checked={isChecked}
                                                            disabled={submitting}
                                                            aria-label={`选择 FAQ ${item.title}`}
                                                            onClick={event => event.stopPropagation()}
                                                            onChange={() => toggleItem(item.id)}
                                                        />
                                                        <div className="faq-copy-item-main">
                                                            <div className="faq-copy-item-top">
                                                                <span className="faq-copy-item-title">
                                                                    {preview?.finalTitle || item.title}
                                                                </span>
                                                                <StatusDot tone={item.enabled ? 'ok' : 'off'}>
                                                                    {item.enabled ? '启用' : '停用'}
                                                                </StatusDot>
                                                            </div>
                                                            <div className="faq-copy-item-badges">
                                                                {preview && preview.hitCount > 0 && (
                                                                    <span className="faq-copy-badge is-accent">
                                                                        替换 {preview.hitCount} 处
                                                                    </span>
                                                                )}
                                                                {preview?.hasUrl && (
                                                                    <span className="faq-copy-badge is-warn">
                                                                        含链接
                                                                    </span>
                                                                )}
                                                                {preview?.validationError && (
                                                                    <span className="faq-copy-badge is-error">
                                                                        {preview.validationError}
                                                                    </span>
                                                                )}
                                                                {!preview?.validationError && preview?.isDuplicateTitle && (
                                                                    <span className="faq-copy-badge is-muted">
                                                                        {duplicateMode === 'skip' ? '同名将跳过' : '将保留为副本'}
                                                                    </span>
                                                                )}
                                                            </div>
                                                        </div>
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    );
                                })
                            )}
                        </div>
                    </div>

                    <div className="faq-copy-preview-pane">
                        <div className="faq-copy-preview-head">
                            <strong>搬运后内容预览</strong>
                            <button
                                type="button"
                                className={`sp-btn is-ghost${compareOriginal ? ' is-active' : ''}`}
                                disabled={!focusedPreview}
                                onClick={() => setCompareOriginal(prev => !prev)}
                            >
                                {compareOriginal ? '仅看替换后' : '对比原文'}
                            </button>
                        </div>

                        {focusedPreview ? (
                            <div className="faq-copy-preview-scroll">
                                <div className="faq-copy-preview-meta">
                                    <span>分类：{focusedPreview.sourceFaq.category || '未分类'}</span>
                                    {focusedPreview.replacedKeywords.length > 0 && (
                                        <span>关键词：{focusedPreview.replacedKeywords.join('、')}</span>
                                    )}
                                </div>

                                <div className="faq-copy-preview-section">
                                    <div className="faq-copy-preview-label">
                                        搬运后标题
                                        {focusedPreview.finalTitle !== focusedPreview.replacedTitle && (
                                            <em>（同名副本已自动加后缀）</em>
                                        )}
                                    </div>
                                    <div className="faq-copy-preview-title">
                                        {focusedPreview.finalTitle !== focusedPreview.replacedTitle
                                            ? focusedPreview.finalTitle
                                            : titlePreviewSegments.map((seg, index) => (
                                                seg.replaced
                                                    ? <mark key={index} className="faq-copy-mark" title={`原文：${seg.original}`}>{seg.text || '(已移除)'}</mark>
                                                    : <span key={index}>{seg.text}</span>
                                            ))}
                                    </div>
                                </div>

                                <div className="faq-copy-preview-section">
                                    <div className="faq-copy-preview-label">搬运后正文</div>
                                    <div className="faq-copy-preview-text">
                                        {bodyPreviewSegments.map((seg, index) => (
                                            seg.replaced
                                                ? <mark key={index} className="faq-copy-mark" title={`原文：${seg.original}`}>{seg.text || '(已移除)'}</mark>
                                                : <span key={index}>{seg.text}</span>
                                        ))}
                                    </div>
                                </div>

                                {compareOriginal && (
                                    <div className="faq-copy-preview-section is-original">
                                        <div className="faq-copy-preview-label">
                                            来源原文（{sourceAccount?.externalCode || sourceAccount?.email}）
                                        </div>
                                        <div className="faq-copy-preview-orig-title">{focusedPreview.sourceFaq.title}</div>
                                        <div className="faq-copy-preview-text">{focusedPreview.originalDisplayBody}</div>
                                    </div>
                                )}
                            </div>
                        ) : (
                            <div className="faq-copy-empty">
                                <span>点击左侧任意 FAQ 查看替换后的正文预览</span>
                            </div>
                        )}
                    </div>
                </div>

                <footer className="faq-copy-footer">
                    <div className="faq-copy-summary">
                        <span>
                            将搬入 <strong>{targetAccount.externalCode || targetAccount.email}</strong>：预计新增 <strong>{copyPlan.willCreateCount}</strong> 条
                            {copyPlan.willSkipCount > 0 ? `，跳过 ${copyPlan.willSkipCount} 条同名` : ''}
                        </span>
                    </div>
                    <div className="faq-copy-footer-actions">
                        <button
                            type="button"
                            className="sp-btn"
                            disabled={submitting}
                            onClick={onClose}
                        >
                            取消
                        </button>
                        <button
                            type="button"
                            className="sp-btn is-primary"
                            disabled={!canSubmit}
                            onClick={() => void handleSubmit()}
                        >
                            {submitting ? <Loader2 size={14} className="faq-copy-spin" /> : <Copy size={14} />}
                            <span>{submitting ? '正在搬运…' : `确认搬运（${copyPlan.willCreateCount} 条）`}</span>
                        </button>
                    </div>
                </footer>
            </div>
        </div>
    );
}
