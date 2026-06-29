import { useCallback, useEffect, useMemo, useState } from 'react';
import {
    AlertTriangle,
    CheckCircle2,
    Clock,
    FileText,
    RefreshCw,
    Send,
    ShieldCheck,
} from 'lucide-react';
import {
    api,
    type AutoReplyV3ApprovalTask,
    type AutoReplyV3Id,
    type AutoReplyV3OperatorDashboard,
    type AutoReplyV3OperatorMaterial,
    type AutoReplyV3Run,
    type MailAccount,
} from '../api/client';
import './AutoReplyConsole.css';

type TabKey = 'replies' | 'submit' | 'materials' | 'runs';
type Notice = { tone: 'success' | 'error' | 'info'; text: string } | null;
type MaterialFilter = 'pending' | 'published' | 'all';

interface SubmitForm {
    title: string;
    product: string;
    content: string;
    sourceNote: string;
}

interface EditState {
    taskId: AutoReplyV3Id | null;
    subject: string;
    body: string;
    rejectReason: string;
}

const emptySubmitForm: SubmitForm = {
    title: '',
    product: '',
    content: '',
    sourceNote: '',
};

const emptyEditState: EditState = {
    taskId: null,
    subject: '',
    body: '',
    rejectReason: '',
};

const tabs: Array<{ key: TabKey; label: string }> = [
    { key: 'replies', label: '待确认回复' },
    { key: 'submit', label: '提交资料变更' },
    { key: 'materials', label: '资料确认' },
    { key: 'runs', label: '运行记录' },
];

