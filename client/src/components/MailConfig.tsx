import { useState, useEffect } from 'react';
import { Plus, Edit2, Trash2, RefreshCw, CheckCircle, XCircle, Loader } from 'lucide-react';
import AnnouncementConfig from './AnnouncementConfig';
import { suggestExternalCodeFromEmail } from '../utils/apiInfoContext';
import './MailConfig.css';

interface MailAccount {
    id: number;
    email: string;
    imapHost: string;
    imapPort: number;
    smtpHost: string;
    smtpPort: number;
    username: string;
    isActive: boolean;
    externalCode: string;
    externalCodeLocked?: boolean;
    externalCodeLegacy?: boolean;
}

interface MailConfigProps {
    onAccountsChange?: () => void;
}

export default function MailConfig({ onAccountsChange }: MailConfigProps) {
    const [accounts, setAccounts] = useState<MailAccount[]>([]);
    const [loading, setLoading] = useState(true);
    const [showAddModal, setShowAddModal] = useState(false);
    const [editingAccount, setEditingAccount] = useState<MailAccount | null>(null);
    const [syncing, setSyncing] = useState<number | null>(null);

    useEffect(() => {
        loadAccounts();
    }, []);

    const loadAccounts = async () => {
        try {
            setLoading(true);
            const token = localStorage.getItem('token');
            const response = await fetch('/api/accounts', {
                headers: {
                    'Authorization': `Bearer ${token}`,
                },
            });
            if (response.ok) {
                const data = await response.json();
                setAccounts(data);
            }
        } catch (error) {
            console.error('Failed to load accounts:', error);
        } finally {
            setLoading(false);
        }
    };

    const handleAddAccount = () => {
        setEditingAccount({
            id: 0,
            email: '',
            imapHost: '',
            imapPort: 993,
            smtpHost: '',
            smtpPort: 465,
            username: '',
            isActive: true,
            externalCode: '',
        });
        setShowAddModal(true);
    };

    const handleEditAccount = (account: MailAccount) => {
        setEditingAccount({ ...account });
        setShowAddModal(true);
    };

    const handleDeleteAccount = async (id: number) => {
        if (!confirm('确定要删除这个邮箱账号吗？')) return;

        try {
            const token = localStorage.getItem('token');
            const response = await fetch(`/api/accounts/${id}`, {
                method: 'DELETE',
                headers: {
                    'Authorization': `Bearer ${token}`,
                },
            });

            if (response.ok) {
                await loadAccounts();
            }
        } catch (error) {
            console.error('Failed to delete account:', error);
        }
    };

    const handleSyncAccount = async (id: number) => {
        try {
            setSyncing(id);
            const token = localStorage.getItem('token');
            const response = await fetch('/api/sync', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`,
                },
                body: JSON.stringify({ accountId: id }),
            });

            if (response.ok) {
                alert('同步已开始，请稍后查看邮件列表');
            }
        } catch (error) {
            console.error('Failed to sync account:', error);
            alert('同步失败，请检查邮箱配置');
        } finally {
            setTimeout(() => setSyncing(null), 2000);
        }
    };

    const handleSyncAll = async () => {
        try {
            setSyncing(-1);
            const token = localStorage.getItem('token');
            const response = await fetch('/api/sync', {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${token}`,
                },
            });

            if (response.ok) {
                alert('全部同步已开始，请稍后查看邮件列表');
            }
        } catch (error) {
            console.error('Failed to sync all:', error);
            alert('同步失败');
        } finally {
            setTimeout(() => setSyncing(null), 2000);
        }
    };

    if (loading) {
        return (
            <div className="mail-config-container">
                <div className="loading-state">
                    <Loader size={32} className="spinning" />
                    <p>加载中...</p>
                </div>
            </div>
        );
    }

    return (
        <div className="system-config-container">
            <div className="config-two-columns">
                {/* 左栏：邮箱配置 */}
                <div className="config-column">
                    <div className="config-header">
                        <h2>📧 邮箱配置</h2>
                        <p className="config-description">
                            管理邮箱账号，配置 IMAP/SMTP 服务器信息
                        </p>
                    </div>

                    <div className="config-actions">
                        <button className="btn-add-account" onClick={handleAddAccount}>
                            <Plus size={16} />
                            添加邮箱
                        </button>
                        <button
                            className="btn-sync-all"
                            onClick={handleSyncAll}
                            disabled={syncing !== null}
                        >
                            <RefreshCw size={16} className={syncing === -1 ? 'spinning' : ''} />
                            {syncing === -1 ? '同步中...' : '同步全部'}
                        </button>
                    </div>

                    <div className="accounts-list">
                        {accounts.length === 0 ? (
                            <div className="empty-accounts">
                                <p>暂无邮箱账号，点击"添加邮箱"开始配置</p>
                            </div>
                        ) : (
                            accounts.map(account => (
                                <div key={account.id} className="account-card">
                                    <div className="account-main">
                                        <div className="account-topline">
                                            <div className="account-email" title={account.email}>
                                                <span className="account-email-text">{account.email}</span>
                                                {account.isActive ? (
                                                    <span className="status-badge active">
                                                        <CheckCircle size={12} />
                                                        启用
                                                    </span>
                                                ) : (
                                                    <span className="status-badge inactive">
                                                        <XCircle size={12} />
                                                        禁用
                                                    </span>
                                                )}
                                            </div>

                                            <div className="account-actions">
                                                <button
                                                    className="btn-action"
                                                    onClick={() => handleSyncAccount(account.id)}
                                                    disabled={syncing !== null}
                                                    title="同步邮件"
                                                >
                                                    <RefreshCw size={14} className={syncing === account.id ? 'spinning' : ''} />
                                                    {syncing === account.id ? '同步中' : '同步'}
                                                </button>
                                                <button
                                                    className="btn-action"
                                                    onClick={() => handleEditAccount(account)}
                                                    title="编辑"
                                                >
                                                    <Edit2 size={14} />
                                                </button>
                                                <button
                                                    className="btn-action danger"
                                                    onClick={() => handleDeleteAccount(account.id)}
                                                    title="删除"
                                                >
                                                    <Trash2 size={14} />
                                                </button>
                                            </div>
                                        </div>

                                        <div className="account-details">
                                            <div className="detail-row">
                                                <span className="detail-label">IMAP</span>
                                                <span className="detail-value" title={`${account.imapHost}:${account.imapPort}`}>
                                                    {account.imapHost}:{account.imapPort}
                                                </span>
                                            </div>
                                            <div className="detail-row">
                                                <span className="detail-label">SMTP</span>
                                                <span className="detail-value" title={`${account.smtpHost}:${account.smtpPort}`}>
                                                    {account.smtpHost}:{account.smtpPort}
                                                </span>
                                            </div>
                                            <div className="detail-row">
                                                <span className="detail-label">用户名</span>
                                                <span className="detail-value" title={account.username}>
                                                    {account.username}
                                                </span>
                                            </div>
                                        </div>
                                    </div>
                                </div>
                            ))
                        )}
                    </div>
                </div>

                {/* 右栏：公告设置 */}
                <div className="config-column">
                    <AnnouncementConfig />
                </div>
            </div>

            {/* Add/Edit Modal */}
            {showAddModal && editingAccount && (
                <AccountFormModal
                    account={editingAccount}
                    onClose={() => {
                        setShowAddModal(false);
                        setEditingAccount(null);
                    }}
                    onSave={async () => {
                        await loadAccounts();
                        onAccountsChange?.(); // Notify parent to refresh
                        setShowAddModal(false);
                        setEditingAccount(null);
                    }}
                />
            )}
        </div>
    );
}

