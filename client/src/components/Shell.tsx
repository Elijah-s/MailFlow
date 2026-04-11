import { useState, useEffect, useCallback, useRef, lazy, Suspense } from 'react';
import type { ReactNode } from 'react';
import DateRangePicker from './DateRangePicker';
import {
    LayoutDashboard,
    Mail,
    Settings,
    Bot,
    Users,
    Inbox,
    Send,
    Trash2,
    Plus,
    Search,
    ChevronRight,
    ChevronDown,
    AtSign,
    PanelLeftClose,
    PanelLeftOpen,
    X,
    SlidersHorizontal,
    Calendar,
    LogOut,
    ClipboardList,
    UserCircle,
    CheckCircle2,
    Sun,
    Moon,
    Megaphone,
    Check,
} from 'lucide-react';
import MailList from './MailList';
import RichReplyEditor from './RichReplyEditor';
import { AnnouncementModal } from './AnnouncementModal';
// Lazy load large components for better performance
const MailDetail = lazy(() => import('./MailDetail'));
const AIConfig = lazy(() => import('./AIConfig'));
const MailConfig = lazy(() => import('./MailConfig'));
const UserManagement = lazy(() => import('./UserManagement'));
const Dashboard = lazy(() => import('./Dashboard'));
import ProfileSettings from './ProfileSettings';
import { api } from '../api/client';
import type { MailAccount, Email, SearchParams } from '../api/client';
import type { User } from '../App';
import './Shell.css';

// Get icon for folder based on name
const getFolderIcon = (folderName: string) => {
    const name = folderName.toLowerCase();
    if (name === 'inbox' || name.includes('收件')) return Inbox;
    if (name.includes('sent') || name.includes('已发送')) return Send;
    if (name.includes('trash') || name.includes('已删除') || name.includes('垃圾')) return Trash2;
    return Mail; // Default icon
};

interface ShellProps {
    user: User;
    onLogout: () => void;
}

