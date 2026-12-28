import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
    BellRing,
    Bot,
    ClipboardCheck,
    ClipboardList,
    LayoutDashboard,
    Library,
    LogOut,
    Mail,
    Megaphone,
    PanelLeftClose,
    PanelLeftOpen,
    Reply,
    Settings,
    SquarePen,
    UserCircle,
    Users,
} from 'lucide-react';
import { getUserGroupLabel, type CurrentUser } from '../../auth/authorization';
import type { ActiveModule } from './types';

interface L1IconProps {
    icon: ReactNode;
    label: string;
    active?: boolean;
    onClick: () => void;
    onPrefetch?: () => void;
    badge?: boolean;
}

function L1Icon({ icon, label, active, onClick, onPrefetch, badge }: L1IconProps) {
    return (
        <button
            className={`l1-btn ${active ? 'active' : ''}`}
            onClick={onClick}
            onMouseEnter={onPrefetch}
            onFocus={onPrefetch}
            title={label}
            aria-label={label}
        >
            {icon}
            {badge && <span className="l1-badge" />}
        </button>
    );
}

interface ShellL1SidebarProps {
    user: CurrentUser;
    activeModule: ActiveModule;
    onSelectModule: (module: ActiveModule) => void;
    onSelectMailModule: () => void;
    onPreloadModule: (module: ActiveModule) => void;
    canAccessReplyAudit: boolean;
    canManageFaq: boolean;
    canAccessAdminArea: boolean;
    canManageKnowledgeConfig: boolean;
    canAccessConfig: boolean;
    canAccessBotNotification: boolean;
    canAccessAiConfig: boolean;
    canAccessAiReply: boolean;
    canAccessUsers: boolean;
    canComposeEmail: boolean;
    composeOpen: boolean;
    composeMinimized: boolean;
    onOpenCompose: () => void;
    showAnnouncement: boolean;
    hasUnreadAnnouncement: boolean;
    onOpenAnnouncement: () => void;
    onOpenProfileSettings: () => void;
    onLogout: () => void;
    sidebarCollapsed: boolean;
    onToggleSidebarCollapsed: () => void;
}

