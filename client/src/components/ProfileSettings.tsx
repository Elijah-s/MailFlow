import { useState, useRef } from 'react';
import { X, User, Lock, Camera, Loader, Check, Eye, EyeOff } from 'lucide-react';
import './ProfileSettings.css';

interface ProfileSettingsProps {
    isOpen: boolean;
    onClose: () => void;
    user: {
        id: number;
        username: string;
        displayName: string;
        role: 'superadmin' | 'admin' | 'agent';
        department?: 'operations' | 'support' | 'agent';
        avatar?: string | null;
    };
    onUserUpdate: (user: ProfileSettingsProps['user']) => void;
}

export default function ProfileSettings({ isOpen, onClose, user, onUserUpdate }: ProfileSettingsProps) {
    // Avatar state
    const [avatarPreview, setAvatarPreview] = useState<string | null>(null);
    const [avatarUploading, setAvatarUploading] = useState(false);
    const [avatarError, setAvatarError] = useState<string | null>(null);
    const fileInputRef = useRef<HTMLInputElement>(null);

    // Password state
    const [oldPassword, setOldPassword] = useState('');
    const [newPassword, setNewPassword] = useState('');
    const [confirmPassword, setConfirmPassword] = useState('');
    const [showOldPassword, setShowOldPassword] = useState(false);
    const [showNewPassword, setShowNewPassword] = useState(false);
    const [passwordSaving, setPasswordSaving] = useState(false);
    const [passwordError, setPasswordError] = useState<string | null>(null);
    const [passwordSuccess, setPasswordSuccess] = useState(false);

    if (!isOpen) return null;

    const handleAvatarClick = () => {
        fileInputRef.current?.click();
    };

    const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (!file) return;

        // Validate file size (2MB)
        if (file.size > 2 * 1024 * 1024) {
            setAvatarError('图片大小不能超过 2MB');
            return;
        }

        // Preview
        const reader = new FileReader();
        reader.onloadend = () => {
            setAvatarPreview(reader.result as string);
        };
        reader.readAsDataURL(file);

        // Upload
        setAvatarUploading(true);
        setAvatarError(null);

        try {
            const formData = new FormData();
            formData.append('avatar', file);

            const token = localStorage.getItem('token');
            const response = await fetch('/api/auth/avatar', {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${token}`
                },
                body: formData
            });

            if (!response.ok) {
                const data = await response.json();
                throw new Error(data.error || '上传失败');
            }

            const data = await response.json();
            onUserUpdate({ ...user, avatar: data.avatar });
            setAvatarPreview(null); // Clear preview, use actual URL
        } catch (err) {
            setAvatarError(err instanceof Error ? err.message : '上传失败');
        } finally {
            setAvatarUploading(false);
        }
    };

    const handlePasswordSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        setPasswordError(null);
        setPasswordSuccess(false);

        if (!oldPassword) {
            setPasswordError('请输入当前密码');
            return;
        }

        if (!newPassword) {
            setPasswordError('请输入新密码');
            return;
        }

        if (newPassword.length < 6) {
            setPasswordError('新密码长度至少6位');
            return;
        }

        if (newPassword !== confirmPassword) {
            setPasswordError('两次输入的新密码不一致');
            return;
        }

        setPasswordSaving(true);

        try {
            const token = localStorage.getItem('token');
            const response = await fetch('/api/auth/profile', {
                method: 'PUT',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`
                },
                body: JSON.stringify({ oldPassword, newPassword })
            });

            const data = await response.json();

            if (!response.ok) {
                throw new Error(data.error || '修改失败');
            }

            setPasswordSuccess(true);
            setOldPassword('');
            setNewPassword('');
            setConfirmPassword('');

            // Auto hide success message after 3s
            setTimeout(() => setPasswordSuccess(false), 3000);
        } catch (err) {
            setPasswordError(err instanceof Error ? err.message : '修改失败');
        } finally {
            setPasswordSaving(false);
        }
    };

    const currentAvatar = avatarPreview || user.avatar;

    return (
        <div className="profile-settings-overlay" onClick={onClose}>
            <div className="profile-settings-modal" onClick={e => e.stopPropagation()}>
                <header className="profile-settings-header">
                    <h2>个人信息设置</h2>
                    <button className="btn-close" onClick={onClose}>
                        <X size={20} />
                    </button>
                </header>

                <div className="profile-settings-content">
                    {/* Avatar Section */}
                    <section className="settings-section">
                        <h3>头像</h3>
                        <div className="avatar-editor">
                            <div
                                className={`avatar-preview ${avatarUploading ? 'uploading' : ''}`}
                                onClick={handleAvatarClick}
                            >
                                {currentAvatar ? (
                                    <img src={currentAvatar} alt={user.displayName} />
                                ) : (
                                    <User size={48} />
                                )}
                                <div className="avatar-overlay">
                                    {avatarUploading ? (
                                        <Loader size={24} className="spinning" />
                                    ) : (
                                        <Camera size={24} />
                                    )}
                                </div>
                            </div>
                            <div className="avatar-info">
                                <p className="avatar-hint">点击更换头像</p>
                                <p className="avatar-limit">支持 JPG、PNG、GIF、WebP，不超过 2MB</p>
                                {avatarError && <p className="avatar-error">{avatarError}</p>}
                            </div>
                            <input
                                ref={fileInputRef}
                                type="file"
                                accept="image/jpeg,image/png,image/gif,image/webp"
                                onChange={handleFileChange}
                                style={{ display: 'none' }}
                            />
                        </div>
                    </section>

                    {/* User Info Section */}
                    <section className="settings-section">
                        <h3>账号信息</h3>
                        <div className="info-grid">
                            <div className="info-row">
                                <span className="info-label">用户名</span>
                                <span className="info-value">{user.username}</span>
                            </div>
                            <div className="info-row">
                                <span className="info-label">显示名称</span>
                                <span className="info-value">{user.displayName}</span>
                            </div>
                            <div className="info-row">
                                <span className="info-label">角色</span>
                                <span className="info-value role-badge">
                                    {user.role === 'superadmin' ? '管理员' :
                                        user.department === 'operations' ? '运营组' :
                                            user.department === 'support' ? '支持组' : '客服'}
                                </span>
                            </div>
                        </div>
                    </section>

                    {/* Password Section */}
                    <section className="settings-section">
                        <h3>
                            <Lock size={16} />
                            修改密码
                        </h3>
                        <form className="password-form" onSubmit={handlePasswordSubmit}>
                            <div className="form-group">
                                <label>当前密码</label>
                                <div className="password-input-wrapper">
                                    <input
                                        type={showOldPassword ? 'text' : 'password'}
                                        value={oldPassword}
                                        onChange={e => setOldPassword(e.target.value)}
                                        placeholder="请输入当前密码"
                                    />
                                    <button
                                        type="button"
                                        className="toggle-password"
                                        onClick={() => setShowOldPassword(!showOldPassword)}
                                    >
                                        {showOldPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                                    </button>
                                </div>
                            </div>
                            <div className="form-group">
                                <label>新密码</label>
                                <div className="password-input-wrapper">
                                    <input
                                        type={showNewPassword ? 'text' : 'password'}
                                        value={newPassword}
                                        onChange={e => setNewPassword(e.target.value)}
                                        placeholder="请输入新密码（至少6位）"
                                    />
                                    <button
                                        type="button"
                                        className="toggle-password"
                                        onClick={() => setShowNewPassword(!showNewPassword)}
                                    >
                                        {showNewPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                                    </button>
                                </div>
                            </div>
                            <div className="form-group">
                                <label>确认新密码</label>
                                <input
                                    type="password"
                                    value={confirmPassword}
                                    onChange={e => setConfirmPassword(e.target.value)}
                                    placeholder="请再次输入新密码"
                                />
                            </div>

                            {passwordError && (
                                <div className="password-error">{passwordError}</div>
                            )}
                            {passwordSuccess && (
                                <div className="password-success">
                                    <Check size={14} />
                                    密码修改成功
                                </div>
                            )}

                            <button
                                type="submit"
                                className="btn-submit"
                                disabled={passwordSaving}
                            >
                                {passwordSaving ? (
                                    <>
                                        <Loader size={14} className="spinning" />
                                        保存中...
                                    </>
                                ) : (
                                    '修改密码'
                                )}
                            </button>
                        </form>
                    </section>
                </div>
            </div>
        </div>
    );
}
