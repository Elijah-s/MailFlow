import { useState, useEffect, useRef } from 'react';
import { Plus, Edit2, Trash2, RefreshCw, RotateCcw, Check, X, Loader } from 'lucide-react';
import type { MailAccount } from '../api/client';
import AnnouncementConfig from './AnnouncementConfig';
import { DataPageTop } from './dataPage/DataPage';
import { Field, FieldGroup, SettingsTabs, SideSheet, StatusDot } from './settingsPage/SettingsPage';
import { suggestExternalCodeFromEmail } from '../utils/apiInfoContext';
import './MailConfig.css';

const MODAL_FOCUSABLE_SELECTOR = [
    'button:not([disabled])',
    'input:not([disabled])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    '[href]',
    '[tabindex]:not([tabindex="-1"])',
].join(',');

function useModalFocus(
    dialogRef: React.RefObject<HTMLDivElement | null>,
    initialFocusRef: React.RefObject<HTMLElement | null>,
    blocked: boolean,
    onClose: () => void,
) {
    const blockedRef = useRef(blocked);
    const onCloseRef = useRef(onClose);
    // Captured during the first render: a child side sheet may move focus before this hook's effect runs.
    const [previousFocus] = useState<HTMLElement | null>(() => (
        document.activeElement instanceof HTMLElement ? document.activeElement : null
    ));

    useEffect(() => {
        blockedRef.current = blocked;
        onCloseRef.current = onClose;
    }, [blocked, onClose]);

    useEffect(() => {
        initialFocusRef.current?.focus();

        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                if (!blockedRef.current) {
                    event.preventDefault();
                    onCloseRef.current();
                }
                return;
            }
            if (event.key !== 'Tab') return;

            const dialog = dialogRef.current?.closest<HTMLElement>('[role="dialog"]') ?? dialogRef.current;
            if (!dialog) return;
            const focusable = Array.from(
                dialog.querySelectorAll<HTMLElement>(MODAL_FOCUSABLE_SELECTOR),
            );
            if (focusable.length === 0) {
                event.preventDefault();
                dialog.focus();
                return;
            }

            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first.focus();
            }
        };

        document.addEventListener('keydown', handleKeyDown);
        return () => {
            document.removeEventListener('keydown', handleKeyDown);
            queueMicrotask(() => {
                if (previousFocus?.isConnected) previousFocus.focus();
            });
        };
    }, [dialogRef, initialFocusRef, previousFocus]);
}

interface MailConfigProps {
    onAccountsChange?: () => void;
}

interface ApiErrorPayload {
    code?: string;
    error?: string;
    message?: string;
    email?: string;
    externalCode?: string;
    accountId?: number;
    account?: {
        id?: number;
        email?: string;
        externalCode?: string;
    };
    details?: {
        account?: {
            id?: number;
            email?: string;
            externalCode?: string;
        };
    };
}