// Account Form Modal Component
interface AccountFormModalProps {
    account: MailAccount;
    onClose: () => void;
    onSave: () => void;
}

function AccountFormModal({ account, onClose, onSave }: AccountFormModalProps) {
    const [formData, setFormData] = useState(account);
    const [password, setPassword] = useState('');
    const [saving, setSaving] = useState(false);
    const [testing, setTesting] = useState(false);
    const [testResult, setTestResult] = useState<'success' | 'error' | null>(null);
    const externalCodeLocked = Boolean(formData.externalCodeLocked);

    const updateEmail = (email: string) => {
        setFormData((prev) => {
            const nextData = { ...prev, email };
            if (!prev.id && !prev.externalCode) {
                nextData.externalCode = suggestExternalCodeFromEmail(email);
            }
            return nextData;
        });
    };

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();

        try {
            setSaving(true);

            const payload = {
                ...formData,
                password: password || undefined,
            };

            const url = formData.id
                ? `/api/accounts/${formData.id}`
                : '/api/accounts';

            const method = formData.id ? 'PUT' : 'POST';
            const token = localStorage.getItem('token');

            const response = await fetch(url, {
                method,
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`,
                },
                body: JSON.stringify(payload),
            });

            if (response.ok) {
                onSave();
            } else {
                alert('保存失败，请检查配置');
            }
        } catch (error) {
            console.error('Failed to save account:', error);
            alert('保存失败');
        } finally {
            setSaving(false);
        }
    };

    const handleTestConnection = async () => {
        // Validate required fields before testing
        if (!formData.imapHost || !formData.username) {
            alert('请先填写 IMAP 服务器和用户名');
            return;
        }

        // For new accounts, password is required to test before saving.
        // For existing accounts, we can test with stored credentials (accountId) when password is not provided.
        if (!password && !formData.id) {
            alert('请先填写密码');
            return;
        }

        try {
            setTesting(true);
            setTestResult(null);
            const token = localStorage.getItem('token');

            const requestBody = formData.id
                ? (password
                    ? {
                        accountId: formData.id,
                        imapHost: formData.imapHost,
                        imapPort: formData.imapPort,
                        smtpHost: formData.smtpHost,
                        smtpPort: formData.smtpPort,
                        username: formData.username,
                        password: password,
                    }
                    : { accountId: formData.id })
                : {
                    imapHost: formData.imapHost,
                    imapPort: formData.imapPort,
                    smtpHost: formData.smtpHost,
                    smtpPort: formData.smtpPort,
                    username: formData.username,
                    password: password,
                };

            const response = await fetch('/api/accounts/test', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`,
                },
                body: JSON.stringify(requestBody),
            });

            const data = await response.json();

            if (response.ok) {
                setTestResult(data.success ? 'success' : 'error');

                // Show detailed results
                const imapStatus = data.results?.imap?.success ? '✓ IMAP 连接成功' : `✗ ${data.results?.imap?.message || 'IMAP 连接失败'}`;
                const smtpStatus = data.results?.smtp?.tested
                    ? (data.results?.smtp?.success ? '✓ SMTP 连接成功' : `✗ ${data.results?.smtp?.message || 'SMTP 连接失败'}`)
                    : '- SMTP 未测试';

                if (!data.success) {
                    alert(`连接测试结果：\n\n${imapStatus}\n${smtpStatus}`);
                }
            } else {
                setTestResult('error');
                alert(data.error || '测试失败');
            }
        } catch (err) {
            setTestResult('error');
            alert('测试连接时发生错误');
            console.error('Test connection error:', err);
        } finally {
            setTesting(false);
        }
    };

    return (
        <div className="modal-overlay" onClick={onClose}>
            <div className="modal-content large" onClick={(e) => e.stopPropagation()}>
                <h3>{formData.id ? '编辑邮箱账号' : '添加邮箱账号'}</h3>

                <form onSubmit={handleSubmit} className="account-form">
                    <div className="form-row">
                        <div className="form-group">
                            <label>邮箱地址 *</label>
                            <input
                                type="email"
                                value={formData.email}
                                onChange={(e) => updateEmail(e.target.value)}
                                placeholder="support@example.com"
                                required
                            />
                        </div>

                        <div className="form-group">
                            <label>用户名 *</label>
                            <input
                                type="text"
                                value={formData.username}
                                onChange={(e) => setFormData({ ...formData, username: e.target.value })}
                                placeholder="通常与邮箱地址相同"
                                required
                            />
                        </div>
                    </div>

                    <div className="form-group">
                        <label>密码 {formData.id && '(留空则不修改)'}</label>
                        <input
                            type="password"
                            value={password}
                            onChange={(e) => setPassword(e.target.value)}
                            placeholder={formData.id ? '••••••••' : '邮箱密码或应用专用密码'}
                            required={!formData.id}
                        />
                        <span className="form-hint">
                            Gmail 需要使用应用专用密码
                        </span>
                    </div>

                    <div className="form-group">
                        <label>外部查询代码 *</label>
                        <input
                            type="text"
                            value={formData.externalCode}
                            onChange={(e) => setFormData({ ...formData, externalCode: e.target.value.toUpperCase() })}
                            placeholder="如：SUPPORT / SALES"
                            disabled={externalCodeLocked}
                            required
                        />
                        <span className="form-hint">
                            {formData.externalCodeLegacy
                                ? 'Legacy 业务线代码固定，不允许修改'
                                : externalCodeLocked
                                    ? '该账户已有外部 API Key 或调用日志，外部查询代码已锁定'
                                    : '用于 /api/email-check 的 businessLine 参数，建议保持稳定'}
                        </span>
                    </div>

                    <div className="form-section-title">IMAP 配置（接收邮件）</div>

                    <div className="form-row">
                        <div className="form-group flex-2">
                            <label>IMAP 服务器 *</label>
                            <input
                                type="text"
                                value={formData.imapHost}
                                onChange={(e) => setFormData({ ...formData, imapHost: e.target.value })}
                                placeholder="imap.gmail.com"
                                required
                            />
                        </div>

                        <div className="form-group flex-1">
                            <label>端口 *</label>
                            <input
                                type="number"
                                value={formData.imapPort}
                                onChange={(e) => setFormData({ ...formData, imapPort: parseInt(e.target.value) })}
                                placeholder="993"
                                required
                            />
                        </div>
                    </div>

                    <div className="form-section-title">SMTP 配置（发送邮件）</div>

                    <div className="form-row">
                        <div className="form-group flex-2">
                            <label>SMTP 服务器 *</label>
                            <input
                                type="text"
                                value={formData.smtpHost}
                                onChange={(e) => setFormData({ ...formData, smtpHost: e.target.value })}
                                placeholder="smtp.gmail.com"
                                required
                            />
                        </div>

                        <div className="form-group flex-1">
                            <label>端口 *</label>
                            <input
                                type="number"
                                value={formData.smtpPort}
                                onChange={(e) => setFormData({ ...formData, smtpPort: parseInt(e.target.value) })}
                                placeholder="465"
                                required
                            />
                        </div>
                    </div>

                    <div className="form-group checkbox-group">
                        <label>
                            <input
                                type="checkbox"
                                checked={formData.isActive}
                                onChange={(e) => setFormData({ ...formData, isActive: e.target.checked })}
                            />
                            <span>启用此邮箱账号</span>
                        </label>
                    </div>

                    <div className="form-actions">
                        <button
                            type="button"
                            className="btn-test"
                            onClick={handleTestConnection}
                            disabled={testing}
                        >
                            {testing ? '测试中...' : '测试连接'}
                        </button>

                        {testResult && (
                            <span className={`test-result ${testResult}`}>
                                {testResult === 'success' ? '✓ 连接成功' : '✗ 连接失败'}
                            </span>
                        )}

                        <div style={{ flex: 1 }} />

                        <button type="button" className="btn-cancel" onClick={onClose}>
                            取消
                        </button>
                        <button type="submit" className="btn-save" disabled={saving}>
                            {saving ? '保存中...' : '保存'}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
}
