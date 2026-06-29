import { useState, useEffect, useCallback, useRef, lazy, Suspense } from 'react';
import type { ReactNode } from 'react';
import DateRangePicker from './DateRangePicker';
import {
    LayoutDashboard,
    Mail,
    Settings,
    Bot,
    Reply,
    Users,
    ClipboardCheck,
    Inbox,
    Send,
    Trash2,
    Archive,
    FileX,
    ClipboardList,
    CheckCircle2,
    Search,
    ChevronDown,
    PanelLeftClose,
    PanelLeftOpen,
    X,
    SlidersHorizontal,
    Calendar,
    Megaphone,
    Check,
    UserCircle,
    LogOut,
} from 'lucide-react';
import MailList from './MailList';
import RichReplyEditor from './RichReplyEditor';
import { AnnouncementModal } from './AnnouncementModal';
import ProfileSettings from './ProfileSettings';
import { canAccessAutoReply as canAccessAutoReplyForUser, canManageReplyFaq, canUseReplyFaq } from '../utils/replyFaqPermissions';
// Lazy load large components for better performance
const MailDetail = lazy(() => import('./MailDetail'));
const AIConfig = lazy(() => import('./AIConfig'));
const AutoReplyConsole = lazy(() => import('./AutoReplyConsole'));
const MailConfig = lazy(() => import('./MailConfig'));
const UserManagement = lazy(() => import('./UserManagement'));
const Dashboard = lazy(() => import('./Dashboard'));
const ReplyAudit = lazy(() => import('./ReplyAudit'));
const ReplyFaqConfig = lazy(() => import('./ReplyFaqConfig'));
import { api } from '../api/client';
import type { MailAccount, Email, SearchParams, SearchResult } from '../api/client';
import type { User } from '../App';
import { getAccountTabLabel } from '../utils/accountDisplay';
import './Shell.css';

const getFolderSortRank = (folderName: string) => {
    const lower = folderName.toLowerCase();
    if (lower === 'inbox' || lower.includes('收件')) return 0;
    if (lower.includes('sent') || folderName.includes('已发送')) return 1;
    if (lower.includes('archive') || folderName.includes('归档')) return 2;
    if (lower.includes('trash') || folderName.includes('删除')) return 3;
    if (lower.includes('spam') || lower.includes('junk') || folderName.includes('垃圾')) return 4;
    if (lower.includes('draft') || folderName.includes('草稿')) return 5;
    return 99;
};

const sortMailFolders = (folders: string[]) => {
    return [...folders].sort((a, b) => {
        const rankDelta = getFolderSortRank(a) - getFolderSortRank(b);
        if (rankDelta !== 0) return rankDelta;
        return getFolderTabLabel(a).localeCompare(getFolderTabLabel(b), 'zh-CN');
    });
};

const getFolderTabLabel = (folderName: string) => {
    const lower = folderName.toLowerCase();
    if (lower === 'inbox' || lower.includes('收件')) return '收件';
    if (lower.includes('archive') || folderName.includes('归档')) return '归档';
    if (lower.includes('spam') || lower.includes('junk') || folderName.includes('垃圾')) return '垃圾';
    if (lower.includes('trash') || folderName.includes('删除')) return '删除';
    if (lower.includes('sent') || folderName.includes('已发送')) return '已发';
    if (lower.includes('draft') || folderName.includes('草稿')) return '草稿';
    return folderName;
};

const getFolderIcon = (folderName: string) => {
    const lower = folderName.toLowerCase();
    if (lower === 'inbox' || lower.includes('收件')) return Inbox;
    if (lower.includes('archive') || folderName.includes('归档')) return Archive;
    if (lower.includes('sent') || folderName.includes('已发送')) return Send;
    if (lower.includes('spam') || lower.includes('junk') || folderName.includes('垃圾')) return FileX;
    if (lower.includes('trash') || folderName.includes('删除')) return Trash2;
    return Mail;
};

interface ShellProps {
    user: User;
    onLogout: () => void;
}

const SEARCH_PAGE_SIZE = 100;
const DEFAULT_WORKFLOW_CUTOVER_DATE = '2025-12-18';
type ActiveModule = 'dashboard' | 'mail' | 'replyAudit' | 'config' | 'ai' | 'autoReply' | 'users' | 'announcement' | 'faq';
const ACTIVE_MODULES: ActiveModule[] = ['dashboard', 'mail', 'replyAudit', 'config', 'ai', 'autoReply', 'users', 'announcement', 'faq'];