interface RestoreCandidate {
    accountId?: number;
    email: string;
    externalCode?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => (
    typeof value === 'object' && value !== null
);

const readString = (value: unknown): string | undefined => (
    typeof value === 'string' ? value : undefined
);

const readNumber = (value: unknown): number | undefined => (
    typeof value === 'number' && Number.isFinite(value) ? value : undefined
);

const parseApiError = async (response: Response): Promise<ApiErrorPayload> => {
    try {
        const payload: unknown = await response.json();
        if (!isRecord(payload)) return {};

        const details = isRecord(payload.details) ? payload.details : null;
        const rawAccount = isRecord(payload.account)
            ? payload.account
            : (details && isRecord(details.account) ? details.account : null);
        const account = rawAccount ? {
            id: readNumber(rawAccount.id),
            email: readString(rawAccount.email),
            externalCode: readString(rawAccount.externalCode),
        } : undefined;

        return {
            code: readString(payload.code),
            error: readString(payload.error),
            message: readString(payload.message),
            email: readString(payload.email),
            externalCode: readString(payload.externalCode),
            accountId: readNumber(payload.accountId),
            account,
        };
    } catch {
        return {};
    }
};

const messageForAccountError = (
    payload: ApiErrorPayload,
    fallback: string,
    status?: number,
): string => {
    switch (payload.code) {
        case 'ACCOUNT_ALREADY_EXISTS':
            return '该邮箱已接入系统，请检查现有邮箱配置。';
        case 'ACCOUNT_RESTORE_CONFIRMATION_REQUIRED':
            return '该邮箱此前已解除接入。如需继续使用，请填写新的邮箱凭据并点击“重新接入”。';
        case 'ACCOUNT_EXTERNAL_CODE_MISMATCH':
            return '重新接入必须沿用原业务线代码，请确认外部查询代码后重试。';
        case 'ACCOUNT_EXTERNAL_CODE_CONFLICT':
            return '该外部查询代码已被其他邮箱使用，请更换后重试。';
        case 'ACCOUNT_REMOVED':
            return '该邮箱已解除接入，不能继续执行当前操作。';
        case 'ACCOUNT_NOT_FOUND':
            return '未找到该邮箱配置，列表已刷新。';
        case 'INVALID_AI_REPLY_SIGNATURE_NAME':
            return payload.error || 'AI 润色落款只能填写 120 个字符以内的单行纯文本。';
        case 'INTERNAL_ERROR':
            return '服务暂时无法完成操作，请稍后重试。';
        default:
            if (status === 403) return payload.error || payload.message || '当前账号没有管理邮箱的权限。';
            if (status === 404) return payload.error || payload.message || '未找到该邮箱配置。';
            if (status && status >= 500) return payload.error || payload.message || '服务暂时无法完成操作，请稍后重试。';
            return payload.error || payload.message || fallback;
    }
};

const restoreCandidateFromError = (
    payload: ApiErrorPayload,
    fallbackEmail: string,
    fallbackExternalCode: string,
): RestoreCandidate => ({
    accountId: payload.account?.id ?? payload.accountId,
    email: payload.account?.email ?? payload.email ?? fallbackEmail,
    externalCode: payload.account?.externalCode ?? payload.externalCode ?? fallbackExternalCode,
});

export default function MailConfig({ onAccountsChange }: MailConfigProps) {
    const [accounts, setAccounts] = useState<MailAccount[]>([]);
    const [loading, setLoading] = useState(true);
    const [showAddModal, setShowAddModal] = useState(false);
    const [editingAccount, setEditingAccount] = useState<MailAccount | null>(null);
    const [syncing, setSyncing] = useState<number | null>(null);
    const [removalTarget, setRemovalTarget] = useState<MailAccount | null>(null);
    const [removingId, setRemovingId] = useState<number | null>(null);
    const [removalError, setRemovalError] = useState('');
    const [successNotice, setSuccessNotice] = useState('');
    const [tab, setTab] = useState<'mail' | 'announcement'>('mail');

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
            aiReplySignatureName: null,
            defaultAiReplySignatureName: '',
            effectiveAiReplySignatureName: '',
        });
        setShowAddModal(true);
    };

    const handleEditAccount = (account: MailAccount) => {
        setEditingAccount({ ...account });
        setShowAddModal(true);
    };

    const handleOpenRemovalDialog = (account: MailAccount) => {
        setRemovalTarget(account);
        setRemovalError('');
        setSuccessNotice('');
    };

    const handleCloseRemovalDialog = () => {
        if (removingId !== null) return;
        setRemovalTarget(null);
        setRemovalError('');
    };

    const handleRemoveAccount = async () => {
        if (!removalTarget || removingId !== null) return;

        try {
            setRemovingId(removalTarget.id);
            setRemovalError('');
            const token = localStorage.getItem('token');
            const response = await fetch(`/api/accounts/${removalTarget.id}`, {
                method: 'DELETE',
                headers: {
                    'Authorization': `Bearer ${token}`,
                },
            });

            if (response.ok) {
                await loadAccounts();
                onAccountsChange?.();
                setSuccessNotice(`${removalTarget.email} 已解除接入。`);
                setRemovalTarget(null);
                return;
            }

            const payload = await parseApiError(response);
            setRemovalError(messageForAccountError(payload, '解除接入失败，请稍后重试。', response.status));
            if (response.status === 404 || payload.code === 'ACCOUNT_NOT_FOUND') {
                await loadAccounts();
                onAccountsChange?.();
            }
        } catch (error) {
            console.error('Failed to remove account integration:', error);
            setRemovalError('解除接入失败，请检查网络后重试。');
        } finally {
            setRemovingId(null);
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
            <div className="dp settings-mail">
                <div className="sp-empty mc-loading">
                    <Loader size={28} className="spinning" />
                    <p>加载中...</p>
                </div>
            </div>
        );
    }

    return (
        <div className="dp settings-mail">
            <DataPageTop
                title="邮箱配置"
                meta={tab === 'mail' ? `${accounts.length} 个邮箱` : '公告管理'}
                tools={tab === 'mail' ? (
                    <>
                        <button type="button" className="sp-btn is-primary" onClick={handleAddAccount}>
                            <Plus size={14} />
                            添加邮箱
                        </button>
                        <button
                            type="button"
                            className="dp-tool"
                            onClick={handleSyncAll}
                            disabled={syncing !== null}
                        >
                            <RefreshCw size={14} className={syncing === -1 ? 'spinning' : ''} />
                            {syncing === -1 ? '同步中...' : '同步全部'}
                        </button>
                    </>
                ) : undefined}
            />

            <SettingsTabs
                label="邮箱配置分区"
                value={tab}
                onChange={setTab}
                tabs={[
                    { value: 'mail', label: '邮箱', count: accounts.length },
                    { value: 'announcement', label: '公告' },
                ]}
            />

            {tab === 'mail' ? (
                <>
                    <p className="mc-intro">管理邮箱账号，配置 IMAP/SMTP 服务器信息</p>

                    {successNotice && (
                        <div className="sp-notice is-ok" role="status">
                            {successNotice}
                        </div>
                    )}

                    {accounts.length === 0 ? (
                        <div className="sp-empty">
                            <p>暂无邮箱账号，点击"添加邮箱"开始配置</p>
                        </div>
                    ) : (
                        <>
                            <div className="sp-row mc-row mc-head" aria-hidden="true">
                                <span>业务线</span>
                                <span>邮箱</span>
                                <span>状态</span>
                                <span>收信 / 发信服务器</span>
                                <span>AI 润色落款</span>
                                <span />
                            </div>
                            <ul className="sp-rows">
                                {accounts.map(account => (
                                    <li key={account.id} className="sp-row mc-row">
                                        <span className="sp-code" title={account.externalCode}>{account.externalCode}</span>
                                        <div className="sp-row-main">
                                            <div className="sp-row-title" title={account.email}>{account.email}</div>
                                            {account.username && account.username !== account.email && <div className="sp-row-sub" title={`登录用户名 ${account.username}`}>登录用户名 {account.username}</div>}
                                        </div>
                                        <StatusDot tone={account.isActive ? 'ok' : 'off'}>
                                            {account.isActive ? '启用' : '禁用'}
                                        </StatusDot>
                                        <div className="mc-hosts">
                                            <span className="sp-mono" title={`${account.imapHost}:${account.imapPort}`}>
                                                <em>收信</em>{account.imapHost}:{account.imapPort}
                                            </span>
                                            <span className="sp-mono" title={`${account.smtpHost}:${account.smtpPort}`}>
                                                <em>发信</em>{account.smtpHost}:{account.smtpPort}
                                            </span>
                                        </div>
                                        <span className="mc-signature" title={account.effectiveAiReplySignatureName}>
                                            <em>AI 润色落款</em>
                                            {account.effectiveAiReplySignatureName}
                                        </span>
                                        <div className="sp-row-actions">
                                            <button
                                                type="button"
                                                className="sp-icon-btn"
                                                onClick={() => handleSyncAccount(account.id)}
                                                disabled={syncing !== null}
                                                title="同步邮件"
                                                aria-label={`同步邮件 ${account.email}`}
                                            >
                                                <RefreshCw size={15} className={syncing === account.id ? 'spinning' : ''} />
                                            </button>
                                            <button
                                                type="button"
                                                className="sp-icon-btn"
                                                onClick={() => handleEditAccount(account)}
                                                title="编辑"
                                                aria-label={`编辑 ${account.email}`}
                                            >
                                                <Edit2 size={15} />
                                            </button>
                                            <button
                                                type="button"
                                                className="sp-icon-btn is-danger"
                                                onClick={() => handleOpenRemovalDialog(account)}
                                                title="解除接入"
                                                aria-label={`解除接入 ${account.email}`}
                                            >
                                                <Trash2 size={15} />
                                            </button>
                                        </div>
                                    </li>
                                ))}
                            </ul>
                        </>
                    )}
                </>
            ) : (
                <AnnouncementConfig />
            )}

            {/* Add/Edit side sheet */}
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

            {removalTarget && (
                <RemoveAccountDialog
                    account={removalTarget}
                    pending={removingId === removalTarget.id}
                    error={removalError}
                    onCancel={handleCloseRemovalDialog}
                    onConfirm={handleRemoveAccount}
                />
            )}
        </div>
    );
}