export default function ShellL1Sidebar({
    user,
    activeModule,
    onSelectModule,
    onSelectMailModule,
    onPreloadModule,
    canAccessReplyAudit,
    canManageFaq,
    canAccessAdminArea,
    canManageKnowledgeConfig,
    canAccessConfig,
    canAccessBotNotification,
    canAccessAiConfig,
    canAccessAiReply,
    canAccessUsers,
    canComposeEmail,
    composeOpen,
    composeMinimized,
    onOpenCompose,
    showAnnouncement,
    hasUnreadAnnouncement,
    onOpenAnnouncement,
    onOpenProfileSettings,
    onLogout,
    sidebarCollapsed,
    onToggleSidebarCollapsed,
}: ShellL1SidebarProps) {
    const userMenuRef = useRef<HTMLDivElement>(null);
    const [showUserMenu, setShowUserMenu] = useState(false);

    useEffect(() => {
        const handleClickOutside = (event: MouseEvent) => {
            if (userMenuRef.current && !userMenuRef.current.contains(event.target as Node)) {
                setShowUserMenu(false);
            }
        };
        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, []);

    return (
        <aside className="sidebar-l1">
            <div className="brand-icon">M</div>

            <nav className="l1-nav">
                {/* 数据模块 - 所有人可见，但客服只能查看工单模块 */}
                <L1Icon
                    icon={<LayoutDashboard size={22} />}
                    label="数据"
                    active={activeModule === 'dashboard'}
                    onClick={() => onSelectModule('dashboard')}
                    onPrefetch={() => onPreloadModule('dashboard')}
                />
                {/* 邮件模块 - 所有人可见 */}
                <L1Icon
                    icon={<Mail size={22} />}
                    label="邮件"
                    active={activeModule === 'mail' && !(composeOpen && !composeMinimized)}
                    onClick={onSelectMailModule}
                    onPrefetch={() => onPreloadModule('mail')}
                />
                {canAccessReplyAudit && (
                    <L1Icon
                        icon={<ClipboardCheck size={22} />}
                        label="回复审计"
                        active={activeModule === 'replyAudit'}
                        onClick={() => onSelectModule('replyAudit')}
                        onPrefetch={() => onPreloadModule('replyAudit')}
                    />
                )}
                {canManageFaq && (
                    <L1Icon
                        icon={<ClipboardList size={22} />}
                        label="FAQ"
                        active={activeModule === 'faq'}
                        onClick={() => onSelectModule('faq')}
                        onPrefetch={() => onPreloadModule('faq')}
                    />
                )}
                {canAccessAdminArea && (
                    <>
                        {canManageKnowledgeConfig && (
                            <L1Icon
                                icon={<Library size={22} />}
                                label="知识库"
                                active={activeModule === 'knowledgeConfig'}
                                onClick={() => onSelectModule('knowledgeConfig')}
                                onPrefetch={() => onPreloadModule('knowledgeConfig')}
                            />
                        )}
                        {canAccessConfig && (
                            <L1Icon
                                icon={<Settings size={22} />}
                                label="系统设置"
                                active={activeModule === 'config'}
                                onClick={() => onSelectModule('config')}
                                onPrefetch={() => onPreloadModule('config')}
                            />
                        )}
                        {canAccessBotNotification && (
                            <L1Icon
                                icon={<BellRing size={22} />}
                                label="机器人通知"
                                active={activeModule === 'botNotification'}
                                onClick={() => onSelectModule('botNotification')}
                                onPrefetch={() => onPreloadModule('botNotification')}
                            />
                        )}
                        {canAccessAiConfig && (
                            <L1Icon
                                icon={<Bot size={22} />}
                                label="AI"
                                active={activeModule === 'ai'}
                                onClick={() => onSelectModule('ai')}
                                onPrefetch={() => onPreloadModule('ai')}
                            />
                        )}
                        {canAccessAiReply && (
                            <L1Icon
                                icon={<Reply size={22} />}
                                label="AI 回复"
                                active={activeModule === 'aiReply'}
                                onClick={() => onSelectModule('aiReply')}
                                onPrefetch={() => onPreloadModule('aiReply')}
                            />
                        )}
                        {canAccessUsers && (
                            <L1Icon
                                icon={<Users size={22} />}
                                label="人员"
                                active={activeModule === 'users'}
                                onClick={() => onSelectModule('users')}
                                onPrefetch={() => onPreloadModule('users')}
                            />
                        )}
                    </>
                )}
                {/* 公告按钮 - 所有角色可见，点击显示公告弹窗 */}
                <L1Icon
                    icon={<Megaphone size={22} />}
                    label="公告"
                    active={showAnnouncement}
                    onClick={onOpenAnnouncement}
                    badge={hasUnreadAnnouncement}
                />
                {canComposeEmail && (
                    <L1Icon
                        icon={<SquarePen size={22} />}
                        label={composeOpen ? '继续写邮件' : '写邮件'}
                        active={activeModule === 'mail' && composeOpen && !composeMinimized}
                        badge={composeOpen && (composeMinimized || activeModule !== 'mail')}
                        onClick={onOpenCompose}
                    />
                )}
            </nav>

            <div className="l1-footer">
                <div className="user-menu-container l1-user-menu" ref={userMenuRef}>
                    <button
                        type="button"
                        className="user-menu-trigger l1-user-trigger"
                        onClick={() => setShowUserMenu(!showUserMenu)}
                        title={user.displayName}
                    >
                        {user.avatar ? (
                            <img src={user.avatar} alt={user.displayName} className="user-avatar-img" />
                        ) : (
                            <UserCircle size={22} />
                        )}
                    </button>
                    {showUserMenu && (
                        <div className="user-dropdown l1-user-dropdown">
                            <div className="user-dropdown-header">
                                {user.avatar ? (
                                    <img src={user.avatar} alt={user.displayName} className="user-avatar-img large" />
                                ) : (
                                    <UserCircle size={32} />
                                )}
                                <div className="user-info">
                                    <span className="user-display-name">{user.displayName}</span>
                                    <span className="user-role">{getUserGroupLabel(user)}</span>
                                </div>
                            </div>
                            <div className="user-dropdown-divider" />
                            <button
                                type="button"
                                className="user-dropdown-item"
                                onClick={() => {
                                    onOpenProfileSettings();
                                    setShowUserMenu(false);
                                }}
                            >
                                <Settings size={16} />
                                个人信息设置
                            </button>
                            <div className="user-dropdown-divider" />
                            <button
                                type="button"
                                className="user-dropdown-item logout"
                                onClick={onLogout}
                            >
                                <LogOut size={16} />
                                退出登录
                            </button>
                        </div>
                    )}
                </div>

                {/* Collapse/Expand Button - Only show for Mail module */}
                {activeModule === 'mail' && (
                    <button
                        className="sidebar-toggle-btn-l1"
                        onClick={onToggleSidebarCollapsed}
                        title={sidebarCollapsed ? '展开侧边栏' : '折叠侧边栏'}
                    >
                        {sidebarCollapsed ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}
                    </button>
                )}
            </div>
        </aside>
    );
}