export default function AutoReplyConsole() {
    const [activeTab, setActiveTab] = useState<TabKey>('replies');
    const [dashboard, setDashboard] = useState<AutoReplyV3OperatorDashboard | null>(null);
    const [tasks, setTasks] = useState<AutoReplyV3ApprovalTask[]>([]);
    const [materials, setMaterials] = useState<AutoReplyV3OperatorMaterial[]>([]);
    const [runs, setRuns] = useState<AutoReplyV3Run[]>([]);
    const [accounts, setAccounts] = useState<MailAccount[]>([]);
    const [submitForm, setSubmitForm] = useState<SubmitForm>(emptySubmitForm);
    const [editState, setEditState] = useState<EditState>(emptyEditState);
    const [notice, setNotice] = useState<Notice>(null);
    const [loading, setLoading] = useState(true);
    const [savingKey, setSavingKey] = useState<string | null>(null);

    const canManage = dashboard?.permissions.canManage === true;
    const canReview = dashboard?.permissions.canReview === true;
    const canPublish = dashboard?.permissions.canPublish === true;
    const pendingMaterials = useMemo(() => materials.filter(item => item.status !== 'published'), [materials]);

    const load = useCallback(async () => {
        setLoading(true);
        setNotice(null);
        try {
            const [dashboardData, taskData, materialData, runData] = await Promise.all([
                api.getAutoReplyV3OperatorDashboard(),
                api.getAutoReplyV3ApprovalTasks({ statuses: 'pending,sending,error', limit: 100 }),
                api.getAutoReplyV3OperatorMaterials({ limit: 200 }),
                api.getAutoReplyV3Runs({ limit: 100 }),
            ]);
            setDashboard(dashboardData);
            setTasks(taskData.items);
            setMaterials(materialData.items);
            setRuns(runData.items);
            if (accounts.length === 0) {
                const accountData = await api.getAccounts();
                setAccounts(accountData);
            }
        } catch (error) {
            setNotice({ tone: 'error', text: error instanceof Error ? error.message : 'AI 回复运营台加载失败' });
        } finally {
            setLoading(false);
        }
    }, [accounts.length]);

    useEffect(() => {
        load();
    }, [load]);

    async function runAction(key: string, successText: string, action: () => Promise<unknown>, afterSuccess?: () => void) {
        setSavingKey(key);
        setNotice(null);
        try {
            await action();
            afterSuccess?.();
            setNotice({ tone: 'success', text: successText });
            await load();
        } catch (error) {
            setNotice({ tone: 'error', text: error instanceof Error ? error.message : '操作失败' });
        } finally {
            setSavingKey(null);
        }
    }

    const submitChange = () => {
        const content = submitForm.content.trim();
        if (!content) {
            setNotice({ tone: 'error', text: '请先粘贴需要更新的规则、话术或处理说明。' });
            return;
        }
        if (!submitForm.product.trim()) {
            setNotice({ tone: 'error', text: '请先选择这条资料适用的业务线。' });
            return;
        }
        return runAction(
            'submit-change',
            '资料变更已提交，系统已整理为待确认草稿。',
            () => api.submitAutoReplyV3OperatorChange({
                title: submitForm.title.trim() || undefined,
                product: submitForm.product.trim(),
                content,
                sourceNote: submitForm.sourceNote.trim() || undefined,
            }),
            () => {
                setSubmitForm(emptySubmitForm);
                setActiveTab('materials');
            },
        );
    };

    const approveTask = (task: AutoReplyV3ApprovalTask) => runAction(
        `approve-task-${task.id}`,
        '已确认发送。',
        () => api.approveAutoReplyV3ApprovalTask(task.id),
    );

    const editApproveTask = () => {
        if (editState.taskId == null) return;
        if (!editState.body.trim()) {
            setNotice({ tone: 'error', text: '编辑后发送前必须保留回复正文。' });
            return;
        }
        return runAction(
            `edit-task-${editState.taskId}`,
            '已按编辑内容发送。',
            () => api.editApproveAutoReplyV3ApprovalTask(editState.taskId as AutoReplyV3Id, {
                subject: editState.subject.trim() || undefined,
                body: editState.body,
                editSummary: '一线人工编辑后发送',
            }),
            () => setEditState(emptyEditState),
        );
    };

    const rejectTask = (task: AutoReplyV3ApprovalTask) => runAction(
        `reject-task-${task.id}`,
        '已标记为不采用。',
        () => api.rejectAutoReplyV3ApprovalTask(task.id, {
            reason: editState.taskId === task.id ? editState.rejectReason.trim() || undefined : undefined,
        }),
        () => setEditState(emptyEditState),
    );

    const approveMaterial = (material: AutoReplyV3OperatorMaterial) => runAction(
        `approve-material-${material.ref}`,
        '资料已确认，发布后才会生效。',
        () => api.approveAutoReplyV3OperatorMaterial(material.ref),
    );

    const publishMaterial = (material: AutoReplyV3OperatorMaterial) => {
        const ok = window.confirm(`${material.publishWarning || '发布后会影响后续 AI 建议。'}\n\n确认发布生效？`);
        if (!ok) return;
        return runAction(
            `publish-material-${material.ref}`,
            '资料已发布生效。',
            () => api.publishAutoReplyV3OperatorMaterial(material.ref),
        );
    };

    return (
        <div className="arc-shell arc-simple-shell">
            <aside className="arc-sidebar">
                <div className="arc-brand">
                    <div className="arc-brand-icon"><ShieldCheck size={18} /></div>
                    <div>
                        <div className="arc-brand-title">AI 回复</div>
                        <div className="arc-brand-sub">一线运营台</div>
                    </div>
                </div>
                <nav className="arc-nav">
                    {tabs.map(tab => (
                        <button
                            key={tab.key}
                            type="button"
                            className={`arc-nav-item ${activeTab === tab.key ? 'active' : ''}`}
                            onClick={() => setActiveTab(tab.key)}
                        >
                            <span>{tab.label}</span>
                            {tab.key === 'replies' && tasks.length > 0 && <span className="arc-nav-badge">{tasks.length}</span>}
                            {tab.key === 'materials' && pendingMaterials.length > 0 && <span className="arc-nav-badge">{pendingMaterials.length}</span>}
                        </button>
                    ))}
                </nav>
            </aside>

            <div className="arc-body">
                <header className="arc-header">
                    <div>
                        <strong>{tabs.find(tab => tab.key === activeTab)?.label}</strong>
                        <span className="arc-simple-header-note">所有资料先保存为草稿，发布前不会影响 AI 建议。</span>
                    </div>
                    <button type="button" className="arc-btn ghost" onClick={load} disabled={loading}>
                        <RefreshCw size={16} />
                        刷新
                    </button>
                </header>

                {notice && (
                    <div className={`arc-alert ${notice.tone}`}>
                        {notice.tone === 'success' ? <CheckCircle2 size={16} /> : <AlertTriangle size={16} />}
                        <span>{notice.text}</span>
                    </div>
                )}

                <main className="arc-content arc-simple-content">
                    <DashboardStrip dashboard={dashboard} loading={loading} />
                    {activeTab === 'replies' && (
                        <RepliesTab
                            tasks={tasks}
                            canReview={canReview}
                            savingKey={savingKey}
                            editState={editState}
                            onEditStateChange={setEditState}
                            onApprove={approveTask}
                            onEditApprove={editApproveTask}
                            onReject={rejectTask}
                        />
                    )}
                    {activeTab === 'submit' && (
                        <SubmitTab
                            form={submitForm}
                            accounts={accounts}
                            canManage={canManage}
                            saving={savingKey === 'submit-change'}
                            onChange={setSubmitForm}
                            onSubmit={submitChange}
                        />
                    )}
                    {activeTab === 'materials' && (
                        <MaterialsTab
                            materials={materials}
                            canPublish={canPublish}
                            savingKey={savingKey}
                            onApprove={approveMaterial}
                            onPublish={publishMaterial}
                        />
                    )}
                    {activeTab === 'runs' && <RunsTab runs={runs} />}
                </main>
            </div>
        </div>
    );
}