interface RemoveAccountDialogProps {
    account: MailAccount;
    pending: boolean;
    error: string;
    onCancel: () => void;
    onConfirm: () => void;
}

function RemoveAccountDialog({
    account,
    pending,
    error,
    onCancel,
    onConfirm,
}: RemoveAccountDialogProps) {
    const dialogRef = useRef<HTMLDivElement | null>(null);
    const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
    useModalFocus(dialogRef, cancelButtonRef, pending, onCancel);

    return (
        <div className="sp-dialog-backdrop" onClick={onCancel}>
            <div
                ref={dialogRef}
                className="sp-dialog remove-account-dialog"
                role="dialog"
                aria-modal="true"
                aria-labelledby="remove-account-title"
                aria-describedby="remove-account-description"
                tabIndex={-1}
                onClick={(event) => event.stopPropagation()}
            >
                <h3 id="remove-account-title">解除邮箱接入</h3>
                <div className="remove-account-summary">
                    <span className="remove-account-email">{account.email}</span>
                    <span className="sp-code">{account.externalCode}</span>
                </div>
                <div id="remove-account-description" className="remove-account-copy">
                    <p>确认后，MailFlow 将停止收信、同步和发信，并从系统常规邮箱列表中隐藏该邮箱。</p>
                    <p>系统会保留已同步的本地历史邮件、工单、回复和审计记录；源邮箱账号和源邮箱中的邮件不会受到影响。</p>
                </div>
                {error && (
                    <div className="sp-notice is-error" role="alert">
                        {error}
                    </div>
                )}
                <div className="sp-dialog-actions">
                    <button
                        ref={cancelButtonRef}
                        type="button"
                        className="sp-btn"
                        onClick={onCancel}
                        disabled={pending}
                    >
                        取消
                    </button>
                    <button
                        type="button"
                        className="sp-btn is-danger is-solid"
                        onClick={onConfirm}
                        disabled={pending}
                    >
                        {pending ? '解除中...' : '确认解除'}
                    </button>
                </div>
            </div>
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
    const [savingMode, setSavingMode] = useState<'save' | 'restore' | null>(null);
    const [testing, setTesting] = useState(false);
    const [testResult, setTestResult] = useState<'success' | 'error' | null>(null);
    const [formError, setFormError] = useState('');
    const [restoreCandidate, setRestoreCandidate] = useState<RestoreCandidate | null>(null);
    const formRef = useRef<HTMLFormElement | null>(null);
    const dialogRef = useRef<HTMLDivElement | null>(null);
    const emailInputRef = useRef<HTMLInputElement | null>(null);
    const savingRef = useRef(false);
    const externalCodeLocked = Boolean(formData.externalCodeLocked);
    const saving = savingMode !== null;
    const configuredSignature = formData.aiReplySignatureName || '';
    const defaultSignature = formData.id && formData.email === account.email
        ? formData.defaultAiReplySignatureName
        : '';
    const signaturePreview = configuredSignature.trim()
        || defaultSignature
        || '保存后按邮箱域名自动生成';
    useModalFocus(dialogRef, emailInputRef, saving, onClose);

    const updateEmail = (email: string) => {
        setFormData((prev) => {
            const nextData = { ...prev, email };
            if (!prev.id && !prev.externalCode) {
                nextData.externalCode = suggestExternalCodeFromEmail(email);
            }
            return nextData;
        });
        setFormError('');
        setRestoreCandidate(null);
    };

    const saveAccount = async (restore: boolean) => {
        if (savingRef.current) return;
        savingRef.current = true;
        try {
            setSavingMode(restore ? 'restore' : 'save');
            setFormError('');
            if (!restore) setRestoreCandidate(null);

            const payload = {
                id: formData.id,
                email: formData.email,
                imapHost: formData.imapHost,
                imapPort: formData.imapPort,
                smtpHost: formData.smtpHost,
                smtpPort: formData.smtpPort,
                username: formData.username,
                isActive: formData.isActive,
                externalCode: formData.externalCode,
                aiReplySignatureName: formData.aiReplySignatureName,
                password: password || undefined,
                ...(restore ? { restore: true } : {}),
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
                const payload = await parseApiError(response);
                const message = messageForAccountError(payload, '保存失败，请检查配置。', response.status);
                setFormError(message);
                if (payload.code === 'ACCOUNT_RESTORE_CONFIRMATION_REQUIRED') {
                    setRestoreCandidate(restoreCandidateFromError(payload, formData.email, formData.externalCode));
                }
            }
        } catch (error) {
            console.error('Failed to save account:', error);
            setFormError('保存失败，请检查网络后重试。');
        } finally {
            savingRef.current = false;
            setSavingMode(null);
        }
    };

    const handleSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        void saveAccount(false);
    };

    const handleRestoreSubmit = () => {
        if (!formRef.current?.reportValidity()) return;
        void saveAccount(true);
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

    const closeSheet = () => {
        if (!saving) onClose();
    };

    return (
        <form ref={formRef} onSubmit={handleSubmit} className="account-form">
            <SideSheet
                title={formData.id ? '编辑邮箱账号' : '添加邮箱账号'}
                meta={formData.id ? formData.email : undefined}
                onClose={closeSheet}
                footer={(
                    <>
                        <button
                            type="button"
                            className="sp-btn"
                            onClick={handleTestConnection}
                            disabled={testing}
                        >
                            {testing ? '测试中...' : '测试连接'}
                        </button>

                        {testResult && (
                            <span className={`sp-foot-note test-result ${testResult}`}>
                                {testResult === 'success' ? <Check size={14} /> : <X size={14} />}
                                {testResult === 'success' ? '连接成功' : '连接失败'}
                            </span>
                        )}

                        <button type="button" className="sp-btn mc-foot-cancel" onClick={onClose}>
                            取消
                        </button>
                        <button type="submit" className="sp-btn is-primary" disabled={saving}>
                            {savingMode === 'save' ? '保存中...' : '保存'}
                        </button>
                    </>
                )}
            >
                <div ref={dialogRef} className="mc-sheet-content" tabIndex={-1}>
                    {formError && (
                        <div className="sp-notice is-error" role="alert">
                            {formError}
                        </div>
                    )}
                    {restoreCandidate && (
                        <div className="restore-account-panel" role="status">
                            <div>
                                <strong>发现已解除接入的邮箱</strong>
                                <p>
                                    {restoreCandidate.email}
                                    {restoreCandidate.externalCode ? `（业务线 ${restoreCandidate.externalCode}）` : ''}
                                    可使用新的 IMAP/SMTP 凭据重新接入，历史记录将继续关联到原账号。
                                </p>
                            </div>
                            <button
                                type="button"
                                className="sp-btn"
                                onClick={handleRestoreSubmit}
                                disabled={saving}
                            >
                                {savingMode === 'restore' ? '重新接入中...' : '重新接入'}
                            </button>
                        </div>
                    )}

                    <FieldGroup title="基本信息">
                        <Field label="邮箱地址" required>
                            <input
                                ref={emailInputRef}
                                className="sp-input"
                                type="email"
                                value={formData.email}
                                onChange={(e) => updateEmail(e.target.value)}
                                placeholder="support@example.com"
                                required
                            />
                        </Field>

                        <Field label="用户名" required>
                            <input
                                className="sp-input"
                                type="text"
                                value={formData.username}
                                onChange={(e) => setFormData({ ...formData, username: e.target.value })}
                                placeholder="通常与邮箱地址相同"
                                required
                            />
                        </Field>

                        <Field
                            label={`密码${formData.id ? ' (留空则不修改)' : ''}`}
                            hint="Gmail 需要使用应用专用密码"
                            wide
                        >
                            <input
                                className="sp-input"
                                type="password"
                                value={password}
                                onChange={(e) => setPassword(e.target.value)}
                                placeholder={formData.id ? '••••••••' : '邮箱密码或应用专用密码'}
                                required={!formData.id}
                            />
                        </Field>

                        <Field
                            label="外部查询代码"
                            required
                            wide
                            hint={formData.externalCodeLegacy
                                ? 'Legacy 业务线代码固定，不允许修改'
                                : externalCodeLocked
                                    ? '该账户已有外部 API Key 或调用日志，外部查询代码已锁定'
                                    : '用于 /api/email-check 的 businessLine 参数，建议保持稳定'}
                        >
                            <input
                                className="sp-input"
                                type="text"
                                value={formData.externalCode}
                                onChange={(e) => setFormData({ ...formData, externalCode: e.target.value.toUpperCase() })}
                                placeholder="如：SUPPORT / SALES"
                                disabled={externalCodeLocked}
                                required
                            />
                        </Field>
                    </FieldGroup>

                    <FieldGroup title="AI 回复设置">
                        <div className="sp-field is-wide signature-form-group">
                            <div className="signature-label-row">
                                <label className="sp-field-label" htmlFor="ai-reply-signature-name">AI 润色落款</label>
                                {configuredSignature && (
                                    <button
                                        type="button"
                                        className="sp-btn is-ghost btn-restore-signature"
                                        onClick={() => setFormData({ ...formData, aiReplySignatureName: null })}
                                        disabled={saving}
                                    >
                                        <RotateCcw size={14} />
                                        恢复自动生成
                                    </button>
                                )}
                            </div>
                            <input
                                id="ai-reply-signature-name"
                                className="sp-input"
                                type="text"
                                value={configuredSignature}
                                onChange={(event) => setFormData({
                                    ...formData,
                                    aiReplySignatureName: event.target.value || null,
                                })}
                                placeholder="例如 Acme Support Team"
                                maxLength={120}
                            />
                            <div className="signature-preview" aria-live="polite">
                                <span>实际落款</span>
                                <strong>{signaturePreview}</strong>
                            </div>
                        </div>
                    </FieldGroup>

                    <FieldGroup title="IMAP 配置（接收邮件）">
                        <Field label="IMAP 服务器" required>
                            <input
                                className="sp-input"
                                type="text"
                                value={formData.imapHost}
                                onChange={(e) => setFormData({ ...formData, imapHost: e.target.value })}
                                placeholder="imap.gmail.com"
                                required
                            />
                        </Field>

                        <Field label="端口" required>
                            <input
                                className="sp-input"
                                type="number"
                                value={formData.imapPort}
                                onChange={(e) => setFormData({ ...formData, imapPort: parseInt(e.target.value) })}
                                placeholder="993"
                                required
                            />
                        </Field>
                    </FieldGroup>

                    <FieldGroup title="SMTP 配置（发送邮件）">
                        <Field label="SMTP 服务器" required>
                            <input
                                className="sp-input"
                                type="text"
                                value={formData.smtpHost}
                                onChange={(e) => setFormData({ ...formData, smtpHost: e.target.value })}
                                placeholder="smtp.gmail.com"
                                required
                            />
                        </Field>

                        <Field label="端口" required>
                            <input
                                className="sp-input"
                                type="number"
                                value={formData.smtpPort}
                                onChange={(e) => setFormData({ ...formData, smtpPort: parseInt(e.target.value) })}
                                placeholder="465"
                                required
                            />
                        </Field>
                    </FieldGroup>

                    <FieldGroup title="状态">
                        <div className="sp-field is-wide">
                            <label className="sp-switch">
                                <input
                                    type="checkbox"
                                    checked={formData.isActive}
                                    onChange={(e) => setFormData({ ...formData, isActive: e.target.checked })}
                                />
                                <span className="sp-switch-track" aria-hidden="true" />
                                <span>启用此邮箱账号</span>
                            </label>
                        </div>
                    </FieldGroup>
                </div>
            </SideSheet>
        </form>
    );
}