export default function Shell({ user: initialUser, onLogout }: ShellProps) {
    // Local user state for avatar updates
    const [user, setUser] = useState(initialUser);
    // superadmin、运营组、支持组都有管理权限（兼容旧 admin 角色）
    const isAdmin = user.role === 'superadmin' || user.role === 'admin' ||
        user.department === 'operations' || user.department === 'support';

    // Persist active module in localStorage
    const [activeModule, setActiveModule] = useState<'dashboard' | 'mail' | 'config' | 'ai' | 'users' | 'announcement'>(() => {
        const saved = localStorage.getItem('activeModule');
        if (saved && ['dashboard', 'mail', 'config', 'ai', 'users', 'announcement'].includes(saved)) {
            // Non-admin users can access 'mail' and 'dashboard' only
            if (!isAdmin && !['mail', 'dashboard'].includes(saved)) return 'mail';
            return saved as 'dashboard' | 'mail' | 'config' | 'ai' | 'users' | 'announcement';
        }
        return 'mail';
    });
    const [accounts, setAccounts] = useState<MailAccount[]>([]);
    const [expandedAccounts, setExpandedAccounts] = useState<string[]>([]);
    const [activeFolder, setActiveFolder] = useState('');
    const [selectedEmailId, setSelectedEmailId] = useState<string | null>(null);
    const [refreshTrigger, setRefreshTrigger] = useState(0);
    const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

    // Search state
    const [searchQuery, setSearchQuery] = useState('');
    const [showSearchFilters, setShowSearchFilters] = useState(false);
    const [searchResults, setSearchResults] = useState<Email[] | null>(null);
    const [isSearching, setIsSearching] = useState(false);
    const [searchFilters, setSearchFilters] = useState({
        subject: '',
        from: '',
        to: '',
        dateFrom: '',
        dateTo: '',
        hasAttachment: false,
        unreadOnly: false,
        assignedTo: '',
        replyStatus: '',
    });
    const searchContainerRef = useRef<HTMLDivElement>(null);
    const searchTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const userMenuRef = useRef<HTMLDivElement>(null);

    // Agents list for filter dropdown
    const [filterAgents, setFilterAgents] = useState<{ id: number; displayName: string }[]>([]);

    // User menu state
    const [showUserMenu, setShowUserMenu] = useState(false);

    // Announcement state
    const [showAnnouncement, setShowAnnouncement] = useState(false);
    const [forceShowAnnouncement, setForceShowAnnouncement] = useState(false); // For manual open
    const [hasUnreadAnnouncement, setHasUnreadAnnouncement] = useState(false);
    const [showProfileSettings, setShowProfileSettings] = useState(false);

    useEffect(() => {
        // Check for unread announcement and show modal
        const checkAnnouncement = async () => {
            try {
                const res = await fetch('/api/announcement');
                if (res.ok) {
                    const data = await res.json();
                    if (data.enabled && data.sections?.length > 0) {
                        // Check if should show based on dismissal rules
                        const { isAnnouncementDismissed, normalizePopupRule } = await import('../utils/announcementDismissal');
                        const popupRule = normalizePopupRule(data.popupRule);
                        const isDismissed = isAnnouncementDismissed(popupRule);

                        // Set badge for unread announcement (for non-admin users)
                        if (!isDismissed) {
                            setHasUnreadAnnouncement(true);
                        }
                    }
                }
            } catch (error) {
                console.error('Failed to check announcement:', error);
            }

            // Delay showing modal to allow app to settle
            setTimeout(() => setShowAnnouncement(true), 1000);
        };

        checkAnnouncement();
    }, []);

    // Reply editor state - lifted to Shell level to persist across email selection changes
    const [replyToEmail, setReplyToEmail] = useState<Email | null>(null);

    // Theme state
    const [theme, setTheme] = useState<'dark' | 'light'>(() => {
        const savedTheme = localStorage.getItem('theme');
        return (savedTheme as 'dark' | 'light') || 'dark';
    });

    // Apply theme
    useEffect(() => {
        document.documentElement.setAttribute('data-theme', theme);
        localStorage.setItem('theme', theme);
    }, [theme]);

    // Persist activeModule to localStorage
    useEffect(() => {
        localStorage.setItem('activeModule', activeModule);
    }, [activeModule]);

    type ViewTransition = { ready: Promise<void> };
    type DocumentWithViewTransition = Document & { startViewTransition?: (callback: () => void) => ViewTransition };

    const toggleTheme = (e: React.MouseEvent) => {
        const nextTheme = theme === 'dark' ? 'light' : 'dark';

        // Check if View Transitions API is supported
        const doc = document as DocumentWithViewTransition;
        if (!doc.startViewTransition) {
            setTheme(nextTheme);
            return;
        }

        // Get click coordinates
        const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;

        // Calculate distance to the furthest corner
        const right = window.innerWidth - x;
        const bottom = window.innerHeight - y;
        const radius = Math.hypot(
            Math.max(x, right),
            Math.max(y, bottom)
        );

        const transition = doc.startViewTransition(() => {
            setTheme(nextTheme);
        });

        transition.ready.then(() => {
            // Animate the new view (which covers the old one) expanding from the click
            document.documentElement.animate(
                {
                    clipPath: [
                        `circle(0px at ${x}px ${y}px)`,
                        `circle(${radius}px at ${x}px ${y}px)`,
                    ],
                },
                {
                    duration: 500,
                    easing: 'ease-in-out',
                    // The new view is on top, so we clip it
                    pseudoElement: '::view-transition-new(root)',
                }
            );
        });
    };

    // Load accounts from API
    useEffect(() => {
        loadAccounts();
        // Load agents for filter dropdown
        api.getAgents().then(setFilterAgents).catch(console.error);
    }, []);

    // Auto-expand first account when accounts load (only on initial load)
    const [hasAutoExpanded, setHasAutoExpanded] = useState(false);
    useEffect(() => {
        if (accounts.length > 0 && !hasAutoExpanded) {
            const firstAccountId = accounts[0].id.toString();
            setExpandedAccounts([firstAccountId]);
            setActiveFolder(`${firstAccountId}-inbox`);
            setHasAutoExpanded(true);
        }
    }, [accounts, hasAutoExpanded]);

    // Check for emailId in URL params and auto-select email
    useEffect(() => {
        const params = new URLSearchParams(window.location.search);
        const emailId = params.get('emailId');
        const accountId = params.get('accountId');

        if (emailId) {
            // Switch to mail module and select the email
            setActiveModule('mail');
            setSelectedEmailId(emailId);

            // Set folder if accountId is provided
            if (accountId && accounts.length > 0) {
                setExpandedAccounts(prev =>
                    prev.includes(accountId) ? prev : [...prev, accountId]
                );
                setActiveFolder(`${accountId}-INBOX`);
            }

            // Clean up URL after reading params
            window.history.replaceState({}, '', window.location.pathname);
        }
    }, [accounts]);

    // Close search filters dropdown and user menu when clicking outside
    useEffect(() => {
        const handleClickOutside = (event: MouseEvent) => {
            if (searchContainerRef.current && !searchContainerRef.current.contains(event.target as Node)) {
                setShowSearchFilters(false);
            }
            if (userMenuRef.current && !userMenuRef.current.contains(event.target as Node)) {
                setShowUserMenu(false);
            }
        };
        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, []);

    const loadAccounts = async () => {
        try {
            const data = await api.getAccounts();
            // Sort by ID ascending (account 1, 2, 3...)
            setAccounts(data.sort((a: MailAccount, b: MailAccount) => a.id - b.id));
        } catch (error) {
            console.error('Failed to load accounts:', error);
        }
    };

    const toggleAccount = (accountId: string) => {
        setExpandedAccounts(prev =>
            prev.includes(accountId)
                ? prev.filter(id => id !== accountId)
                : [...prev, accountId]
        );
    };

    const handleSelectEmail = (emailId: string) => {
        setSelectedEmailId(emailId);
    };

    const handleCloseMailDetail = useCallback(() => {
        setSelectedEmailId(null);
    }, []);

    const handleMailUpdate = useCallback(() => {
        setRefreshTrigger(Date.now());
    }, []);

    // Execute search
    const executeSearch = useCallback(async (query: string, filters: typeof searchFilters) => {
        const hasQuery = query.trim().length > 0;
        const hasFilters = filters.subject || filters.from || filters.to ||
            filters.dateFrom || filters.dateTo ||
            filters.hasAttachment || filters.unreadOnly ||
            filters.assignedTo || filters.replyStatus;

        if (!hasQuery && !hasFilters) {
            setSearchResults(null);
            return;
        }

        setIsSearching(true);
        try {
            const params: SearchParams = {};
            if (query.trim()) params.q = query.trim();
            if (filters.subject) params.subject = filters.subject;
            if (filters.from) params.from = filters.from;
            if (filters.to) params.to = filters.to;
            if (filters.dateFrom) params.dateFrom = filters.dateFrom;
            if (filters.dateTo) params.dateTo = filters.dateTo;
            if (filters.hasAttachment) params.hasAttachment = true;
            if (filters.unreadOnly) params.isRead = false;
            if (filters.assignedTo) params.assignedTo = filters.assignedTo;
            if (filters.replyStatus === 'replied') params.isReplied = true;
            if (filters.replyStatus === 'unreplied') params.isReplied = false;

            const result = await api.searchEmails(params);
            setSearchResults(result.results);
        } catch (error) {
            console.error('Search failed:', error);
            setSearchResults([]);
        } finally {
            setIsSearching(false);
        }
    }, []);

    // Debounced search on query change
    const handleSearchQueryChange = (value: string) => {
        setSearchQuery(value);

        // Clear previous timeout
        if (searchTimeoutRef.current) {
            clearTimeout(searchTimeoutRef.current);
        }

        // Debounce search execution
        searchTimeoutRef.current = setTimeout(() => {
            executeSearch(value, searchFilters);
        }, 300);
    };

    // Handle search filter changes
    const handleFilterChange = (key: keyof typeof searchFilters, value: string | boolean) => {
        setSearchFilters(prev => ({ ...prev, [key]: value }));
    };

    // Apply filters
    const handleApplyFilters = () => {
        executeSearch(searchQuery, searchFilters);
        setShowSearchFilters(false);
    };

    // Reset filters
    const handleResetFilters = () => {
        setSearchFilters({
            subject: '',
            from: '',
            to: '',
            dateFrom: '',
            dateTo: '',
            hasAttachment: false,
            unreadOnly: false,
            assignedTo: '',
            replyStatus: '',
        });
    };

    // Clear search
    const handleClearSearch = () => {
        setSearchQuery('');
        setSearchFilters({
            subject: '',
            from: '',
            to: '',
            dateFrom: '',
            dateTo: '',
            hasAttachment: false,
            unreadOnly: false,
            assignedTo: '',
            replyStatus: '',
        });
        setSearchResults(null);
        setShowSearchFilters(false);
    };

    // Check if any filters are active
    const hasActiveFilters = searchFilters.subject || searchFilters.from || searchFilters.to ||
        searchFilters.dateFrom || searchFilters.dateTo ||
        searchFilters.hasAttachment || searchFilters.unreadOnly ||
        searchFilters.assignedTo || searchFilters.replyStatus;

    return (
        <div className="app-shell">
            {/* Level 1 Sidebar: Global Icons */}
            <aside className="sidebar-l1">
                <div className="brand-icon">M</div>

                <nav className="l1-nav">
                    {/* 数据模块 - 所有人可见，但客服只能查看工单模块 */}
                    <L1Icon
                        icon={<LayoutDashboard size={22} />}
                        label="数据"
                        active={activeModule === 'dashboard'}
                        onClick={() => setActiveModule('dashboard')}
                    />
                    {/* 邮件模块 - 所有人可见 */}
                    <L1Icon
                        icon={<Mail size={22} />}
                        label="邮件"
                        active={activeModule === 'mail'}
                        onClick={() => setActiveModule('mail')}
                    />
                    {/* 以下模块 - 仅管理员可见 */}
                    {isAdmin && (
                        <>
                            <L1Icon
                                icon={<Settings size={22} />}
                                label="系统设置"
                                active={activeModule === 'config'}
                                onClick={() => setActiveModule('config')}
                            />
                            <L1Icon
                                icon={<Bot size={22} />}
                                label="AI"
                                active={activeModule === 'ai'}
                                onClick={() => setActiveModule('ai')}
                            />
                            <L1Icon
                                icon={<Users size={22} />}
                                label="人员"
                                active={activeModule === 'users'}
                                onClick={() => setActiveModule('users')}
                            />
                        </>
                    )}
                    {/* 公告按钮 - 所有角色可见，点击显示公告弹窗 */}
                    <L1Icon
                        icon={<Megaphone size={22} />}
                        label="公告"
                        active={showAnnouncement}
                        onClick={() => {
                            setForceShowAnnouncement(true);
                            setShowAnnouncement(true);
                        }}
                        badge={hasUnreadAnnouncement}
                    />
                </nav>

                <div className="l1-footer">
                    {/* Theme Toggle Button */}
                    <button
                        className="sidebar-toggle-btn-l1 theme-toggle"
                        onClick={toggleTheme}
                        title={theme === 'dark' ? '切换到浅色模式' : '切换到深色模式'}
                    >
                        {theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}
                    </button>

                    {/* Collapse/Expand Button - Only show for Mail module */}
                    {activeModule === 'mail' && (
                        <button
                            className="sidebar-toggle-btn-l1"
                            onClick={() => setSidebarCollapsed(!sidebarCollapsed)}
                            title={sidebarCollapsed ? '展开侧边栏' : '折叠侧边栏'}
                        >
                            {sidebarCollapsed ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}
                        </button>
                    )}
                </div>
            </aside>

            {/* Level 2 Sidebar: Context Navigation - Only show for Mail module */}
            {activeModule === 'mail' && (
                <aside className={`sidebar-l2 ${sidebarCollapsed ? 'collapsed' : ''}`}>
                    <div className="l2-header">
                        <h2>邮件中心</h2>
                    </div>

                    <div className="l2-content">
                        {/* 客服专属：我的任务 */}
                        {!isAdmin && (
                            <div className="nav-group my-tasks-group">
                                <div className="group-title-row">
                                    <span className="group-title">我的任务</span>
                                </div>
                                <L2Item
                                    icon={<ClipboardList size={14} />}
                                    label="待处理邮件"
                                    active={activeFolder === 'my-tasks'}
                                    onClick={() => setActiveFolder('my-tasks')}
                                />
                                <L2Item
                                    icon={<CheckCircle2 size={14} />}
                                    label="已处理邮件"
                                    active={activeFolder === 'my-processed'}
                                    onClick={() => setActiveFolder('my-processed')}
                                />
                            </div>
                        )}

                        <div className="nav-group">
                            <div className="group-title-row">
                                <span className="group-title">账号</span>
                                {isAdmin && (
                                    <button className="icon-btn-mini" title="添加邮箱">
                                        <Plus size={14} />
                                    </button>
                                )}
                            </div>

                            {accounts.map(account => {
                                const accountId = account.id.toString();
                                const isExpanded = expandedAccounts.includes(accountId);
                                return (
                                    <div key={account.id} className="account-group">
                                        <button
                                            className="account-header"
                                            onClick={() => toggleAccount(accountId)}
                                        >
                                            <div className="account-header-left">
                                                {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                                                <AtSign size={14} className="account-icon" />
                                                <span className="account-label">{account.email}</span>
                                            </div>
                                        </button>

                                        {isExpanded && (
                                            <div className="account-folders">
                                                {(account.folders || ['INBOX']).map((folderName: string) => {
                                                    const FolderIcon = getFolderIcon(folderName);
                                                    const folderId = `${accountId}-${folderName}`;
                                                    return (
                                                        <L2Item
                                                            key={folderId}
                                                            icon={<FolderIcon size={14} />}
                                                            label={folderName}
                                                            active={activeFolder === folderId}
                                                            onClick={() => setActiveFolder(folderId)}
                                                            nested
                                                        />
                                                    );
                                                })}
                                            </div>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                </aside>
            )}

            {/* Main Content Area */}
            <main className="main-stage">
                {activeModule === 'mail' && (
                    <header className="stage-header">
                        <div className="search-container" ref={searchContainerRef}>
                            <div className={`search-bar ${searchQuery || hasActiveFilters ? 'has-query' : ''}`}>
                                <Search size={16} className="search-icon" />
                                <input
                                    type="text"
                                    placeholder="搜索邮件（主题、发件人、内容...）"
                                    value={searchQuery}
                                    onChange={(e) => handleSearchQueryChange(e.target.value)}
                                    onFocus={() => setShowSearchFilters(false)}
                                />
                                <div className="search-actions">
                                    {(searchQuery || hasActiveFilters) && (
                                        <button
                                            className="search-clear-btn"
                                            onClick={handleClearSearch}
                                            title="清除搜索"
                                        >
                                            <X size={14} />
                                        </button>
                                    )}
                                    <button
                                        className={`search-filter-btn ${hasActiveFilters ? 'active' : ''}`}
                                        onClick={() => setShowSearchFilters(!showSearchFilters)}
                                        title="高级筛选"
                                    >
                                        <SlidersHorizontal size={14} />
                                    </button>
                                </div>
                            </div>

                            {/* Advanced Search Filters Dropdown */}
                            {showSearchFilters && (
                                <div className="search-dropdown">
                                    <div className="search-dropdown-header">
                                        <h4>高级搜索</h4>
                                        <button
                                            className="search-dropdown-close"
                                            onClick={() => setShowSearchFilters(false)}
                                        >
                                            <X size={14} />
                                        </button>
                                    </div>
                                    <div className="search-filters">
                                        <div className="search-filter-row">
                                            <span className="search-filter-label">主题</span>
                                            <input
                                                type="text"
                                                className="search-filter-input"
                                                placeholder="搜索邮件主题..."
                                                value={searchFilters.subject}
                                                onChange={(e) => handleFilterChange('subject', e.target.value)}
                                            />
                                        </div>
                                        <div className="search-filter-row">
                                            <span className="search-filter-label">发件人</span>
                                            <input
                                                type="text"
                                                className="search-filter-input"
                                                placeholder="发件人邮箱或名称..."
                                                value={searchFilters.from}
                                                onChange={(e) => handleFilterChange('from', e.target.value)}
                                            />
                                        </div>
                                        <div className="search-filter-row">
                                            <span className="search-filter-label">收件人</span>
                                            <input
                                                type="text"
                                                className="search-filter-input"
                                                placeholder="收件人邮箱..."
                                                value={searchFilters.to}
                                                onChange={(e) => handleFilterChange('to', e.target.value)}
                                            />
                                        </div>
                                        <div className="search-filter-row">
                                            <span className="search-filter-label">
                                                <Calendar size={14} /> 日期
                                            </span>
                                            <div className="search-date-inputs">
                                                <DateRangePicker
                                                    startDate={searchFilters.dateFrom}
                                                    endDate={searchFilters.dateTo}
                                                    onChange={(start, end) => {
                                                        handleFilterChange('dateFrom', start);
                                                        handleFilterChange('dateTo', end);
                                                    }}
                                                />
                                            </div>
                                        </div>
                                        <div className="search-checkbox-row">
                                            <label className="search-checkbox-label">
                                                <input
                                                    type="checkbox"
                                                    checked={searchFilters.hasAttachment}
                                                    onChange={(e) => handleFilterChange('hasAttachment', e.target.checked)}
                                                />
                                                仅含附件
                                            </label>
                                            <label className="search-checkbox-label">
                                                <input
                                                    type="checkbox"
                                                    checked={searchFilters.unreadOnly}
                                                    onChange={(e) => handleFilterChange('unreadOnly', e.target.checked)}
                                                />
                                                仅未读
                                            </label>
                                        </div>
                                        <div className="search-filter-row">
                                            <span className="search-filter-label">回复状态</span>
                                            <FilterDropdown
                                                value={searchFilters.replyStatus}
                                                onChange={(val) => handleFilterChange('replyStatus', val)}
                                                options={[
                                                    { value: '', label: '全部' },
                                                    { value: 'replied', label: '已回复' },
                                                    { value: 'unreplied', label: '未回复' },
                                                ]}
                                                placeholder="选择状态"
                                            />
                                        </div>
                                        <div className="search-filter-row">
                                            <span className="search-filter-label">分配客服</span>
                                            <FilterDropdown
                                                value={searchFilters.assignedTo}
                                                onChange={(val) => handleFilterChange('assignedTo', val)}
                                                options={[
                                                    { value: '', label: '全部' },
                                                    { value: 'unassigned', label: '未分配' },
                                                    ...filterAgents.map(agent => ({
                                                        value: String(agent.id),
                                                        label: agent.displayName,
                                                    })),
                                                ]}
                                                placeholder="选择客服"
                                            />
                                        </div>
                                    </div>
                                    <div className="search-dropdown-footer">
                                        <button className="search-reset-btn" onClick={handleResetFilters}>
                                            重置
                                        </button>
                                        <button className="search-apply-btn" onClick={handleApplyFilters}>
                                            应用筛选
                                        </button>
                                    </div>
                                </div>
                            )}
                        </div>

                        {/* Search Results Badge */}
                        {searchResults !== null && (
                            <div className="search-results-badge">
                                {isSearching ? (
                                    <span>搜索中...</span>
                                ) : (
                                    <>
                                        <span>找到 {searchResults.length} 封邮件</span>
                                        <button onClick={handleClearSearch} title="清除搜索">
                                            <X size={12} />
                                        </button>
                                    </>
                                )}
                            </div>
                        )}

                        <div className="stage-actions">
                            {/* User Menu */}
                            <div className="user-menu-container" ref={userMenuRef}>
                                <button
                                    className="user-menu-trigger"
                                    onClick={() => setShowUserMenu(!showUserMenu)}
                                    title={user.displayName}
                                >
                                    {user.avatar ? (
                                        <img src={user.avatar} alt={user.displayName} className="user-avatar-img" />
                                    ) : (
                                        <UserCircle size={24} />
                                    )}
                                    <span className="user-name">{user.displayName}</span>
                                </button>

                                {showUserMenu && (
                                    <div className="user-dropdown">
                                        <div className="user-dropdown-header">
                                            {user.avatar ? (
                                                <img src={user.avatar} alt={user.displayName} className="user-avatar-img large" />
                                            ) : (
                                                <UserCircle size={32} />
                                            )}
                                            <div className="user-info">
                                                <span className="user-display-name">{user.displayName}</span>
                                                <span className="user-role">
                                                    {user.role === 'superadmin' ? '管理员' :
                                                        user.department === 'operations' ? '运营组' :
                                                            user.department === 'support' ? '支持组' : '客服'}
                                                </span>
                                            </div>
                                        </div>
                                        <div className="user-dropdown-divider" />
                                        <button className="user-dropdown-item" onClick={() => { setShowProfileSettings(true); setShowUserMenu(false); }}>
                                            <Settings size={16} />
                                            个人信息设置
                                        </button>
                                        <div className="user-dropdown-divider" />
                                        <button className="user-dropdown-item logout" onClick={onLogout}>
                                            <LogOut size={16} />
                                            退出登录
                                        </button>
                                    </div>
                                )}
                            </div>
                        </div>
                    </header>
                )}

                <div className="stage-content">
                    <Suspense fallback={<div className="loading-spinner">加载中...</div>}>
                        {activeModule === 'mail' && (
                            <>
                                <MailList
                                    className={sidebarCollapsed ? 'collapsed' : ''}
                                    onSelectEmail={handleSelectEmail}
                                    accountId={activeFolder && !activeFolder.startsWith('my-') ? parseInt(activeFolder.split('-')[0]) : undefined}
                                    folder={activeFolder && !activeFolder.startsWith('my-') ? activeFolder.split('-')[1] : undefined}
                                    lastUpdate={refreshTrigger}
                                    searchResults={searchResults}
                                    isMyTasks={activeFolder === 'my-tasks'}
                                    isMyProcessed={activeFolder === 'my-processed'}
                                />
                                <MailDetail
                                    emailId={selectedEmailId}
                                    onClose={handleCloseMailDetail}
                                    onUpdate={handleMailUpdate}
                                    onReply={setReplyToEmail}
                                />
                            </>
                        )}
                        {activeModule === 'ai' && <AIConfig readOnly={user.department === 'operations'} />}
                        {activeModule === 'dashboard' && <Dashboard userRole={user.role as 'superadmin' | 'admin' | 'agent'} userDepartment={user.department} />}
                        {activeModule === 'config' && <MailConfig onAccountsChange={loadAccounts} />}
                        {activeModule === 'users' && <UserManagement />}
                    </Suspense>
                </div>
            </main>

            {/* Reply Editor - Rendered at Shell level to persist across email selection changes */}
            {replyToEmail && (
                <RichReplyEditor
                    email={replyToEmail}
                    onClose={() => setReplyToEmail(null)}
                    onSent={() => {
                        handleMailUpdate();
                        setReplyToEmail(null);
                    }}
                />
            )}

            <AnnouncementModal
                isOpen={showAnnouncement}
                forceShow={forceShowAnnouncement}
                onClose={() => {
                    setShowAnnouncement(false);
                    setForceShowAnnouncement(false);
                    setHasUnreadAnnouncement(false);
                }}
            />

            <ProfileSettings
                isOpen={showProfileSettings}
                onClose={() => setShowProfileSettings(false)}
                user={user}
                onUserUpdate={(updatedUser) => {
                    setUser(updatedUser);
                    localStorage.setItem('user', JSON.stringify(updatedUser));
                }}
            />
        </div>
    );
}

// Sub-components
type L1IconProps = { icon: ReactNode; label: string; active?: boolean; onClick: () => void; badge?: boolean };
function L1Icon({ icon, label, active, onClick, badge }: L1IconProps) {
    return (
        <button
            className={`l1-btn ${active ? 'active' : ''}`}
            onClick={onClick}
            title={label}
        >
            {icon}
            {badge && <span className="l1-badge" />}
        </button>
    );
}

function L2Item({ icon, label, count, active, onClick, nested }: { icon?: ReactNode; label: string; count?: number; active?: boolean; onClick: () => void; nested?: boolean; }) {
    return (
        <button
            className={`l2-item ${active ? 'active' : ''} ${nested ? 'nested' : ''}`}
            onClick={onClick}
        >
            <div className="l2-item-main">
                {icon && <span className="item-icon">{icon}</span>}
                <span className="item-label">{label}</span>
            </div>
            {count !== undefined && count > 0 && <span className="item-count">{count}</span>}
        </button>
    );
}

// 自定义筛选下拉框组件

interface FilterDropdownOption {
    value: string;
    label: string;
}

interface FilterDropdownProps {
    value: string;
    onChange: (value: string) => void;
    options: FilterDropdownOption[];
    placeholder?: string;
}

function FilterDropdown({ value, onChange, options, placeholder }: FilterDropdownProps) {
    const [isOpen, setIsOpen] = useState(false);
    const dropdownRef = useRef<HTMLDivElement>(null);

    const selectedOption = options.find(opt => opt.value === value);
    const displayLabel = selectedOption?.label || placeholder || '选择';

    // 点击外部关闭
    useEffect(() => {
        const handleClickOutside = (event: MouseEvent) => {
            if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
                setIsOpen(false);
            }
        };
        if (isOpen) {
            document.addEventListener('mousedown', handleClickOutside);
        }
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, [isOpen]);

    return (
        <div className="filter-dropdown" ref={dropdownRef}>
            <button
                type="button"
                className={`filter-dropdown-trigger ${isOpen ? 'open' : ''}`}
                onClick={() => setIsOpen(!isOpen)}
            >
                <span className="filter-dropdown-label">{displayLabel}</span>
                <ChevronDown size={14} className={`filter-dropdown-arrow ${isOpen ? 'open' : ''}`} />
            </button>
            {isOpen && (
                <div className="filter-dropdown-menu">
                    <div className="filter-dropdown-header">选择{placeholder?.replace('选择', '') || '选项'}</div>
                    {options.map(option => (
                        <button
                            key={option.value}
                            type="button"
                            className={`filter-dropdown-item ${value === option.value ? 'selected' : ''}`}
                            onClick={() => {
                                onChange(option.value);
                                setIsOpen(false);
                            }}
                        >
                            <span className="filter-dropdown-item-label">{option.label}</span>
                            {value === option.value && <Check size={16} className="filter-dropdown-check" />}
                        </button>
                    ))}
                </div>
            )}
        </div>
    );
}
