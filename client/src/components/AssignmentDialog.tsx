import { useEffect, useMemo, useRef } from 'react';
import {
    Check,
    Loader,
    UserMinus,
    UserRoundCheck,
    UsersRound,
    X,
} from 'lucide-react';

import type { Agent } from '../api/client';
import './AssignmentDialog.css';

interface AssignmentDialogProps {
    agents: Agent[];
    currentAssigneeId: number | null;
    currentAssigneeName?: string;
    loading: boolean;
    error: string | null;
    actionTarget: number | 'unassign' | null;
    onAssign: (agent: Agent) => void;
    onUnassign: () => void;
    onClose: () => void;
}

function getInitials(name: string, username: string) {
    const value = name.trim() || username.trim();
    return Array.from(value).slice(0, 1).join('').toUpperCase();
}

function formatGroupLabel(group: Agent['group']) {
    const name = String(group?.name || '').trim();
    if (group?.kind === 'support') {
        if (!name || name === '支持组') return '支持组';
        return `支持组 · ${name}`;
    }
    if (group?.kind === 'customer_service') {
        if (!name || name === '客服组') return '客服组';
        return `客服组 · ${name}`;
    }
    return name || '未分组';
}

export default function AssignmentDialog({
    agents,
    currentAssigneeId,
    currentAssigneeName,
    loading,
    error,
    actionTarget,
    onAssign,
    onUnassign,
    onClose,
}: AssignmentDialogProps) {
    const closeRef = useRef<HTMLButtonElement>(null);
    const isSubmitting = actionTarget !== null;
    const hasCurrentAssignee = currentAssigneeId !== null && currentAssigneeId !== undefined;
    const resolvedCurrentAssigneeName = currentAssigneeName?.trim()
        || (hasCurrentAssignee ? `负责人 #${currentAssigneeId}` : '');

    useEffect(() => {
        closeRef.current?.focus();
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape' && !isSubmitting) onClose();
        };
        document.addEventListener('keydown', handleKeyDown);
        return () => document.removeEventListener('keydown', handleKeyDown);
    }, [isSubmitting, onClose]);

    const sortedAgents = useMemo(() => [...agents].sort((left, right) => {
        const countDelta = left.todayAssignedCount - right.todayAssignedCount;
        if (countDelta !== 0) return countDelta;
        const nameDelta = left.displayName.localeCompare(right.displayName, 'zh-Hans-CN');
        if (nameDelta !== 0) return nameDelta;
        return left.id - right.id;
    }), [agents]);

    const todayTotal = useMemo(
        () => agents.reduce((total, agent) => total + agent.todayAssignedCount, 0),
        [agents],
    );

    return (
        <div
            className="assignment-dialog-overlay"
            onMouseDown={event => {
                if (event.target === event.currentTarget && !isSubmitting) onClose();
            }}
        >
            <section
                className="assignment-dialog"
                role="dialog"
                aria-modal="true"
                aria-labelledby="assignment-dialog-title"
            >
                <header className="assignment-dialog-header">
                    <div className="assignment-dialog-heading">
                        <span className="assignment-dialog-title-icon" aria-hidden="true">
                            <UsersRound size={18} />
                        </span>
                        <div>
                            <h2 id="assignment-dialog-title">指派邮件</h2>
                            <p>今日可指派人员工作量</p>
                        </div>
                    </div>
                    <button
                        ref={closeRef}
                        type="button"
                        className="assignment-dialog-close"
                        aria-label="关闭指派邮件弹窗"
                        title="关闭"
                        disabled={isSubmitting}
                        onClick={onClose}
                    >
                        <X size={18} />
                    </button>
                </header>

                <div className="assignment-dialog-summary" aria-label="今日指派概况">
                    <div>
                        <span>可指派人员</span>
                        <strong>{agents.length}</strong>
                        <small>人</small>
                    </div>
                    <span className="assignment-dialog-summary-divider" />
                    <div>
                        <span>候选人今日指派</span>
                        <strong>{todayTotal}</strong>
                        <small>件</small>
                    </div>
                    {hasCurrentAssignee && (
                        <div className="assignment-dialog-current-summary">
                            <UserRoundCheck size={15} />
                            <span>当前负责人</span>
                            <strong>{resolvedCurrentAssigneeName}</strong>
                        </div>
                    )}
                </div>

                {error && <div className="assignment-dialog-error" role="alert">{error}</div>}

                <div className="assignment-dialog-body">
                    {loading ? (
                        <div className="assignment-dialog-state" role="status">
                            <Loader size={20} className="spinning" />
                            <span>正在加载可指派人员...</span>
                        </div>
                    ) : sortedAgents.length > 0 ? (
                        <div className="assignment-dialog-grid" aria-label="可指派人员列表">
                            {sortedAgents.map(agent => {
                                const isCurrent = currentAssigneeId === agent.id;
                                const isTarget = actionTarget === agent.id;
                                const groupLabel = formatGroupLabel(agent.group);
                                return (
                                    <button
                                        type="button"
                                        key={agent.id}
                                        className={`assignment-agent${isCurrent ? ' is-current' : ''}${agent.group?.kind === 'support' ? ' is-support' : ''}`}
                                        aria-label={`${isCurrent ? '当前负责人' : '指派给'} ${agent.displayName}（${groupLabel}），今日已指派 ${agent.todayAssignedCount} 件`}
                                        disabled={isSubmitting || isCurrent}
                                        onClick={() => onAssign(agent)}
                                    >
                                        <span className="assignment-agent-avatar" aria-hidden="true">
                                            {getInitials(agent.displayName, agent.username)}
                                        </span>
                                        <span className="assignment-agent-identity">
                                            <strong title={agent.displayName}>{agent.displayName}</strong>
                                            {isCurrent && <em><Check size={12} />当前</em>}
                                            <i title={groupLabel}>{groupLabel}</i>
                                        </span>
                                        <span className="assignment-agent-count">
                                            <small>{isTarget ? '指派中' : '今日指派'}</small>
                                            {isTarget ? <Loader size={17} className="spinning" /> : <strong>{agent.todayAssignedCount}</strong>}
                                        </span>
                                    </button>
                                );
                            })}
                        </div>
                    ) : (
                        <div className="assignment-dialog-state">
                            <UsersRound size={22} />
                            <strong>暂无可指派人员</strong>
                            <span>请检查客服或支持组账号的权限及接单开关</span>
                        </div>
                    )}
                </div>

                {hasCurrentAssignee && (
                    <footer className="assignment-dialog-footer">
                        <span>当前由 {resolvedCurrentAssigneeName} 负责</span>
                        <button
                            type="button"
                            disabled={isSubmitting}
                            onClick={onUnassign}
                        >
                            {actionTarget === 'unassign'
                                ? <Loader size={15} className="spinning" />
                                : <UserMinus size={15} />}
                            取消当前指派
                        </button>
                    </footer>
                )}
            </section>
        </div>
    );
}