export default function Shell({ user: initialUser, onLogout }: ShellProps) {
    const [currentUser, setCurrentUser] = useState(initialUser);
    const user = currentUser;
    // superadmin、运营组、支持组都有管理权限（兼容旧 admin 角色）
    const isAdmin = user.role === 'superadmin' || user.role === 'admin' ||
        user.department === 'operations' || user.department === 'support';
    const canAccessAutoReply = canAccessAutoReplyForUser(user);
    const canAccessReplyAudit = user.role === 'superadmin' || user.department === 'support';
    const canUseFaqInReply = canUseReplyFaq(user);
    const canManageFaq = canManageReplyFaq(user);

    // Persist active module in localStorage
    const [activeModule, setActiveModule] = useState<ActiveModule>(() => {
        const saved = localStorage.getItem('activeModule');
        if (saved && ACTIVE_MODULES.includes(saved as ActiveModule)) {
            // Non-admin users can access 'mail' and 'dashboard' only
            if (!isAdmin && !['mail', 'dashboard'].includes(saved)) return 'mail';
            if (saved === 'autoReply' && !canAccessAutoReply) return 'mail';
            if (saved === 'replyAudit' && !canAccessReplyAudit) return 'mail';
            if (saved === 'faq' && !canManageFaq) return 'mail';
            return saved as ActiveModule;
        }
        return 'mail';
    });
    const [accounts, setAccounts] = useState<MailAccount[]>([]);
    const [activeFolder, setActiveFolder] = useState('');
    const [selectedEmailId, setSelectedEmailId] = useState<string | null>(null);
    const [refreshTrigger, setRefreshTrigger] = useState(0);
    const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
    const [hasAutoExpanded, setHasAutoExpanded] = useState(false);

    // Search state
    const [searchQuery, setSearchQuery] = useState('');
    const [showSearchFilters, setShowSearchFilters] = useState(false);
    const [searchResults, setSearchResults] = useState<SearchResult | null>(null);
    const [isSearching, setIsSearching] = useState(false);
    const [isSearchingMore, setIsSearchingMore] = useState(false);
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
        handlingStatus: '',
    });
    const searchContainerRef = useRef<HTMLDivElement>(null);
    const searchTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const [searchDropdownPos, setSearchDropdownPos] = useState<{ top: number; left: number } | null>(null);
    const userMenuRef = useRef<HTMLDivElement>(null);
    const [showUserMenu, setShowUserMenu] = useState(false);
    const [showProfileSettings, setShowProfileSettings] = useState(false);

    // Agents list for filter dropdown
    const [filterAgents, setFilterAgents] = useState<{ id: number; displayName: string }[]>([]);

    // Announcement state
    const [showAnnouncement, setShowAnnouncement] = useState(false);
    const [forceShowAnnouncement, setForceShowAnnouncement] = useState(false); // For manual open
    const [hasUnreadAnnouncement, setHasUnreadAnnouncement] = useState(false);

    useEffect(() => {
        setCurrentUser(initialUser);
    }, [initialUser]);

    useEffect(() => {
        if (activeModule === 'faq' && !canManageFaq) {
            setActiveModule('mail');
        }
    }, [activeModule, canManageFaq]);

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

    // Apply the single v2 theme.
    useEffect(() => {
        document.documentElement.setAttribute('data-theme', 'light');
        localStorage.setItem('theme', 'light');
    }, []);

    // Persist activeModule to localStorage
    useEffect(() => {
        localStorage.setItem('activeModule', activeModule);
    }, [activeModule]);

    // Load accounts from API
    useEffect(() => {
        loadAccounts();
        // Load agents for filter dropdown
        api.getAgents().then(setFilterAgents).catch(console.error);
    }, []);

    // Close search filters dropdown when clicking outside
    useEffect(() => {
        const handleClickOutside = (event: MouseEvent) => {
            if (searchContainerRef.current && !searchContainerRef.current.contains(event.target as Node)) {
                setShowSearchFilters(false);
            }
        };
        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, []);

    useEffect(() => {
        const handleClickOutside = (event: MouseEvent) => {
            if (userMenuRef.current && !userMenuRef.current.contains(event.target as Node)) {
                setShowUserMenu(false);
            }
        };
        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, []);

    // Compute fixed position for search dropdown to escape sidebar overflow:hidden
    useEffect(() => {
        if (showSearchFilters && searchContainerRef.current) {
            const rect = searchContainerRef.current.getBoundingClientRect();
            setSearchDropdownPos({ top: rect.bottom + 4, left: rect.left });
        } else {
            setSearchDropdownPos(null);
        }
    }, [showSearchFilters]);

    const loadAccounts = async () => {
        try {
            const data = await api.getAccounts();
            // Sort by ID ascending (account 1, 2, 3...)
            setAccounts(data.sort((a: MailAccount, b: MailAccount) => a.id - b.id));
        } catch (error) {
            console.error('Failed to load accounts:', error);
        }
    };

    const handleSelectEmail = (emailId: string) => {
        setSelectedEmailId(emailId);
    };

    const handleCloseMailDetail = useCallback(() => {
        setSelectedEmailId(null);
    }, []);

    const getActiveAccountContext = useCallback(() => {
        if (!activeFolder || activeFolder.startsWith('my-')) return null;
        // "all-FOLDERNAME" format: cross-account folder filter
        if (activeFolder.startsWith('all-')) {
            return { accountId: null, folderName: activeFolder.slice(4) };
        }

        const separatorIndex = activeFolder.indexOf('-');
        if (separatorIndex <= 0) return null;

        const accountId = Number.parseInt(activeFolder.slice(0, separatorIndex), 10);
        const folderName = activeFolder.slice(separatorIndex + 1);
        if (!Number.isFinite(accountId) || !folderName) return null;

        return { accountId, folderName };
    }, [activeFolder]);

    const resolveInboxFolderForAccount = useCallback((accountId: number) => {
        const account = accounts.find(item => item.id === accountId);
        const folders = account?.folders || [];
        const inboxFolder = folders.find((folderName: string) => {
            const lower = folderName.toLowerCase();
            return lower === 'inbox' || lower.includes('收件');
        });
        return inboxFolder || 'INBOX';
    }, [accounts]);

    const handleNavigateFromReplyAudit = useCallback((emailId: number, accountId: number) => {
        setSelectedEmailId(String(emailId));
        setActiveModule('mail');
        if (accountId) {
            setActiveFolder(`${accountId}-${resolveInboxFolderForAccount(accountId)}`);
        }
    }, [resolveInboxFolderForAccount]);

    // Auto-select the first account inbox when accounts load.
    useEffect(() => {
        if (accounts.length > 0 && !hasAutoExpanded) {
            const firstAccountId = accounts[0].id.toString();
            setActiveFolder(`${firstAccountId}-${resolveInboxFolderForAccount(accounts[0].id)}`);
            setHasAutoExpanded(true);
        }
    }, [accounts, hasAutoExpanded, resolveInboxFolderForAccount]);

    // Check for emailId in URL params and auto-select email.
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
                const parsedAccountId = Number.parseInt(accountId, 10);
                if (Number.isFinite(parsedAccountId)) {
                    setActiveFolder(`${accountId}-${resolveInboxFolderForAccount(parsedAccountId)}`);
                }
            }

            // Clean up URL after reading params
            window.history.replaceState({}, '', window.location.pathname);
        }
    }, [accounts, resolveInboxFolderForAccount]);

    const buildSearchParams = useCallback((query: string, filters: typeof searchFilters): SearchParams => {
        const params: SearchParams = {
            limit: SEARCH_PAGE_SIZE,
            offset: 0,
        };
        const accountContext = getActiveAccountContext();
        const hasWorkflowFilters = Boolean(filters.replyStatus || filters.handlingStatus || filters.assignedTo);
        let effectiveDateFrom = filters.dateFrom;
        const effectiveDateTo = filters.dateTo;

        if (hasWorkflowFilters) {
            if (!effectiveDateFrom || effectiveDateFrom < DEFAULT_WORKFLOW_CUTOVER_DATE) {
                effectiveDateFrom = DEFAULT_WORKFLOW_CUTOVER_DATE;
            }
        }

        if (query.trim()) params.q = query.trim();
        if (filters.subject) params.subject = filters.subject;
        if (filters.from) params.from = filters.from;
        if (filters.to) params.to = filters.to;
        if (effectiveDateFrom) params.dateFrom = effectiveDateFrom;
        if (effectiveDateTo) params.dateTo = effectiveDateTo;
        if (filters.hasAttachment) params.hasAttachment = true;
        if (filters.unreadOnly) params.isRead = false;
        if (filters.assignedTo) params.assignedTo = filters.assignedTo;
        if (filters.replyStatus === 'replied') params.isReplied = true;
        if (filters.replyStatus === 'unreplied') params.isReplied = false;
        if (filters.handlingStatus) params.handlingStatus = filters.handlingStatus;

        if (accountContext) {
            if (accountContext.accountId !== null) {
                params.accountId = accountContext.accountId;
            }

            // Workflow filters are defined around inbox processing, so keep them scoped to the current account's inbox.
            if (hasWorkflowFilters && accountContext.accountId !== null) {
                params.folder = resolveInboxFolderForAccount(accountContext.accountId);
            }
        }

        return params;
    }, [getActiveAccountContext, resolveInboxFolderForAccount]);

    // Execute search
    const executeSearch = useCallback(async (query: string, filters: typeof searchFilters, options: { append?: boolean; offset?: number } = {}) => {
        const hasQuery = query.trim().length > 0;
        const hasFilters = filters.subject || filters.from || filters.to ||
            filters.dateFrom || filters.dateTo ||
            filters.hasAttachment || filters.unreadOnly ||
            filters.assignedTo || filters.replyStatus || filters.handlingStatus;

        if (!hasQuery && !hasFilters) {
            setSearchResults(null);
            return;
        }

        const append = Boolean(options.append);
        if (append) {
            setIsSearchingMore(true);
        } else {
            setIsSearching(true);
        }
        try {
            const params = buildSearchParams(query, filters);
            params.offset = Math.max(0, options.offset || 0);

            const result = await api.searchEmails(params);
            setSearchResults(previous => {
                if (!append || !previous) return result;
                return {
                    ...result,
                    results: [...previous.results, ...result.results],
                };
            });
        } catch (error) {
            console.error('Search failed:', error);
            setSearchResults({
                results: [],
                count: 0,
                limit: SEARCH_PAGE_SIZE,
                offset: 0,
                query: buildSearchParams(query, filters),
            });
        } finally {
            if (append) {
                setIsSearchingMore(false);
            } else {
                setIsSearching(false);
            }
        }
    }, [buildSearchParams]);

    const handleMailUpdate = useCallback(() => {
        setRefreshTrigger(Date.now());
        if (searchResults !== null) {
            void executeSearch(searchQuery, searchFilters);
        }
    }, [executeSearch, searchFilters, searchQuery, searchResults]);

    const handleLoadMoreSearchResults = useCallback(() => {
        if (!searchResults) return;
        if (isSearchingMore) return;
        if (searchResults.results.length >= searchResults.count) return;

        executeSearch(searchQuery, searchFilters, {
            append: true,
            offset: searchResults.results.length,
        });
    }, [executeSearch, isSearchingMore, searchFilters, searchQuery, searchResults]);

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
            handlingStatus: '',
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
            handlingStatus: '',
        });
        setSearchResults(null);
        setShowSearchFilters(false);
    };

    // Check if any filters are active
    const hasActiveFilters = searchFilters.subject || searchFilters.from || searchFilters.to ||
        searchFilters.dateFrom || searchFilters.dateTo ||
        searchFilters.hasAttachment || searchFilters.unreadOnly ||
        searchFilters.assignedTo || searchFilters.replyStatus || searchFilters.handlingStatus;
    const activeAccountContext = getActiveAccountContext();
    const activeAccountId = activeAccountContext?.accountId;
    const activeMailFolder = activeAccountContext?.folderName;
    const activeAccount = activeAccountId ? accounts.find(account => account.id === activeAccountId) : null;
    // Standard folders to show in "全部" mode (cross-account)
    const ALL_MODE_FOLDERS = ['INBOX', 'SENT', 'ARCHIVE', 'TRASH', 'Junk', 'Drafts'];
    const visibleFolders = sortMailFolders(activeAccount?.folders?.length ? activeAccount.folders : ALL_MODE_FOLDERS);
    const activeMailScope = activeFolder.startsWith('my-')
        ? activeFolder
        : activeAccountId ? activeAccountId.toString() : 'all';

    const handleSelectAllMail = () => {
        setActiveFolder('');
        setSearchResults(null);
    };

    const handleSelectAccountTab = (account: MailAccount) => {
        const accountId = account.id.toString();
        setActiveFolder(`${accountId}-${resolveInboxFolderForAccount(account.id)}`);
        setSearchResults(null);
    };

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
                    {canAccessReplyAudit && (
                        <L1Icon
                            icon={<ClipboardCheck size={22} />}
                            label="回复审计"
                            active={activeModule === 'replyAudit'}
                            onClick={() => setActiveModule('replyAudit')}
                        />
                    )}
                    {canManageFaq && (
                        <L1Icon
                            icon={<ClipboardList size={22} />}
                            label="FAQ"
                            active={activeModule === 'faq'}
                            onClick={() => setActiveModule('faq')}
                        />
                    )}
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
                            {canAccessAutoReply && (
                                <L1Icon
                                    icon={<Reply size={22} />}
                                    label="自动回复"
                                    active={activeModule === 'autoReply'}
                                    onClick={() => setActiveModule('autoReply')}
                                />
                            )}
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
                                        <span className="user-role">
                                            {user.role === 'superadmin' ? '管理员' :
                                                user.department === 'operations' ? '运营组' :
                                                    user.department === 'support' ? '支持组' : '客服'}
                                        </span>
                                    </div>
                                </div>
                                <div className="user-dropdown-divider" />
                                <button
                                    type="button"
                                    className="user-dropdown-item"
                                    onClick={() => {
                                        setShowProfileSettings(true);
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
                    <div className="l2-mail-panel">
                        <div className="mail-scope-tabs" aria-label="邮箱账号">
                            <button
                                type="button"
                                className={`mail-scope-tab ${activeMailScope === 'all' ? 'active' : ''}`}
                                onClick={handleSelectAllMail}
                            >
                                全部
                            </button>
                            {accounts.map(account => (
                                <button
                                    key={account.id}
                                    type="button"
                                    className={`mail-scope-tab ${activeMailScope === account.id.toString() ? 'active' : ''}`}
                                    title={account.email}
                                    onClick={() => handleSelectAccountTab(account)}
                                >
                                    {getAccountTabLabel(account)}
                                </button>
                            ))}
                        </div>

                        <div className="l2-search-container" ref={searchContainerRef}>
                            <div className={`search-bar compact ${searchQuery || hasActiveFilters ? 'has-query' : ''}`}>
                                <Search size={15} className="search-icon" />
                                <input
                                    type="text"
                                    placeholder="搜索邮件（含发件人、收件人、抄送、正文、备注）"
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

                            {showSearchFilters && searchDropdownPos && (
                                <div
                                    className="search-dropdown l2-search-dropdown"
                                    style={{ position: 'fixed', top: searchDropdownPos.top, left: searchDropdownPos.left }}
                                >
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
                                            <span className="search-filter-label">回复/处理</span>
                                            <FilterDropdown
                                                value={searchFilters.replyStatus}
                                                onChange={(val) => handleFilterChange('replyStatus', val)}
                                                options={[
                                                    { value: '', label: '全部' },
                                                    { value: 'replied', label: '已回复/已处理' },
                                                    { value: 'unreplied', label: '未回复/未处理' },
                                                ]}
                                                placeholder="选择状态"
                                            />
                                        </div>
                                        <div className="search-filter-row">
                                            <span className="search-filter-label">处理状态</span>
                                            <FilterDropdown
                                                value={searchFilters.handlingStatus}
                                                onChange={(val) => handleFilterChange('handlingStatus', val)}
                                                options={[
                                                    { value: '', label: '全部' },
                                                    { value: 'replied_closed', label: '回复-完结' },
                                                    { value: 'replied_followup', label: '回复-跟进' },
                                                    { value: 'pending_verification', label: '等待核实' },
                                                    { value: 'on_hold', label: '挂起' },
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

                        {searchResults !== null && (
                            <div className="search-results-badge l2-search-results-badge">
                                {isSearching ? (
                                    <span>搜索中...</span>
                                ) : (
                                    <>
                                        <span>{searchResults.count} 封</span>
                                        <button onClick={handleClearSearch} title="清除搜索">
                                            <X size={12} />
                                        </button>
                                    </>
                                )}
                            </div>
                        )}

                        {!isAdmin && (
                            <>
                                <div className="l2-section-label">我的工作</div>
                                <div className="mail-task-strip" aria-label="我的工作队列">
                                    <button
                                        type="button"
                                        className={`mail-task-chip ${activeFolder === 'my-tasks' ? 'active' : ''}`}
                                        onClick={() => setActiveFolder('my-tasks')}
                                    >
                                        <ClipboardList size={13} />
                                        待处理
                                    </button>
                                    <button
                                        type="button"
                                        className={`mail-task-chip ${activeFolder === 'my-processed' ? 'active' : ''}`}
                                        onClick={() => setActiveFolder('my-processed')}
                                    >
                                        <CheckCircle2 size={13} />
                                        已处理
                                    </button>
                                </div>
                            </>
                        )}

                        <div className="l2-section-label">文件夹</div>
                        <div className="mail-folder-strip" aria-label="邮箱文件夹">
                            {visibleFolders.map(folderName => {
                                const folderId = activeAccount
                                    ? `${activeAccount.id}-${folderName}`
                                    : `all-${folderName}`;
                                const FolderIcon = getFolderIcon(folderName);
                                const isActive = activeMailFolder === folderName ||
                                    (!activeAccount && activeFolder === folderId) ||
                                    (!activeAccount && !activeFolder && folderName === 'INBOX');
                                return (
                                    <button
                                        key={folderId}
                                        type="button"
                                        className={`mail-folder-chip ${isActive ? 'active' : ''}`}
                                        onClick={() => setActiveFolder(folderId)}
                                        title={folderName}
                                    >
                                        <FolderIcon size={13} />
                                        {getFolderTabLabel(folderName)}
                                    </button>
                                );
                            })}
                        </div>

                        <MailList
                            className="embedded compact"
                            onSelectEmail={handleSelectEmail}
                            accountId={activeMailFolder && activeAccountId ? activeAccountId : undefined}
                            folder={activeMailFolder || undefined}
                            lastUpdate={refreshTrigger}
                            searchResults={searchResults}
                            onLoadMoreSearchResults={handleLoadMoreSearchResults}
                            searchLoadingMore={isSearchingMore}
                            isMyTasks={activeFolder === 'my-tasks'}
                            isMyProcessed={activeFolder === 'my-processed'}
                            externalSelectedId={selectedEmailId}
                        />
                    </div>
                </aside>
            )}

            {/* Main Content Area */}
            <main className={`main-stage ${activeModule === 'autoReply' ? 'main-stage-auto-reply' : ''}`}>
                <div className="stage-content">
                    <Suspense fallback={<div className="loading-spinner">加载中...</div>}>
                        {activeModule === 'mail' && (
                            <>
                                <MailDetail
                                    emailId={selectedEmailId}
                                    onClose={handleCloseMailDetail}
                                    onUpdate={handleMailUpdate}
                                    onReply={setReplyToEmail}
                                    onNavigateEmail={handleSelectEmail}
                                />
                            </>
                        )}
                        {activeModule === 'ai' && <AIConfig readOnly={user.department === 'operations'} />}
                        {activeModule === 'autoReply' && canAccessAutoReply && <AutoReplyConsole />}
                        {activeModule === 'dashboard' && (
                            <Dashboard
                                userRole={user.role as 'superadmin' | 'admin' | 'agent'}
                                userDepartment={user.department}
                                onOpenEmail={handleNavigateFromReplyAudit}
                            />
                        )}
                        {activeModule === 'replyAudit' && canAccessReplyAudit && <ReplyAudit onNavigateEmail={handleNavigateFromReplyAudit} />}
                        {activeModule === 'faq' && canManageFaq && <ReplyFaqConfig accounts={accounts} />}
                        {activeModule === 'config' && <MailConfig onAccountsChange={loadAccounts} />}
                        {activeModule === 'users' && <UserManagement />}
                    </Suspense>
                </div>
            </main>

            {/* Reply Editor - Rendered at Shell level to persist across email selection changes */}
            {replyToEmail && (
                <RichReplyEditor
                    key={replyToEmail.id}
                    email={replyToEmail}
                    canUseReplyFaq={canUseFaqInReply}
                    canManageReplyFaq={canManageFaq}
                    onClose={() => setReplyToEmail(null)}
                    onSent={() => {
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
                    setCurrentUser(updatedUser);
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