function DashboardStrip({ dashboard, loading }: { dashboard: AutoReplyV3OperatorDashboard | null; loading: boolean }) {
    const metrics = dashboard?.metrics;
    return (
        <section className="arc-simple-dashboard">
            <SimpleMetric label="待确认回复" value={loading ? '-' : String(metrics?.pendingApprovals ?? 0)} />
            <SimpleMetric label="待确认资料" value={loading ? '-' : String(metrics?.draftMaterials ?? 0)} />
            <SimpleMetric label="学习沉淀" value={loading ? '-' : String(metrics?.learningCandidates ?? 0)} />
            <div className="arc-simple-guidance">
                {dashboard?.guidance.reviewReplies || 'AI 生成的回复必须人工确认后才会发送。'}
            </div>
        </section>
    );
}

function SimpleMetric({ label, value }: { label: string; value: string }) {
    return (
        <div className="arc-simple-metric">
            <span>{label}</span>
            <strong>{value}</strong>
        </div>
    );
}

function RepliesTab({
    tasks,
    canReview,
    savingKey,
    editState,
    onEditStateChange,
    onApprove,
    onEditApprove,
    onReject,
}: {
    tasks: AutoReplyV3ApprovalTask[];
    canReview: boolean;
    savingKey: string | null;
    editState: EditState;
    onEditStateChange: (state: EditState) => void;
    onApprove: (task: AutoReplyV3ApprovalTask) => void;
    onEditApprove: () => void;
    onReject: (task: AutoReplyV3ApprovalTask) => void;
}) {
    if (tasks.length === 0) {
        return <EmptyState title="暂无待确认回复" text="邮件详情页触发 AI 回复后，需要人工确认的内容会出现在这里。" />;
    }

    return (
        <div className="arc-data-list">
            {tasks.map(task => {
                const editing = editState.taskId === task.id;
                const subject = task.draftReply?.subject || task.email?.subject || '无主题';
                const body = task.draftReply?.body || '暂无回复内容';
                const reviewReference = task.draftReply?.reviewReference || '';
                const canActOnTask = task.status === 'pending' || task.status === 'error';
                const requiresEdit = task.requiresEditBeforeSend === true;
                return (
                    <article className="arc-entity-card arc-simple-card" key={task.id}>
                        <header className="arc-entity-header">
                            <div>
                                <div className="arc-card-title">{subject}</div>
                                <div className="arc-subtle">{task.account?.email || '未知业务线'} · {task.email?.fromName || task.email?.from || '未知用户'} · {formatTime(task.createdAt)}</div>
                            </div>
                            <StatusBadge status={task.status} />
                        </header>
                        <div className="arc-simple-reasons">
                            {(task.reasonLabels || ['需要人工确认']).map(reason => <span key={reason}>{reason}</span>)}
                        </div>
                        {task.status === 'sending' && (
                            <div className="arc-inline-warning">
                                <Clock size={15} />
                                <span>该回复正在发送中，请到运行记录查看结果，不要重复操作。</span>
                            </div>
                        )}
                        {requiresEdit && (
                            <div className="arc-inline-warning">
                                <AlertTriangle size={15} />
                                <span>该内容来自业务资料参考，必须编辑成正式回复后才能发送。</span>
                            </div>
                        )}
                        {reviewReference && (
                            <div className="arc-reference-panel">
                                <strong>内部参考（仅供改写，不会作为发送正文）</strong>
                                <p>{reviewReference}</p>
                            </div>
                        )}
                        {editing ? (
                            <div className="arc-editor">
                                <label>
                                    <span>邮件主题</span>
                                    <input value={editState.subject} onChange={event => onEditStateChange({ ...editState, subject: event.target.value })} />
                                </label>
                                <label>
                                    <span>回复内容</span>
                                    <textarea rows={8} value={editState.body} onChange={event => onEditStateChange({ ...editState, body: event.target.value })} />
                                </label>
                                <label>
                                    <span>不采用原因</span>
                                    <input value={editState.rejectReason} onChange={event => onEditStateChange({ ...editState, rejectReason: event.target.value })} />
                                </label>
                            </div>
                        ) : (
                            <div className="arc-text-preview">
                                <p>{body}</p>
                            </div>
                        )}
                        <footer className="arc-approval-actions">
                            <button type="button" className="arc-btn primary" disabled={!canReview || !canActOnTask || requiresEdit || savingKey === `approve-task-${task.id}`} onClick={() => onApprove(task)}>
                                <Send size={16} />
                                确认发送
                            </button>
                            {editing ? (
                                <>
                                    <button type="button" className="arc-btn primary" disabled={!canReview || !canActOnTask || savingKey === `edit-task-${task.id}`} onClick={onEditApprove}>按编辑内容发送</button>
                                    <button type="button" className="arc-btn ghost" onClick={() => onEditStateChange(emptyEditState)}>取消编辑</button>
                                </>
                            ) : (
                                <button type="button" className="arc-btn ghost" disabled={!canReview || !canActOnTask} onClick={() => onEditStateChange({ taskId: task.id, subject, body, rejectReason: '' })}>编辑后再发</button>
                            )}
                            <button type="button" className="arc-btn danger" disabled={!canReview || !canActOnTask || savingKey === `reject-task-${task.id}`} onClick={() => onReject(task)}>不采用</button>
                        </footer>
                    </article>
                );
            })}
        </div>
    );
}

