import { History } from 'lucide-react';
import type { PersonnelAuthorizationAuditLog, PersonnelGroup, UserInfo } from '../../api/client';
import { auditActionLabel } from '../personnelPermissionPresentation';
const AUDIT_ACTION_USER_TARGETS = new Set([
    'personnel.membership.move',
    'personnel.additional_support_access.grant',
    'personnel.additional_support_access.revoke',
    'personnel.email_assignment.enable',
    'personnel.email_assignment.disable',
    'personnel.account.create',
    'personnel.account.update',
    'personnel.account.disable',
    'personnel.account.merge',
    'personnel.permission.override',
]);


export function AuthorizationAudit({auditLogs,users,groups}:{auditLogs:PersonnelAuthorizationAuditLog[];users:UserInfo[];groups:PersonnelGroup[]}) {
    const auditTargetLabel = (log: PersonnelAuthorizationAuditLog) => {
        if (log.resourceId == null) return '';
        if (AUDIT_ACTION_USER_TARGETS.has(log.action)) {
            return users.find(user => user.id === log.resourceId)?.displayName || `用户 ${log.resourceId}`;
        }
        return groups.find(group => group.id === String(log.resourceId))?.name || '';
    };

    return (
        <section className="user-section">
            <div className="section-toolbar">
                <strong>权限变更记录</strong>
                <span>最近 {auditLogs.length} 条</span>
            </div>
            {auditLogs.length === 0 ? (
                <div className="people-empty">暂无变更记录</div>
            ) : (
                <ol className="audit-timeline">
                    {auditLogs.map(log => {
                        const target = auditTargetLabel(log);
                        return (
                            <li key={log.id} className={log.success ? '' : 'failed'}>
                                <History size={14} aria-hidden="true" />
                                <div>
                                    <strong>{log.username || log.actorUserId || '-'} · {auditActionLabel(log.action)}</strong>
                                    <span>
                                        {new Date(log.createdAt).toLocaleString('zh-CN')}
                                        {target ? ` · 对象：${target}` : ''}
                                        {log.success ? '' : ' · 失败'}
                                    </span>
                                </div>
                            </li>
                        );
                    })}
                </ol>
            )}
        </section>
    );
}
