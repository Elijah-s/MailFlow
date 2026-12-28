import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { EmailPatch } from '../../api/types/mail';
import { api, type Agent, type Email } from '../../api/client';
import { isAbortError } from './helpers';
import type { Category } from './types';

const STATUS_OPTIONS: Record<string, string> = {
    'replied_closed': '回复-完结',
    'replied_followup': '回复-跟进',
    'pending_verification': '等待核实',
    'on_hold': '挂起',
    'open': '待处理',
};

const mutationFields = {
    status: ['handlingStatus', 'isReplied', 'status'],
    category: ['category'],
    move: ['folder'],
    close: ['status', 'handlingStatus', 'isReplied', 'folder', 'category'],
    read: ['isRead'],
    assign: ['assignedTo', 'status', 'assignee'],
} as const satisfies Record<string, readonly (keyof EmailPatch)[]>;

type ActionKind = keyof typeof mutationFields | 'notes' | 'copy' | 'submit';
type WorkflowFields = Pick<Email, 'category' | 'handlingStatus' | 'folder'>;

// The queue outlives the detail view. Only fields changed during this queue
// override the displayed values, even if React hasn't rendered a commit yet.
const tails = new Map<number, Promise<void>>();
const pendingFields = new Map<number, { displayed: WorkflowFields; committed: Partial<WorkflowFields> }>();

export function waitForPendingEmailMutations(id: number) {
    return tails.get(id);
}

// The server resolves the shared customer for outgoing replies. Until then,
// different email IDs may refer to the same note, so serialize only note saves.
let senderNoteTail: Promise<void> | null = null;

export function waitForPendingSenderNoteSaves() {
    return senderNoteTail;
}

export function enqueueSenderNoteSave(save: () => Promise<void>) {
    const task = senderNoteTail ? senderNoteTail.then(save) : save();
    const tail = task.catch(() => {});
    senderNoteTail = tail;
    return task.finally(() => {
        if (senderNoteTail === tail) senderNoteTail = null;
    });
}

function enqueue(email: Email, write: (fields: WorkflowFields) => Promise<void>) {
    const { id, category, handlingStatus, folder } = email;
    const previous = tails.get(id);
    const fields = pendingFields.get(id) ?? { displayed: { category, handlingStatus, folder }, committed: {} };
    pendingFields.set(id, fields);
    const run = () => write({ ...fields.displayed, ...fields.committed });
    const task = previous ? previous.then(run) : run();
    // The caller handles failures. A rejected write must not block the next one.
    const tail = task.catch(() => {});
    tails.set(id, tail);
    return task.finally(() => {
        if (tails.get(id) === tail) {
            tails.delete(id);
            pendingFields.delete(id);
        }
    });
}

function submitError({ category, handlingStatus }: WorkflowFields) {
    if (!category && !handlingStatus) return '请先选择问题类型和处理状态';
    if (!category) return '请先选择问题类型';
    if (!handlingStatus) return '请先选择处理状态';
}

function duplicateError({ category, handlingStatus }: WorkflowFields) {
    if (!category || category === 'duplicate' || category === 'spam') return '重复邮件请先选择真实问题类型';
    if (handlingStatus !== 'replied_closed') return '重复邮件请先选择处理状态“回复-完结”';
}

interface UseMailDetailActionsOptions {
    email: Email | null;
    setEmail: Dispatch<SetStateAction<Email | null>>;
    emailId: string | null;
    onEmailPatched?: (patch: EmailPatch) => void;
    categories: Category[];
    onUpdate?: () => void;
}