function SubmitTab({
    form,
    accounts,
    canManage,
    saving,
    onChange,
    onSubmit,
}: {
    form: SubmitForm;
    accounts: MailAccount[];
    canManage: boolean;
    saving: boolean;
    onChange: (form: SubmitForm) => void;
    onSubmit: () => void;
}) {
    return (
        <section className="arc-management-panel arc-simple-submit">
            <div className="arc-management-heading">
                <div>
                    <h2>粘贴新的处理要求或回复内容</h2>
                    <p>不用判断类型。系统会自动识别风险、场景和适用问题，先保存为待确认草稿。</p>
                </div>
                <button type="button" className="arc-btn primary" disabled={!canManage || saving || !form.product.trim() || !form.content.trim()} onClick={onSubmit}>
                    提交给系统整理
                </button>
            </div>
            <label className="arc-field">
                <span>业务线</span>
                <select value={form.product} onChange={event => onChange({ ...form, product: event.target.value })}>
                    <option value="">请选择业务线</option>
                    {accounts
                        .filter(account => account.externalCode)
                        .map(account => (
                            <option key={account.id} value={account.externalCode}>
                                {account.externalCode} · {account.email}
                            </option>
                        ))}
                </select>
            </label>
            <label className="arc-field">
                <span>标题（可选）</span>
                <input value={form.title} onChange={event => onChange({ ...form, title: event.target.value })} placeholder="例如：退款二次来信处理要求" />
            </label>
            <label className="arc-field arc-field-wide">
                <span>需要更新的内容</span>
                <textarea
                    rows={14}
                    value={form.content}
                    onChange={event => onChange({ ...form, content: event.target.value })}
                    placeholder="直接粘贴新规则、新话术、处理流程、注意事项或需要修改的说明。"
                />
            </label>
            <label className="arc-field arc-field-wide">
                <span>来源说明（可选）</span>
                <input value={form.sourceNote} onChange={event => onChange({ ...form, sourceNote: event.target.value })} placeholder="例如：运营群 6.5 更新 / 产品文档更新 / 人工复盘" />
            </label>
            <div className="arc-inline-warning">
                <Clock size={15} />
                <span>提交后只是草稿，不会马上影响 AI 回复。需要确认并发布后才会生效。</span>
            </div>
        </section>
    );
}

