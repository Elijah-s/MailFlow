import {groupKindLabel} from './groupLabels';
import { ChevronDown } from 'lucide-react';
import type { PersonnelGroup, PersonnelGroupPosition, UserInfo } from '../../api/client';
export type AccountModalMode = 'create' | 'edit' | 'reset' | 'merge';
export function AccountModal({
    mode,
    selectedUser,
    users,
    groups,
    form,
    setForm,
    targetUserId,
    setTargetUserId,
    error,
    submitting,
    canManageAdminRole,
    onClose,
    onSubmit,
}: {
    mode: AccountModalMode;
    selectedUser: UserInfo | null;
    users: UserInfo[];
    groups: PersonnelGroup[];
    form: { username: string; password: string; displayName: string; role: string; groupId: string; position: PersonnelGroupPosition };
    setForm: (next: { username: string; password: string; displayName: string; role: string; groupId: string; position: PersonnelGroupPosition }) => void;
    targetUserId: number | '';
    setTargetUserId: (value: number | '') => void;
    error: string;
    submitting: boolean;
    canManageAdminRole: boolean;
    onClose: () => void;
    onSubmit: (event: React.FormEvent) => void;
}) {
    const selectedGroup = groups.find(group => group.id === form.groupId);
    const showsMembershipFields = mode === 'create'
        || (mode === 'edit' && selectedUser?.role === 'superadmin');
    const fieldPrefix = `user-${mode}`;
    const title = {
        create: '添加用户',
        edit: '编辑用户',
        reset: '重置密码',
        merge: '合并账号',
    }[mode];

    return (
        <div className="modal-overlay" onClick={onClose}>
            <div className="modal-content" onClick={event => event.stopPropagation()}>
                <h3>{title}</h3>
                <form onSubmit={onSubmit}>
                    {mode === 'create' && (
                        <>
                            <div className="form-group">
                                <label htmlFor={`${fieldPrefix}-username`}>用户名 *</label>
                                <input id={`${fieldPrefix}-username`} value={form.username} onChange={event => setForm({ ...form, username: event.target.value })} required />
                            </div>
                            <div className="form-group">
                                <label htmlFor={`${fieldPrefix}-password`}>密码 * (至少6位)</label>
                                <input id={`${fieldPrefix}-password`} type="password" value={form.password} onChange={event => setForm({ ...form, password: event.target.value })} required minLength={6} />
                            </div>
                        </>
                    )}
                    {mode === 'edit' && (
                        <div className="form-group">
                            <label htmlFor={`${fieldPrefix}-username-readonly`}>用户名</label>
                            <input id={`${fieldPrefix}-username-readonly`} value={form.username} disabled />
                        </div>
                    )}
                    {(mode === 'create' || mode === 'edit') && (
                        <>
                            <div className="form-group">
                                <label htmlFor={`${fieldPrefix}-display-name`}>显示名称 *</label>
                                <input id={`${fieldPrefix}-display-name`} value={form.displayName} onChange={event => setForm({ ...form, displayName: event.target.value })} required />
                            </div>
                            <div className="form-group">
                                <label htmlFor={`${fieldPrefix}-role`}>账号类型</label>
                                <SelectWrap><select id={`${fieldPrefix}-role`} value={form.role} disabled={!canManageAdminRole} onChange={event => setForm({ ...form, role: event.target.value })}>
                                    <option value="agent">普通人员</option>
                                    <option value="superadmin">管理员</option>
                                </select></SelectWrap>
                            </div>
                        </>
                    )}
                    {showsMembershipFields && form.role !== 'superadmin' && (
                        <>
                            <div className="form-group">
                                <label htmlFor={`${fieldPrefix}-group`}>分组 *</label>
                                <SelectWrap><select id={`${fieldPrefix}-group`} value={form.groupId} onChange={event => setForm({ ...form, groupId: event.target.value })} required>
                                    <option value="">请选择分组</option>
                                    {groups.filter(group => group.isActive).map(group => (
                                        <option key={group.id} value={group.id}>{group.name} ({groupKindLabel(group.kind)})</option>
                                    ))}
                                </select></SelectWrap>
                            </div>
                            {selectedGroup?.kind === 'customer_service' && (
                                <div className="form-group">
                                    <label htmlFor={`${fieldPrefix}-position`}>客服职位</label>
                                    <SelectWrap><select id={`${fieldPrefix}-position`} value={form.position} onChange={event => setForm({ ...form, position: event.target.value as PersonnelGroupPosition })}>
                                        <option value="member">组员</option>
                                        <option value="leader">组长</option>
                                    </select></SelectWrap>
                                </div>
                            )}
                        </>
                    )}
                    {mode === 'reset' && (
                        <div className="form-group">
                            <label htmlFor={`${fieldPrefix}-new-password`}>新密码 * (至少6位)</label>
                            <input id={`${fieldPrefix}-new-password`} type="password" value={form.password} onChange={event => setForm({ ...form, password: event.target.value })} required minLength={6} />
                        </div>
                    )}
                    {mode === 'merge' && selectedUser && (
                        <div className="merge-info">
                            <p>源账号：{selectedUser.displayName}（工号 {selectedUser.employeeId || '-'}）</p>
                            <div className="form-group">
                                <label htmlFor={`${fieldPrefix}-target-user`}>目标账号 *</label>
                                <SelectWrap><select id={`${fieldPrefix}-target-user`} value={targetUserId} onChange={event => setTargetUserId(event.target.value ? Number(event.target.value) : '')} required>
                                    <option value="">请选择目标账号</option>
                                    {users.filter(user => user.id !== selectedUser.id && !user.employeeId && user.isActive !== false).map(user => (
                                        <option key={user.id} value={user.id}>{user.displayName} ({user.username})</option>
                                    ))}
                                </select></SelectWrap>
                            </div>
                        </div>
                    )}
                    {error && <div className="error-message">{error}</div>}
                    <div className="modal-actions">
                        <button type="button" className="btn-secondary" onClick={onClose}>取消</button>
                        <button type="submit" className="btn-primary" disabled={submitting}>{submitting ? '处理中...' : '确定'}</button>
                    </div>
                </form>
            </div>
        </div>
    );
}

export function SelectWrap({ children }: { children: React.ReactNode }) {
    return (
        <span className="select-wrap">
            {children}
            <ChevronDown size={14} aria-hidden="true" />
        </span>
    );
}
