import type { PatchHandler } from './mailPages';
import { useLayoutEffect, useState, useEffect, useCallback, useRef, lazy, Suspense } from 'react';
import { BookOpen, CheckCircle2, SquarePen, X } from 'lucide-react';
import KnowledgePanel from './KnowledgePanel';
import EditorLoading from './EditorLoading';
import KnowledgeFloating from './KnowledgeFloating';
import KnowledgeDock from './KnowledgeDock';
import { readDockWidth, readLayoutPref, resolveKnowledgeLayout, writeLayoutPref } from '../utils/knowledgeLayout';
import type { KnowledgeLayoutPref } from '../utils/knowledgeLayout';
import { AnnouncementModal } from './AnnouncementModal';
import ProfileSettings from './ProfileSettings';
import {
    hasEffectivePermission,
    hasKnowledgeChatPermission,
    isAiReplyFeatureEnabled,
    isBotNotificationFeatureEnabled,
    isKnowledgeFeatureEnabled,
    useAuthorization,
} from '../auth/authorization';
import { api } from '../api/client';
import { knowledgeBusinessLine } from '../utils/knowledgeReply';
import type { MailAccount, Email } from '../api/client';
import { ACCOUNT_LIST_REFRESH_EVENT, shouldResetMailFolderForAccounts } from '../utils/accountLifecycle';
import {
    ALL_MODE_FOLDERS,
    parseActiveAccountContext,
    resolveInboxFolderForAccount,
    resolveSentFolderForAccount,
    sortMailFolders,
} from './shell/folderHelpers';
import ShellL1Sidebar from './shell/ShellL1Sidebar';
import ShellMailSidebar from './shell/ShellMailSidebar';
import { ACTIVE_MODULES, type ActiveModule } from './shell/types';
import { useShellAnnouncement } from './shell/useShellAnnouncement';
import { useShellMailSearch } from './shell/useShellMailSearch';
import './Shell.css';

// Lazy load large components for better performance
const pageLoaders = {
    MailDetail: () => import('./MailDetail'),
    RichReplyEditor: () => import('./RichReplyEditor'),
    ComposeWorkspace: () => import('./ComposeWorkspace'),
    AIConfig: () => import('./AIConfig'),
    AiReplyConsole: () => import('./AiReplyConsole'),
    MailConfig: () => import('./MailConfig'),
    BotNotificationConfig: () => import('./BotNotificationConfig'),
    UserManagement: () => import('./UserManagement'),
    Dashboard: () => import('./Dashboard'),
    ReplyAudit: () => import('./ReplyAudit'),
    ReplyFaqConfig: () => import('./ReplyFaqConfig'),
    KnowledgeAdmin: () => import('./KnowledgeAdmin'),
};
const MailDetail = lazy(pageLoaders.MailDetail);
const RichReplyEditor = lazy(pageLoaders.RichReplyEditor);
const ComposeWorkspace = lazy(pageLoaders.ComposeWorkspace);
const AIConfig = lazy(pageLoaders.AIConfig);
const AiReplyConsole = lazy(pageLoaders.AiReplyConsole);
const MailConfig = lazy(pageLoaders.MailConfig);
const BotNotificationConfig = lazy(pageLoaders.BotNotificationConfig);
const UserManagement = lazy(pageLoaders.UserManagement);
const Dashboard = lazy(pageLoaders.Dashboard);
const ReplyAudit = lazy(pageLoaders.ReplyAudit);
const ReplyFaqConfig = lazy(pageLoaders.ReplyFaqConfig);
const KnowledgeAdmin = lazy(pageLoaders.KnowledgeAdmin);

const modulePageLoaders: Partial<Record<ActiveModule, () => Promise<unknown>>> = {
    dashboard: pageLoaders.Dashboard,
    mail: pageLoaders.MailDetail,
    replyAudit: pageLoaders.ReplyAudit,
    faq: pageLoaders.ReplyFaqConfig,
    knowledgeConfig: pageLoaders.KnowledgeAdmin,
    config: pageLoaders.MailConfig,
    botNotification: pageLoaders.BotNotificationConfig,
    ai: pageLoaders.AIConfig,
    aiReply: pageLoaders.AiReplyConsole,
    users: pageLoaders.UserManagement,
};