function MaterialsTab({
    materials,
    canPublish,
    savingKey,
    onApprove,
    onPublish,
}: {
    materials: AutoReplyV3OperatorMaterial[];
    canPublish: boolean;
    savingKey: string | null;
    onApprove: (material: AutoReplyV3OperatorMaterial) => void;
    onPublish: (material: AutoReplyV3OperatorMaterial) => void;
}) {
    const [filter, setFilter] = useState<MaterialFilter>('pending');
    const [expandedRef, setExpandedRef] = useState<string | null>(null);

    if (materials.length === 0) {
        return <EmptyState title="暂无资料" text="导入或提交后的资料会先作为草稿出现在这里。" />;
    }

    const pendingCount = materials.filter(material => material.status !== 'published').length;
    const publishedCount = materials.filter(material => material.status === 'published').length;
    const filteredMaterials = materials.filter(material => {
        if (filter === 'pending') return material.status !== 'published';
        if (filter === 'published') return material.status === 'published';
        return true;
    });

    const filterOptions: Array<{ key: MaterialFilter; label: string; count: number }> = [
        { key: 'pending', label: '待确认资料', count: pendingCount },
        { key: 'published', label: '已发布资料', count: publishedCount },
        { key: 'all', label: '全部资料', count: materials.length },
    ];

    return (
        <section className="arc-materials-panel">
            <div className="arc-inline-warning">
                <Clock size={15} />
                <span>资料详情只用于查看和审核发布。发现内容需要调整时，请到“提交资料变更”粘贴新的完整要求，系统会生成新的待确认草稿，不会直接覆盖原资料。</span>
            </div>
            <div className="arc-material-filterbar">
                {filterOptions.map(option => (
                    <button
                        key={option.key}
                        type="button"
                        className={`arc-material-filter ${filter === option.key ? 'active' : ''}`}
                        onClick={() => setFilter(option.key)}
                    >
                        <span>{option.label}</span>
                        <strong>{option.count}</strong>
                    </button>
                ))}
            </div>

            {filteredMaterials.length === 0 ? (
                <EmptyState
                    title={filter === 'published' ? '暂无已发布资料' : '暂无待确认资料'}
                    text={filter === 'published' ? '已发布生效的资料会在这里集中查看。' : '新提交或导入的资料会先出现在这里等待确认。'}
                />
            ) : (
                <div className="arc-material-list">
                    {filteredMaterials.map(material => {
                        const materialKey = material.viewRef || material.ref;
                        const expanded = expandedRef === materialKey;
                        return (
                            <article className={`arc-material-item ${expanded ? 'expanded' : ''}`} key={materialKey}>
                                <button
                                    type="button"
                                    className="arc-material-row"
                                    onClick={() => setExpandedRef(expanded ? null : materialKey)}
                                    aria-expanded={expanded}
                                >
                                    <span className="arc-material-row-main">
                                        <strong>{material.title}</strong>
                                        <em>{material.structuredSummary || material.bodyPreview || '点击查看详情'}</em>
                                    </span>
                                    <span className="arc-material-row-meta">
                                        <span>{material.businessLine || '通用'}</span>
                                        <span>{material.materialTypeLabel || '资料'}</span>
                                        <StatusBadge status={material.status} label={material.statusLabel} />
                                    </span>
                                </button>

                                {expanded && (
                                    <div className="arc-material-detail">
                                        {material.categoryLabels && material.categoryLabels.length > 0 && (
                                            <div className="arc-simple-reasons">
                                                {material.categoryLabels.map(label => <span key={label}>{label}</span>)}
                                            </div>
                                        )}
                                        <div className="arc-text-preview">
                                            <p>{material.bodyDetail || material.bodyPreview || '暂无内容预览'}</p>
                                        </div>
                                        {material.usageNotes && <div className="arc-simple-note">{material.usageNotes}</div>}
                                        <footer className="arc-approval-actions">
                                            {material.status === 'published' ? (
                                                <span className="arc-material-state-note">已发布资料只能查看，不支持在此直接修改；如需调整，请从“提交资料变更”发起新的草稿。</span>
                                            ) : (
                                                <>
                                                    <button
                                                        type="button"
                                                        className="arc-btn ghost"
                                                        disabled={!canPublish || !material.canApprove || savingKey === `approve-material-${material.ref}`}
                                                        onClick={() => onApprove(material)}
                                                    >
                                                        确认内容正确
                                                    </button>
                                                    <button
                                                        type="button"
                                                        className="arc-btn primary"
                                                        disabled={!canPublish || !material.canPublish || savingKey === `publish-material-${material.ref}`}
                                                        onClick={() => onPublish(material)}
                                                    >
                                                        发布生效
                                                    </button>
                                                </>
                                            )}
                                        </footer>
                                    </div>
                                )}
                            </article>
                        );
                    })}
                </div>
            )}
        </section>
    );
}

