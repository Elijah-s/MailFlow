import { useState, useEffect } from 'react';
import { Plus, Edit2, Trash2, Key, UserCircle, GitMerge } from 'lucide-react';
import { api, type UserInfo } from '../api/client';
import './UserManagement.css';

export default function UserManagement() {
    const [users, setUsers] = useState<UserInfo[]>([]);
    const [canManage, setCanManage] = useState(false);  // 权限控制
    const [loading, setLoading] = useState(true);
    const [showModal, setShowModal] = useState(false);
    const [modalMode, setModalMode] = useState<'create' | 'edit' | 'reset' | 'merge'>('create');
    const [selectedUser, setSelectedUser] = useState<UserInfo | null>(null);
    const [targetUserId, setTargetUserId] = useState<number | ''>('');
    const [merging, setMerging] = useState(false);
    const [error, setError] = useState('');

    const [formData, setFormData] = useState({
        username: '',
        password: '',
        displayName: '',
        department: 'agent'  // 默认客服组
    });

    useEffect(() => {
        loadUsers();
    }, []);

    const loadUsers = async () => {
        try {
            setLoading(true);
            const data = await api.getUsers();
            setUsers(data.users);
            setCanManage(data.permissions.canManage);
        } catch (err) {
            console.error('Failed to load users:', err);
            setError('加载用户列表失败');
        } finally {
            setLoading(false);
        }
    };

    const handleCreate = () => {
        setModalMode('create');
        setSelectedUser(null);
        setFormData({ username: '', password: '', displayName: '', department: 'agent' });
        setError('');
        setShowModal(true);
    };

    const handleEdit = (user: UserInfo) => {
        setModalMode('edit');
        setSelectedUser(user);
        setFormData({
            username: user.username,
            password: '',
            displayName: user.displayName,
            department: user.role === 'superadmin' ? 'superadmin' : (user.department || 'agent')
        });
        setError('');
        setShowModal(true);
    };

    const handleResetPassword = (user: UserInfo) => {
        setModalMode('reset');
        setSelectedUser(user);
        setFormData({ username: '', password: '', displayName: '', department: 'agent' });
        setError('');
        setShowModal(true);
    };

    const handleDelete = async (user: UserInfo) => {
        if (!confirm(`确定要删除用户 "${user.displayName}" 吗？`)) return;

        try {
            await api.deleteUser(user.id);
            await loadUsers();
        } catch (err: unknown) {
            alert(err instanceof Error ? err.message : '删除失败');
        }
    };

    // 合并账号（外部身份账号合并到已有账号）
    const handleMerge = (user: UserInfo) => {
        setModalMode('merge');
        setSelectedUser(user);
        setTargetUserId('');
        setError('');
        setShowModal(true);
    };

    const handleMergeSubmit = async () => {
        if (!selectedUser || !targetUserId) {
            setError('请选择目标账号');
            return;
        }

        const targetUser = users.find(u => u.id === targetUserId);
        if (!confirm(`确定要将 "${selectedUser.displayName}" 合并到 "${targetUser?.displayName}" 吗？\n\n合并后：\n- 外部编号将迁移到目标账号\n- 相关数据将迁移\n- 源账号将被删除`)) {
            return;
        }

        try {
            setMerging(true);
            const result = await api.mergeUsers(selectedUser.id, Number(targetUserId));
            alert(result.message);
            setShowModal(false);
            await loadUsers();
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : '合并失败');
        } finally {
            setMerging(false);
        }
    };

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        setError('');

        try {
            if (modalMode === 'create') {
                if (!formData.username || !formData.password || !formData.displayName) {
                    setError('请填写所有必填项');
                    return;
                }
                const isSuperadmin = formData.department === 'superadmin';
                await api.createUser({
                    username: formData.username,
                    password: formData.password,
                    displayName: formData.displayName,
                    department: formData.department, // 直接发送 department
                    role: isSuperadmin ? 'superadmin' : 'agent'
                } as Parameters<typeof api.createUser>[0]);
            } else if (modalMode === 'edit' && selectedUser) {
                const isSuperadmin = formData.department === 'superadmin';
                await api.updateUser(selectedUser.id, {
                    displayName: formData.displayName,
                    department: formData.department, // 直接发送 department，确保更新
                    role: isSuperadmin ? 'superadmin' : 'agent'
                });
            } else if (modalMode === 'reset' && selectedUser) {
                if (!formData.password || formData.password.length < 6) {
                    setError('新密码长度至少6位');
                    return;
                }
                await api.resetUserPassword(selectedUser.id, formData.password);
            }

            setShowModal(false);
            await loadUsers();
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : '操作失败');
        }
    };

    if (loading) {
        return (
            <div className="user-management">
                <div className="loading-state">加载中...</div>
            </div>
        );
    }

    return (
        <div className="user-management">
            <div className="user-management-header">
                <h2>人员管理</h2>
                {canManage && (
                    <button className="btn-primary" onClick={handleCreate}>
                        <Plus size={16} />
                        添加用户
                    </button>
                )}
            </div>

            <div className="user-table-container">
                <table className="user-table">
                    <thead>
                        <tr>
                            <th>用户名</th>
                            <th>显示名称</th>
                            <th>角色</th>
                            <th>创建时间</th>
                            <th>操作</th>
                        </tr>
                    </thead>
                    <tbody>
                        {users.map(user => (
                            <tr key={user.id}>
                                <td>
                                    <div className="user-cell">
                                        <UserCircle size={20} />
                                        {user.username}
                                    </div>
                                </td>
                                <td>{user.displayName}</td>
                                <td>
                                    {user.role === 'superadmin' ? (
                                        <span className="department-badge superadmin">管理员</span>
                                    ) : (
                                        <span className={`department-badge ${user.department || 'agent'}`}>
                                            {user.department === 'operations' ? '运营组' :
                                                user.department === 'support' ? '支持组' : '客服组'}
                                        </span>
                                    )}
                                </td>
                                <td>{user.createdAt ? new Date(user.createdAt).toLocaleDateString('zh-CN') : '-'}</td>
                                <td>
                                    {canManage ? (
                                        <div className="action-buttons">
                                            <button
                                                className="btn-icon-small"
                                                onClick={() => handleEdit(user)}
                                                title="编辑"
                                            >
                                                <Edit2 size={14} />
                                            </button>
                                            <button
                                                className="btn-icon-small"
                                                onClick={() => handleResetPassword(user)}
                                                title="重置密码"
                                            >
                                                <Key size={14} />
                                            </button>
                                            <button
                                                className="btn-icon-small danger"
                                                onClick={() => handleDelete(user)}
                                                title="删除"
                                            >
                                                <Trash2 size={14} />
                                            </button>
                                            {/* 外部身份账号显示合并按钮 */}
                                            {user.employeeId && (
                                                <button
                                                    className="btn-icon-small merge"
                                                    onClick={() => handleMerge(user)}
                                                    title="合并到其他账号"
                                                >
                                                    <GitMerge size={14} />
                                                </button>
                                            )}
                                        </div>
                                    ) : (
                                        <span className="text-muted">-</span>
                                    )}
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>

                {users.length === 0 && (
                    <div className="empty-state">
                        <p>暂无用户</p>
                    </div>
                )}
            </div>

            {/* Modal */}
            {showModal && (
                <div className="modal-overlay" onClick={() => setShowModal(false)}>
                    <div className="modal-content" onClick={(e) => e.stopPropagation()}>
                        <h3>
                            {modalMode === 'create' && '添加用户'}
                            {modalMode === 'edit' && '编辑用户'}
                            {modalMode === 'reset' && '重置密码'}
                            {modalMode === 'merge' && '合并账号'}
                        </h3>

                        <form onSubmit={handleSubmit}>
                            {modalMode === 'create' && (
                                <>
                                    <div className="form-group">
                                        <label>用户名 *</label>
                                        <input
                                            type="text"
                                            value={formData.username}
                                            onChange={(e) => setFormData({ ...formData, username: e.target.value })}
                                            required
                                        />
                                    </div>
                                    <div className="form-group">
                                        <label>密码 * (至少6位)</label>
                                        <input
                                            type="password"
                                            value={formData.password}
                                            onChange={(e) => setFormData({ ...formData, password: e.target.value })}
                                            required
                                            minLength={6}
                                        />
                                    </div>
                                </>
                            )}

                            {modalMode === 'edit' && (
                                <div className="form-group">
                                    <label>用户名</label>
                                    <input type="text" value={formData.username} disabled />
                                </div>
                            )}

                            {(modalMode === 'create' || modalMode === 'edit') && (
                                <>
                                    <div className="form-group">
                                        <label>显示名称 *</label>
                                        <input
                                            type="text"
                                            value={formData.displayName}
                                            onChange={(e) => setFormData({ ...formData, displayName: e.target.value })}
                                            required
                                        />
                                    </div>
                                    <div className="form-group">
                                        <label>组别 *</label>
                                        <select
                                            value={formData.department}
                                            onChange={(e) => setFormData({ ...formData, department: e.target.value })}
                                        >
                                            <option value="agent">客服组</option>
                                            <option value="operations">运营组</option>
                                            <option value="support">支持组</option>
                                            <option value="superadmin">管理员</option>
                                        </select>
                                    </div>
                                </>
                            )}

                            {modalMode === 'reset' && (
                                <div className="form-group">
                                    <label>新密码 * (至少6位)</label>
                                    <input
                                        type="password"
                                        value={formData.password}
                                        onChange={(e) => setFormData({ ...formData, password: e.target.value })}
                                        required
                                        minLength={6}
                                        placeholder="请输入新密码"
                                    />
                                </div>
                            )}

                            {modalMode === 'merge' && selectedUser && (
                                <div className="merge-info">
                                    <div className="merge-source">
                                        <label>源账号（外部身份新建）</label>
                                        <div className="user-display">
                                            <UserCircle size={20} />
                                            <span>{selectedUser.displayName}</span>
                                            <span className="employee-id">外部编号: {selectedUser.employeeId}</span>
                                        </div>
                                    </div>
                                    <div className="merge-arrow">→</div>
                                    <div className="form-group">
                                        <label>目标账号（合并到）*</label>
                                        <select
                                            value={targetUserId}
                                            onChange={(e) => setTargetUserId(e.target.value ? Number(e.target.value) : '')}
                                            required
                                        >
                                            <option value="">请选择目标账号</option>
                                            {users
                                                .filter(u => u.id !== selectedUser.id && !u.employeeId)
                                                .map(u => (
                                                    <option key={u.id} value={u.id}>
                                                        {u.displayName} ({u.username})
                                                    </option>
                                                ))}
                                        </select>
                                    </div>
                                    <p className="merge-warning">
                                        注意：合并后源账号将被删除，外部编号和数据将迁移到目标账号
                                    </p>
                                </div>
                            )}

                            {error && <div className="error-message">{error}</div>}

                            <div className="modal-actions">
                                <button type="button" className="btn-secondary" onClick={() => setShowModal(false)}>
                                    取消
                                </button>
                                {modalMode === 'merge' ? (
                                    <button
                                        type="button"
                                        className="btn-primary"
                                        onClick={handleMergeSubmit}
                                        disabled={merging || !targetUserId}
                                    >
                                        {merging ? '合并中...' : '确认合并'}
                                    </button>
                                ) : (
                                    <button type="submit" className="btn-primary">
                                        确定
                                    </button>
                                )}
                            </div>
                        </form>
                    </div>
                </div>
            )}
        </div>
    );
}