interface ShellProps {
    onLogout: () => void;
}

export default function Shell({ onLogout }: ShellProps) {
    const { user, status: authorizationStatus, hasPermission, refresh } = useAuthorization();
    const primaryGroupKind = user?.authorization.group?.kind;
    const canViewMyWork = hasPermission('email:view')
        && (primaryGroupKind === 'customer_service' || primaryGroupKind === 'support');
    const canAccessReplyAudit = hasPermission('reply-audit:view');
    const canUseFaqInReply = hasPermission('reply-faq:use');
    const canManageFaq = hasPermission('reply-faq:manage');
    const canUseAiAssist = hasPermission('ai:assist:use');
    const canComposeEmail = hasPermission('email:compose');
    const canAccessConfig = hasPermission('mail-account:manage');
    const canAccessBotNotification = isBotNotificationFeatureEnabled(user) && hasPermission('notification:manage');
    const canAccessAiConfig = hasPermission('ai:config:view');
    const canManageAiConfig = hasPermission('ai:config:manage');
    // Reply suggestions console is available to root knowledge administrators when enabled.
    const canAccessAiReply = isAiReplyFeatureEnabled(user) && authorizationStatus === 'ready' && user?.authorization.isRoot === true && hasEffectivePermission(user, 'knowledge:config:manage');
    const canAccessUsers = hasPermission('personnel:view');
    const canManageKnowledgeConfig = isKnowledgeFeatureEnabled(user) && authorizationStatus === 'ready' && user?.authorization.isRoot === true && hasEffectivePermission(user, 'knowledge:config:manage');
    const canAccessAdminArea = canAccessConfig || canAccessBotNotification || canAccessAiConfig || canAccessAiReply || canAccessUsers || canManageKnowledgeConfig;

    const canAccessModule = useCallback((module: ActiveModule) => {
        if (module === 'dashboard' || module === 'mail' || module === 'announcement') return true;
        if (module === 'replyAudit') return canAccessReplyAudit;
        if (module === 'faq') return canManageFaq;
        if (module === 'config') return canAccessConfig;
        if (module === 'botNotification') return canAccessBotNotification;
        if (module === 'ai') return canAccessAiConfig;
        if (module === 'aiReply') return canAccessAiReply;
        if (module === 'users') return canAccessUsers;
        if (module === 'knowledgeConfig') return canManageKnowledgeConfig;
        return false;
    }, [canAccessAiConfig, canAccessAiReply, canAccessBotNotification, canAccessConfig, canAccessReplyAudit, canAccessUsers, canManageFaq, canManageKnowledgeConfig]);

    // Capture initial URL navigation parameters once before cleanup
    const [initialUrlParams] = useState(() => {
        const params = new URLSearchParams(window.location.search);
        return {
            emailId: params.get('emailId'),
            accountId: params.get('accountId'),
        };
    });

    // Persist active module in localStorage
    const [activeModule, setActiveModule] = useState<ActiveModule>(() => {
        if (initialUrlParams.emailId) return 'mail';
        if (new URLSearchParams(window.location.search).get('module') === 'users' && canAccessUsers) return 'users';
        const saved = localStorage.getItem('activeModule');
        if (saved && ACTIVE_MODULES.includes(saved as ActiveModule)) {
            const savedModule = saved as ActiveModule;
            return canAccessModule(savedModule) ? savedModule : 'mail';
        }
        return 'mail';
    });
    const effectiveActiveModule: ActiveModule = canAccessModule(activeModule) ? activeModule : 'mail';

    const [accounts, setAccounts] = useState<MailAccount[]>([]);
    const [activeFolder, setActiveFolder] = useState('');
    const activeFolderRef = useRef(activeFolder);
    useEffect(() => {
        activeFolderRef.current = activeFolder;
    }, [activeFolder]);
    const hasAutoExpandedRef = useRef(false);
    const pendingUrlAccountIdRef = useRef<string | null>(
        initialUrlParams.emailId ? initialUrlParams.accountId : null
    );

    const [selectedEmailId, setSelectedEmailId] = useState<string | null>(() => initialUrlParams.emailId || null);
    const [refreshTrigger, setRefreshTrigger] = useState(0);
    const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
    const [showProfileSettings, setShowProfileSettings] = useState(false);

    // Reply & knowledge state - lifted to Shell level to persist across email selection changes
    const [replyToEmail, setReplyToEmail] = useState<Email | null>(null);
    const [knowledgeEmail, setKnowledgeEmail] = useState<Email | null>(null);
    const [knowledgeOpen, setKnowledgeOpen] = useState(false);
    const [knowledgeCollapsed, setKnowledgeCollapsed] = useState(false);
    const [knowledgePref, setKnowledgePref] = useState<KnowledgeLayoutPref>(readLayoutPref);
    const [dockWidth, setDockWidth] = useState(readDockWidth);
    const [stageAreaWidth, setStageAreaWidth] = useState(0);
    const stageAreaRef = useRef<HTMLDivElement>(null);
    const [insertHost, setInsertHost] = useState<((text: string) => void) | null>(null);
    const pendingInsert = useRef<string | null>(null);
    const [replySuggestion, setReplySuggestion] = useState<{ emailId: number; id: string } | null>(null);
    const [replyTargetError, setReplyTargetError] = useState<string | null>(null);
    const canUseKnowledge = authorizationStatus === 'ready' && hasKnowledgeChatPermission(user);

    const {
        showAnnouncement,
        forceShowAnnouncement,
        hasUnreadAnnouncement,
        announcementData,
        openAnnouncement,
        closeAnnouncement,
    } = useShellAnnouncement();

    const {
        searchQuery,
        searchMode,
        showSearchFilters,
        setShowSearchFilters,
        searchResults,
        searchActive, searchError, retrySearch, patchSearch,
        isSearching,
        isSearchingMore,
        searchFilters,
        searchContainerRef,
        searchDropdownPos,
        filterAgents,
        hasActiveFilters,
        refreshActiveSearch,
        handleLoadMoreSearchResults,
        handleSearchQueryChange,
        handleSearchModeChange,
        handleFilterChange,
        handleApplyFilters,
        handleResetFilters,
        resetSearchState,
        syncSearchScope,
        handleClearSearch,
    } = useShellMailSearch({ accounts, activeFolder, canViewPersonnel: canAccessUsers });

    const loadAccounts = useCallback(async () => {
        try {
            const data = await api.getAccounts();
            // Sort by ID ascending (account 1, 2, 3...)
            const sorted = [...data].sort((a: MailAccount, b: MailAccount) => a.id - b.id);
            setAccounts(sorted);

            if (shouldResetMailFolderForAccounts(activeFolderRef.current, sorted)) {
                setActiveFolder('');
                setSelectedEmailId(null);
                setReplyToEmail(null);
                syncSearchScope('');
                resetSearchState();
                setRefreshTrigger(Date.now());
            } else {
                let appliedUrlAccount = false;
                if (pendingUrlAccountIdRef.current && sorted.length > 0) {
                    const rawAccountId = pendingUrlAccountIdRef.current;
                    pendingUrlAccountIdRef.current = null;
                    const parsedAccountId = Number.parseInt(rawAccountId, 10);
                    if (Number.isFinite(parsedAccountId) && sorted.some(account => account.id === parsedAccountId)) {
                        hasAutoExpandedRef.current = true;
                        appliedUrlAccount = true;
                        setActiveFolder(`${parsedAccountId}-${resolveInboxFolderForAccount(sorted, parsedAccountId)}`);
                    }
                }
                if (!appliedUrlAccount && sorted.length > 0 && !hasAutoExpandedRef.current) {
                    hasAutoExpandedRef.current = true;
                    const firstAccountId = sorted[0].id;
                    setActiveFolder(prev => prev || `${firstAccountId}-${resolveInboxFolderForAccount(sorted, firstAccountId)}`);
                }
            }

            window.dispatchEvent(new CustomEvent(ACCOUNT_LIST_REFRESH_EVENT));
        } catch (error) {
            console.error('Failed to load accounts:', error);
        }
    }, [resetSearchState, syncSearchScope]);

    const preloadModule = useCallback((module: ActiveModule) => {
        if (!canAccessModule(module)) return;
        const loader = modulePageLoaders[module];
        if (!loader) return;
        loader().catch(() => { /* a failed prefetch retries on real navigation */ });
    }, [canAccessModule]);

    useEffect(() => {
        if (effectiveActiveModule === 'mail') {
            pageLoaders.MailDetail().catch(() => { /* a failed prefetch retries on real navigation */ });
        }
    }, [effectiveActiveModule]);

    // Clean up URL after reading initial emailId param
    useEffect(() => {
        if (initialUrlParams.emailId) {
            window.history.replaceState({}, '', window.location.pathname);
        }
    }, [initialUrlParams.emailId]);

    const openReply = useCallback((target: Email) => {
        if (replyToEmail && replyToEmail.id !== target.id) {
            setReplyTargetError(`邮件 ${replyToEmail.id} 的草稿仍在编辑，未打开邮件 ${target.id} 的新回复。`);
            return;
        }
        setReplyTargetError(null);
        setReplyToEmail(previous => previous || target);
    }, [replyToEmail]);
    const openKnowledge = useCallback((target: Email) => {
        setKnowledgeEmail(target);
        setKnowledgeOpen(true);
        setKnowledgeCollapsed(false);
    }, []);
    const currentKnowledgeEmail = useCallback((target: Email | null) => setKnowledgeEmail(target), []);
    const registerInsertHost = useCallback((host: ((text: string) => void) | null) => setInsertHost(() => host), []);
    useEffect(() => {
        if (insertHost && pendingInsert.current !== null) {
            const text = pendingInsert.current;
            pendingInsert.current = null;
            insertHost(text);
        }
    }, [insertHost]);
    const canInsertIntoReply = useCallback((target: Email) => {
        if (replyToEmail && replyToEmail.id !== target.id) { openReply(target); return false; }
        return true;
    }, [openReply, replyToEmail]);
    const insertIntoReply = useCallback((target: Email, text: string) => {
        if (!canInsertIntoReply(target)) return false;
        if (insertHost) {
            insertHost(text);
        } else {
            pendingInsert.current = text;
            openReply(target);
        }
        return true;
    }, [canInsertIntoReply, insertHost, openReply]);

    // Apply the single v2 theme.
    useEffect(() => {
        document.documentElement.setAttribute('data-theme', 'light');
        localStorage.setItem('theme', 'light');
    }, []);

    // Persist activeModule to localStorage
    useEffect(() => {
        localStorage.setItem('activeModule', effectiveActiveModule);
    }, [effectiveActiveModule]);

    // Load accounts from API on mount
    useEffect(() => {
        const run = async () => {
            await loadAccounts();
        };
        void run();
    }, [loadAccounts]);

    const [composeOpen, setComposeOpen] = useState(false);
    const [composeMinimized, setComposeMinimized] = useState(false);
    const [composeSessionKey, setComposeSessionKey] = useState(0);
    const [composeSummary, setComposeSummary] = useState({ subject: '', recipientCount: 0, hasContent: false });
    const [composeSentToast, setComposeSentToast] = useState<{ emailId: number; accountId: number; subject: string } | null>(null);

    useEffect(() => {
        if (!composeSentToast) return;
        const timer = window.setTimeout(() => setComposeSentToast(null), 8000);
        return () => window.clearTimeout(timer);
    }, [composeSentToast]);

    const handleOpenCompose = useCallback(() => {
        if (!canComposeEmail) return;
        setActiveModule('mail');
        setComposeSentToast(null);
        if (composeOpen) {
            setComposeMinimized(false);
            return;
        }
        setComposeSessionKey(k => k + 1);
        setComposeSummary({ subject: '', recipientCount: 0, hasContent: false });
        setComposeOpen(true);
        setComposeMinimized(false);
    }, [canComposeEmail, composeOpen]);

    const handleSelectEmail = (emailId: string, meta?: { userInitiated?: boolean }) => {
        setSelectedEmailId(emailId);
        if (meta?.userInitiated !== false && composeOpen && !composeMinimized) {
            setComposeMinimized(true);
        }
    };

    const handleCloseMailDetail = useCallback(() => {
        setSelectedEmailId(null);
    }, []);

    const handleNavigateFromReplyAudit = useCallback((emailId: number, accountId: number) => {
        setSelectedEmailId(String(emailId));
        setActiveModule('mail');
        if (accountId) {
            setActiveFolder(`${accountId}-${resolveInboxFolderForAccount(accounts, accountId)}`);
        }
    }, [accounts]);

    const listPatchRef = useRef<PatchHandler | null>(null);
    const searchActions = useRef({ refreshActiveSearch, patchSearch });
    useLayoutEffect(() => {
        searchActions.current = { refreshActiveSearch, patchSearch };
    }, [refreshActiveSearch, patchSearch]);
    const onEmailPatched = useCallback<PatchHandler>(patch => {
        listPatchRef.current?.(patch);
        searchActions.current.patchSearch(patch);
    }, []);
    const handleMailUpdate = useCallback(() => {
        setRefreshTrigger(value => value + 1);
        searchActions.current.refreshActiveSearch();
    }, []);

    const activeAccountContext = parseActiveAccountContext(activeFolder);
    const activeAccountId = activeAccountContext?.accountId;
    const activeMailFolder = activeAccountContext?.folderName;
    const activeAccount = activeAccountId ? accounts.find(account => account.id === activeAccountId) || null : null;
    const visibleFolders = sortMailFolders(activeAccount?.folders?.length ? activeAccount.folders : ALL_MODE_FOLDERS);
    const activeMailScope = activeFolder.startsWith('my-')
        ? activeFolder
        : activeAccountId ? activeAccountId.toString() : 'all';

    // Manual navigation clears only the detail. Deep links supply their own selection.
    const selectMailScope = (folder: string) => {
        if (folder === activeFolder) return;
        setSelectedEmailId(null);
        setActiveFolder(folder);
    };

    const handleSelectAllMail = () => {
        selectMailScope('');
    };

    const handleSelectAccountTab = (account: MailAccount) => {
        const accountId = account.id.toString();
        selectMailScope(`${accountId}-${resolveInboxFolderForAccount(accounts, account.id)}`);
    };

    useEffect(() => {
        const node = stageAreaRef.current;
        if (!node) return;
        setStageAreaWidth(node.getBoundingClientRect().width);
        if (typeof ResizeObserver === 'undefined') return;
        const observer = new ResizeObserver(entries => setStageAreaWidth(entries[0].contentRect.width));
        observer.observe(node);
        return () => observer.disconnect();
    }, []);
    const canDockKnowledge = resolveKnowledgeLayout('dock', stageAreaWidth, dockWidth) === 'dock';
    const knowledgeMode = resolveKnowledgeLayout(knowledgePref, stageAreaWidth, dockWidth);
    const toggleKnowledgeLayout = () => {
        const next = knowledgeMode === 'dock' ? 'float' : 'dock';
        setKnowledgePref(next);
        writeLayoutPref(next);
    };

    const knowledgePanel = knowledgeEmail && knowledgeOpen && !knowledgeCollapsed && canUseKnowledge && effectiveActiveModule === 'mail' ? (
        <KnowledgePanel
            email={knowledgeEmail}
            businessLine={knowledgeBusinessLine(accounts, knowledgeEmail.accountId)}
            onClose={() => setKnowledgeOpen(false)}
            onCollapse={() => setKnowledgeCollapsed(true)}
            onInsert={text => insertIntoReply(knowledgeEmail, text)}
            layout={replyToEmail ? undefined : { mode: knowledgeMode, canDock: canDockKnowledge, onToggle: toggleKnowledgeLayout }}
        />
    ) : null;

    if (!user) return null;

    return (
        <div className="app-shell">
            {/* Level 1 Sidebar: Global Icons */}
            <ShellL1Sidebar
                user={user}
                activeModule={effectiveActiveModule}
                onSelectModule={setActiveModule}
                onSelectMailModule={() => {
                    setActiveModule('mail');
                    if (composeOpen && !composeMinimized) {
                        setComposeMinimized(true);
                    }
                }}
                onPreloadModule={preloadModule}
                canAccessReplyAudit={canAccessReplyAudit}
                canManageFaq={canManageFaq}
                canAccessAdminArea={canAccessAdminArea}
                canManageKnowledgeConfig={canManageKnowledgeConfig}
                canAccessConfig={canAccessConfig}
                canAccessBotNotification={canAccessBotNotification}
                canAccessAiConfig={canAccessAiConfig}
                canAccessAiReply={canAccessAiReply}
                canAccessUsers={canAccessUsers}
                canComposeEmail={canComposeEmail}
                composeOpen={composeOpen}
                composeMinimized={composeMinimized}
                onOpenCompose={handleOpenCompose}
                showAnnouncement={showAnnouncement}
                hasUnreadAnnouncement={hasUnreadAnnouncement}
                onOpenAnnouncement={openAnnouncement}
                onOpenProfileSettings={() => setShowProfileSettings(true)}
                onLogout={onLogout}
                sidebarCollapsed={sidebarCollapsed}
                onToggleSidebarCollapsed={() => setSidebarCollapsed(!sidebarCollapsed)}
            />

            {/* Level 2 Sidebar: Context Navigation - Only show for Mail module */}
            {effectiveActiveModule === 'mail' && (
                <ShellMailSidebar
                    sidebarCollapsed={sidebarCollapsed}
                    accounts={accounts}
                    activeMailScope={activeMailScope}
                    activeFolder={activeFolder}
                    activeAccount={activeAccount}
                    activeAccountId={activeAccountId}
                    activeMailFolder={activeMailFolder}
                    visibleFolders={visibleFolders}
                    canViewMyWork={canViewMyWork}
                    onSelectAllMail={handleSelectAllMail}
                    onSelectAccountTab={handleSelectAccountTab}
                    onSelectFolder={selectMailScope}
                    onSelectEmail={handleSelectEmail}
                    refreshTrigger={refreshTrigger}
                    selectedEmailId={selectedEmailId}
                    searchContainerRef={searchContainerRef}
                    searchMode={searchMode}
                    searchQuery={searchQuery}
                    showSearchFilters={showSearchFilters}
                    searchDropdownPos={searchDropdownPos}
                    searchFilters={searchFilters}
                    filterAgents={filterAgents}
                    hasActiveFilters={hasActiveFilters}
                    searchResults={searchResults}
                    searchActive={searchActive}
                    searchError={searchError}
                    retrySearch={retrySearch}
                    listPatchRef={listPatchRef}
                    currentUserId={user.id}
                    isSearching={isSearching}
                    isSearchingMore={isSearchingMore}
                    onSearchModeChange={handleSearchModeChange}
                    onSearchQueryChange={handleSearchQueryChange}
                    onClearSearch={handleClearSearch}
                    onToggleSearchFilters={() => setShowSearchFilters(!showSearchFilters)}
                    onCloseSearchFilters={() => setShowSearchFilters(false)}
                    onFilterChange={handleFilterChange}
                    onResetFilters={handleResetFilters}
                    onApplyFilters={handleApplyFilters}
                    onLoadMoreSearchResults={handleLoadMoreSearchResults}
                />
            )}

            {/* Main Content Area */}
            <div className="stage-area" ref={stageAreaRef}>
                <main className="main-stage">
                    <div className="stage-content">
                        <Suspense fallback={<div className="loading-spinner">加载中...</div>}>
                            {composeOpen && canComposeEmail && (
                                <ComposeWorkspace
                                    key={composeSessionKey}
                                    accounts={accounts}
                                    defaultAccountId={activeAccountId}
                                    canUseAiAssist={canUseAiAssist}
                                    visible={effectiveActiveModule === 'mail' && !composeMinimized}
                                    onMinimize={() => setComposeMinimized(true)}
                                    onClose={() => {
                                        setComposeOpen(false);
                                        setComposeMinimized(false);
                                    }}
                                    onSummaryChange={setComposeSummary}
                                    onSent={(sentEmail) => {
                                        setComposeOpen(false);
                                        setComposeMinimized(false);
                                        handleMailUpdate();
                                        if (sentEmail?.id) {
                                            setComposeSentToast({
                                                emailId: sentEmail.id,
                                                accountId: sentEmail.accountId,
                                                subject: sentEmail.subject || '(无主题)',
                                            });
                                        }
                                    }}
                                />
                            )}
                            {effectiveActiveModule === 'mail' && (!composeOpen || composeMinimized || !canComposeEmail) && (
                                <MailDetail
                                    emailId={selectedEmailId}
                                    onClose={handleCloseMailDetail}
                                    onUpdate={handleMailUpdate}
                                    onEmailPatched={onEmailPatched}
                                    onReply={openReply}
                                    onOpenKnowledge={openKnowledge}
                                    onCurrentKnowledgeEmail={currentKnowledgeEmail}
                                    onBeforeInsertSuggestion={canInsertIntoReply}
                                    onInsertSuggestion={(target, text, suggestionId) => {
                                        if (insertIntoReply(target, text)) { setReplySuggestion({ emailId: target.id, id: suggestionId }); return true; }
                                        return false;
                                    }}
                                    onNavigateEmail={handleSelectEmail}
                                    user={user}
                                />
                            )}
                            {effectiveActiveModule === 'ai' && canAccessAiConfig && <AIConfig readOnly={!canManageAiConfig} features={user?.features} />}
                            {effectiveActiveModule === 'aiReply' && canAccessAiReply && <AiReplyConsole />}
                            {effectiveActiveModule === 'dashboard' && (
                                <Dashboard
                                    currentUser={user}
                                    onOpenEmail={handleNavigateFromReplyAudit}
                                />
                            )}
                            {effectiveActiveModule === 'replyAudit' && canAccessReplyAudit && <ReplyAudit onNavigateEmail={handleNavigateFromReplyAudit} />}
                            {effectiveActiveModule === 'faq' && canManageFaq && <ReplyFaqConfig accounts={accounts} />}
                            {effectiveActiveModule === 'config' && canAccessConfig && <MailConfig onAccountsChange={loadAccounts} />}
                            {effectiveActiveModule === 'botNotification' && canAccessBotNotification && <BotNotificationConfig />}
                            {effectiveActiveModule === 'users' && canAccessUsers && <UserManagement />}
                            {effectiveActiveModule === 'knowledgeConfig' && canManageKnowledgeConfig && <KnowledgeAdmin />}
                        </Suspense>
                    </div>
                </main>
                {!replyToEmail && !(composeOpen && !composeMinimized) && knowledgePanel && knowledgeMode === 'dock' && (
                    <KnowledgeDock width={dockWidth} onWidthChange={setDockWidth}>{knowledgePanel}</KnowledgeDock>
                )}
            </div>

            {composeOpen && canComposeEmail && (composeMinimized || effectiveActiveModule !== 'mail') && (
                <button
                    type="button"
                    className="compose-minimized-pill"
                    onClick={() => {
                        setActiveModule('mail');
                        setComposeMinimized(false);
                    }}
                >
                    <SquarePen size={14} className="compose-minimized-pill-icon" />
                    <span className="compose-minimized-pill-title">
                        草稿：{composeSummary.subject || '未命名邮件'}
                    </span>
                    {composeSummary.recipientCount > 0 && (
                        <span className="compose-minimized-pill-meta">{composeSummary.recipientCount} 位收件人</span>
                    )}
                </button>
            )}

            {composeSentToast && (
                <div className="compose-sent-toast" role="status">
                    <CheckCircle2 size={16} className="compose-sent-toast-check" />
                    <span>邮件已发送</span>
                    <button
                        type="button"
                        className="compose-link-btn"
                        onClick={() => {
                            const { emailId, accountId } = composeSentToast;
                            setComposeSentToast(null);
                            setActiveModule('mail');
                            setActiveFolder(`${accountId}-${resolveSentFolderForAccount(accounts, accountId)}`);
                            setSelectedEmailId(String(emailId));
                            handleMailUpdate();
                        }}
                    >
                        查看已发送
                    </button>
                    <button
                        type="button"
                        className="compose-banner-close"
                        aria-label="关闭发送提示"
                        onClick={() => setComposeSentToast(null)}
                    >
                        <X size={14} />
                    </button>
                </div>
            )}

            {/* Reply Editor - Rendered at Shell level to persist across email selection changes */}
            {replyTargetError && (
                <div className="knowledge-reply-target-error" role="alert">
                    {replyTargetError}
                    <button type="button" title="关闭提示" aria-label="关闭提示" onClick={() => setReplyTargetError(null)}>
                        <X size={16} />
                    </button>
                </div>
            )}
            {!replyToEmail && knowledgePanel && knowledgeMode === 'float' && <KnowledgeFloating>{knowledgePanel}</KnowledgeFloating>}
            {knowledgeOpen && knowledgeCollapsed && knowledgeEmail && canUseKnowledge && (
                <button
                    type="button"
                    className="knowledge-floating-collapsed"
                    title="展开知识库"
                    aria-label="展开知识库"
                    onClick={() => setKnowledgeCollapsed(false)}
                >
                    <BookOpen size={16} />
                    <span>知识库</span>
                </button>
            )}
            {replyToEmail && (
                <Suspense fallback={<EditorLoading />}>
                    <RichReplyEditor
                        key={replyToEmail.id}
                        email={replyToEmail}
                        canUseAiAssist={canUseAiAssist}
                        canUseReplyFaq={canUseFaqInReply}
                        canManageReplyFaq={canManageFaq}
                        canUseKnowledge={canUseKnowledge}
                        knowledgePanel={knowledgePanel}
                        knowledgeEmailId={knowledgePanel ? String(knowledgeEmail?.id) : undefined}
                        onOpenKnowledge={openKnowledge}
                        onInsertHost={registerInsertHost}
                        replySuggestionId={replySuggestion && replySuggestion.emailId === replyToEmail.id ? replySuggestion.id : undefined}
                        onClose={() => { setReplyToEmail(null); setReplySuggestion(null); }}
                        onSent={() => {
                            setReplyToEmail(null);
                            setReplySuggestion(null);
                        }}
                    />
                </Suspense>
            )}

            <AnnouncementModal
                isOpen={showAnnouncement}
                forceShow={forceShowAnnouncement}
                initialAnnouncement={announcementData}
                onClose={closeAnnouncement}
            />

            <ProfileSettings
                isOpen={showProfileSettings}
                onClose={() => setShowProfileSettings(false)}
                user={user}
                onUserUpdate={async () => {
                    await refresh();
                }}
            />
        </div>
    );
}