function RunsTab({ runs }: { runs: AutoReplyV3Run[] }) {
    if (runs.length === 0) {
        return <EmptyState title="暂无运行记录" text="AI 判断、转人工原因和处理结果会记录在这里。" />;
    }
    return (
        <div className="arc-data-list">
            {runs.map(run => (
                <article className="arc-entity-card arc-simple-card" key={run.id}>
                    <header className="arc-entity-header">
                        <div>
                            <div className="arc-card-title">{run.email?.subject || `邮件 ${run.emailId}`}</div>
                            <div className="arc-subtle">{formatTime(run.createdAt)}</div>
                        </div>
                        <StatusBadge status={run.decision} label={formatDecision(run.decision)} />
                    </header>
                    {run.reasonLabels && run.reasonLabels.length > 0 && (
                        <div className="arc-simple-reasons">
                            {run.reasonLabels.map(reason => <span key={reason}>{reason}</span>)}
                        </div>
                    )}
                    <div className="arc-text-preview">
                        <p>{run.generatedBody || run.error || formatDecision(run.decision) || '暂无详情'}</p>
                    </div>
                </article>
            ))}
        </div>
    );
}

function StatusBadge({ status, label }: { status?: string | null; label?: string }) {
    const normalized = String(status || '').toLowerCase();
    const tone = ['error', 'failed', 'rejected'].includes(normalized)
        ? 'danger'
        : ['pending', 'draft', 'sending'].includes(normalized)
            ? 'warn'
            : 'ok';
    return <span className={`arc-tag ${tone}`}>{label || formatStatus(status)}</span>;
}

function EmptyState({ title, text }: { title: string; text: string }) {
    return (
        <div className="auto-reply-empty-state">
            <FileText size={24} />
            <strong>{title}</strong>
            <span>{text}</span>
        </div>
    );
}

function formatStatus(status?: string | null) {
    const map: Record<string, string> = {
        pending: '待确认',
        sending: '发送中',
        error: '异常',
        draft: '待确认',
        approved: '已确认待生效',
        published: '已生效',
        rejected: '不采用',
        sent: '已发送',
    };
    return map[String(status || '').toLowerCase()] || status || '-';
}

function formatDecision(decision?: string | null) {
    const map: Record<string, string> = {
        draft: '生成待确认回复',
        approval_required: '需要人工确认',
        manual_required: '转人工',
        support_review_required: '需要支持组确认',
        operations_review_required: '需要运营确认',
        wait_for_dispute_query: '等待争议查询',
        sent: '已发送',
        rejected: '不采用',
        error: '异常',
    };
    return map[String(decision || '').toLowerCase()] || decision || '-';
}

function formatTime(value?: string | null) {
    if (!value) return '-';
    return value.replace('T', ' ').slice(0, 16);
}