export function useMailDetailActions({
    email,
    setEmail,
    emailId,
    onEmailPatched,
    categories,
    onUpdate,
}: UseMailDetailActionsOptions) {
    const [showAssignModal, setShowAssignModal] = useState(false);
    const [agents, setAgents] = useState<Agent[]>([]);
    const [assignLoading, setAssignLoading] = useState(false);
    const [assignError, setAssignError] = useState<string | null>(null);
    const [assignmentAction, setAssignmentAction] = useState<number | 'unassign' | null>(null);
    const [showMoreMenu, setShowMoreMenu] = useState(false);
    const [showSubmitConfirm, setShowSubmitConfirm] = useState(false);
    const [submitLoading, setSubmitLoading] = useState(false);
    const [actionLoading, setActionLoading] = useState<null | 'spam' | 'duplicate' | 'move' | 'submit'>(null);
    const [actionFeedback, setActionFeedback] = useState<null | { type: 'success' | 'info' | 'error'; message: string }>(null);
    const moreMenuRef = useRef<HTMLDivElement | null>(null);

    const selectionGenRef = useRef(0);
    const activeEmailIdRef = useRef(emailId);
    const sequence = useRef(0);
    const latest = useRef(new Map<string, number>());
    const loadingOwner = useRef(0);
    useLayoutEffect(() => {
        if (!email || String(email.id) !== emailId) return;
        const fields = pendingFields.get(email.id);
        if (fields) fields.displayed = { category: email.category, handlingStatus: email.handlingStatus, folder: email.folder };
    }, [email, emailId]);

    useLayoutEffect(() => {
        const generation = ++selectionGenRef.current;
        activeEmailIdRef.current = emailId;
        setShowAssignModal(false);
        setAgents([]);
        setAssignLoading(false);
        setAssignError(null);
        setAssignmentAction(null);
        setShowMoreMenu(false);
        setShowSubmitConfirm(false);
        setSubmitLoading(false);
        setActionLoading(null);
        setActionFeedback(null);
        return () => {
            activeEmailIdRef.current = null;
            selectionGenRef.current = generation + 1;
        };
    }, [emailId]);

    const beginAction = (kind: ActionKind, loading?: NonNullable<typeof actionLoading>) => {
        const generation = selectionGenRef.current;
        const id = email?.id;
        const workflow = kind === 'status' || kind === 'category' || kind === 'move' || kind === 'close';
        const key = id + ':' + (workflow ? 'workflow' : kind);
        const request = ++sequence.current;
        latest.current.set(key, request);
        if (loading) {
            loadingOwner.current = request;
            setActionLoading(loading);
        }
        const selected = () => generation === selectionGenRef.current && activeEmailIdRef.current === String(id);
        const current = () => selected() && latest.current.get(key) === request;
        return {
            current,
            run(write: (fields: WorkflowFields) => Promise<void>) {
                if (!email) throw new Error('未选择邮件');
                return enqueue(email, write);
            },
            apply(result: EmailPatch) {
                if (!id || result.id !== id || kind === 'notes' || kind === 'copy' || kind === 'submit') return;
                // Committed data belongs to the email. Feedback belongs to the original selection.
                const patch: EmailPatch = { id, ...Object.fromEntries(mutationFields[kind]
                    .filter(field => result[field] !== undefined).map(field => [field, result[field]])) };
                const fields = pendingFields.get(id)?.committed;
                if (fields && patch.category !== undefined) fields.category = patch.category;
                if (fields && patch.handlingStatus !== undefined) fields.handlingStatus = patch.handlingStatus;
                if (fields && patch.folder !== undefined) fields.folder = patch.folder;
                if (activeEmailIdRef.current === String(id)) {
                    setEmail(prev => prev?.id === id ? { ...prev, ...patch } : prev);
                }
                if (onEmailPatched) onEmailPatched(patch);
                else onUpdate?.();
            },
            refresh() { onUpdate?.(); },
            fail(message: string) {
                if (current()) setActionFeedback({ type: 'error', message });
            },
            finish() {
                if (selected() && loadingOwner.current === request) setActionLoading(null);
                if (latest.current.get(key) === request) latest.current.delete(key);
            },
        };
    };

    const getCategoryName = (name: string | null) => {
        if (!name) return '未设置';
        const category = categories.find(c => c.name === name);
        return category ? category.displayName : name;
    };

    const getStatusName = (status: string | null) => {
        if (!status) return '未设置';
        return STATUS_OPTIONS[status] || status;
    };

    useEffect(() => {
        if (!actionFeedback) return;
        const generation = selectionGenRef.current;
        const timer = window.setTimeout(() => {
            if (selectionGenRef.current === generation) setActionFeedback(prev => prev === actionFeedback ? null : prev);
        }, 2600);
        return () => window.clearTimeout(timer);
    }, [actionFeedback]);

    useEffect(() => {
        const handleClickOutside = (event: MouseEvent) => {
            if (!moreMenuRef.current) return;
            if (!moreMenuRef.current.contains(event.target as Node)) {
                setShowMoreMenu(false);
            }
        };

        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, []);

    useEffect(() => {
        if (!showAssignModal) return;
        const controller = new AbortController();
        const loadAgents = async () => {
            setAgents([]);
            setAssignLoading(true);
            setAssignError(null);
            try {
                const list = await api.getAgents({ signal: controller.signal });
                if (!controller.signal.aborted) setAgents(list);
            } catch (err) {
                if (controller.signal.aborted || isAbortError(err)) return;
                console.error('Failed to load agents:', err);
                setAssignError('加载可指派人员失败，请稍后重试');
            } finally {
                if (!controller.signal.aborted) setAssignLoading(false);
            }
        };
        void loadAgents();
        return () => {
            controller.abort();
        };
    }, [showAssignModal]);

    const updateField = async (
        kind: 'status' | 'category' | 'read' | 'move', updates: Partial<Email>, failure: string,
    ) => {
        if (!email) return;
        const action = beginAction(kind, kind === 'move' ? 'move' : undefined);
        await action.run(async () => {
            // A dependent action may use this field only once the server confirms it.
            const fields = pendingFields.get(email.id)?.committed;
            if (fields && kind === 'category') fields.category = null;
            if (fields && kind === 'status') fields.handlingStatus = null;
            try {
                const result = await api.updateEmail(email.id, updates);
                action.apply(result);
                if (kind === 'move' && action.current()) {
                    setActionFeedback({ type: 'success', message: result.folder === 'INBOX' ? '已移动到收件箱' : '已移动到垃圾邮件' });
                }
            } catch {
                // Publish the failure before the next queued action validates its inputs.
                action.fail(failure);
            }
        }).finally(action.finish);
    };

    const handleStatusChange = (value: string) => updateField('status', { handlingStatus: value as Email['handlingStatus'] },
        '处理状态保存失败，请重试');
    const handleCategoryChange = (category: string) => updateField('category', { category }, '问题类型保存失败，请重试');
    const handleMarkRead = (isRead: boolean) => updateField('read', { isRead }, '已读状态更新失败，请重试');
    const handleMoveFolder = () => updateField('move', { folder: email?.folder === 'INBOX' ? '垃圾邮件' : 'INBOX' }, '移动失败，请重试');

    const copyEmailToClipboard = async (value: string, label: string) => {
        const emailValue = value.trim();
        if (!emailValue) return;
        const action = beginAction('copy');
        try {
            await navigator.clipboard.writeText(emailValue);
            if (action.current()) setActionFeedback({ type: 'success', message: `已复制${label}邮箱` });
        } catch {
            action.fail('复制邮箱失败');
        } finally {
            action.finish();
        }
    };

    const validateSubmit = (fields: WorkflowFields, current = true) => {
        const message = submitError(fields);
        if (!message) return true;
        if (current) {
            setShowSubmitConfirm(false);
            setActionFeedback({ type: 'error', message });
        }
        return false;
    };

    const handleSubmitToTicket = async () => {
        if (!email || (!tails.has(email.id) && !validateSubmit(email))) return;
        setSubmitLoading(true);
        const action = beginAction('submit', 'submit');
        try {
            const token = localStorage.getItem('token');
            await action.run(async fields => {
                if (!validateSubmit(fields, action.current())) return;
                const response = await fetch(`/api/emails/${email.id}/sync-to-tickets`, {
                    method: 'POST',
                    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
                    body: JSON.stringify({ category: fields.category, status: fields.handlingStatus }),
                });
                if (!response.ok) throw new Error('同步失败');
                action.refresh();
                if (!action.current()) return;
                setShowSubmitConfirm(false);
                setActionFeedback({ type: 'success', message: '已成功同步到工单系统' });
            });
        } catch {
            action.fail('同步失败，请重试');
        } finally {
            if (action.current()) setSubmitLoading(false);
            action.finish();
        }
    };

    const handleOpenSubmitConfirm = async () => {
        if (!email || submitLoading) return;
        if (!tails.has(email.id)) {
            if (validateSubmit(email)) setShowSubmitConfirm(true);
            return;
        }
        const action = beginAction('submit');
        try {
            await action.run(async fields => {
                if (action.current() && validateSubmit(fields)) setShowSubmitConfirm(true);
            });
        } finally {
            action.finish();
        }
    };

    const handleMarkAllRead = async () => {
        if (!email) return;
        const action = beginAction('read');
        try {
            const { id, accountId } = email;
            await action.run(async fields => {
                await api.markAllAsRead(fields.folder, accountId);
                action.apply({ id, isRead: true });
                if (onEmailPatched) action.refresh();
            });
        } catch {
            action.fail('批量更新失败，请重试');
        } finally {
            action.finish();
        }
    };
    // Quick close: one-click close without modal (for spam/duplicate emails)
    const handleQuickClose = async (quickCloseType: 'spam' | 'duplicate') => {
        if (!email) return;
        const targetEmailId = email.id;

        if (quickCloseType === 'duplicate' && !tails.has(targetEmailId)) {
            const message = duplicateError(email);
            if (message) {
                setActionFeedback({ type: 'error', message });
                return;
            }
        }

        const action = beginAction('close', quickCloseType);
        try {
            setShowMoreMenu(false);
            await action.run(async fields => {
                const message = quickCloseType === 'duplicate' && duplicateError(fields);
                if (message) return action.fail(message);
                const result = await api.closeEmail(targetEmailId, quickCloseType === 'spam'
                    ? { reason: 'no_reply', category: 'spam' }
                    : { reason: 'duplicate', category: fields.category!, handlingStatus: 'replied_closed' });
                action.apply(result.email);
                if (!action.current()) return;
                setActionFeedback({
                    type: 'success',
                    message: quickCloseType === 'spam'
                        ? '已标记为垃圾邮件，并自动填充问题类型与处理状态'
                        : '已按重复邮件完成结案，并保留当前问题类型',
                });
            });
        } catch (err) {
            action.fail(err instanceof Error ? err.message : '快速结案失败');
        } finally {
            action.finish();
        }
    };

    const assign = async (agentId: number | null) => {
        if (!email) return;
        const action = beginAction('assign');
        setAssignmentAction(agentId ?? 'unassign');
        setAssignError(null);
        try {
            await action.run(async () => {
                action.apply(await api.assignEmail(email.id, agentId));
            });
            if (action.current()) setShowAssignModal(false);
        } catch (err) {
            if (!action.current()) return;
            const apiErr = err as Error & { code?: string };
            const message = apiErr instanceof Error ? apiErr.message : '指派更新失败，请重试';
            setAssignError(message);
            action.fail(message);
            if (apiErr?.code === 'INVALID_ASSIGNEE') {
                setAssignLoading(true);
                try {
                    const refreshed = await api.getAgents();
                    if (action.current()) setAgents(refreshed);
                } catch (refreshError) {
                    if (!isAbortError(refreshError)) console.error('Failed to refresh agents:', refreshError);
                } finally {
                    if (action.current()) setAssignLoading(false);
                }
            }
        } finally {
            if (action.current()) setAssignmentAction(null);
            action.finish();
        }
    };
    const handleAssign = (agent: Agent) => assign(agent.id);
    const handleUnassign = () => assign(null);

    return {
        beginAction,
        showAssignModal,
        setShowAssignModal,
        agents,
        assignLoading,
        assignError,
        assignmentAction,
        showMoreMenu,
        setShowMoreMenu,
        moreMenuRef,
        showSubmitConfirm,
        setShowSubmitConfirm,
        submitLoading,
        actionLoading,
        actionFeedback,
        setActionFeedback,
        getCategoryName,
        getStatusName,
        handleStatusChange,
        handleCategoryChange,
        copyEmailToClipboard,
        handleSubmitToTicket,
        handleOpenSubmitConfirm,
        handleMarkRead,
        handleMoveFolder,
        handleMarkAllRead,
        handleQuickClose,
        handleAssign,
        handleUnassign,
    };
}
