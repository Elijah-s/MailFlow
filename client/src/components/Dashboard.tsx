import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, BarChart3, FileText, Key, MessageCircle, PieChart as PieChartIcon, Shield, Users, Zap } from 'lucide-react';
import { ACCOUNT_LIST_REFRESH_EVENT, resolveOperationalAccountSelection } from '../utils/accountLifecycle';
import {
    canAccessAiChat,
    canManageApiInfo,
    canManageQualityReview,
    canViewAnalytics,
    canViewApiInfo,
    canViewDispute,
    canViewQualityReview,
    canViewTokenUsage,
} from '../utils/dashboardPermissions';
import { getShortLabelFromEmail, isDashboardModule, readSavedDashboardModule, saveDashboardModule } from './dashboard/helpers';
import type { DashboardModule, DashboardProps, MailAccount } from './dashboard/types';
import './Dashboard.css';

const AnalyticsModule = lazy(() => import('./AnalyticsModule'));
const AgentStatsPage = lazy(() => import('./dataPage/AgentStatsPage'));
const OverviewPage = lazy(() => import('./dataPage/OverviewPage'));
const QualityReviewModule = lazy(() => import('./QualityReviewModule'));
const TokenUsageModule = lazy(() => import('./TokenUsageModule'));
const ApiInfoModule = lazy(() => import('./dashboard/ApiInfoModule').then(module => ({ default: module.ApiInfoModule })));
const ChatModule = lazy(() => import('./dashboard/ChatModule').then(module => ({ default: module.ChatModule })));
const DisputeLogsModule = lazy(() => import('./dashboard/DisputeLogsModule').then(module => ({ default: module.DisputeLogsModule })));
const TicketsModule = lazy(() => import('./dashboard/TicketsModule').then(module => ({ default: module.TicketsModule })));

export default function Dashboard({ currentUser, onOpenEmail }: DashboardProps) {
    const permissionUser = currentUser;
    const canAccessAnalytics = canViewAnalytics(permissionUser);
    const canAccessDispute = canViewDispute(permissionUser);
    const canAccessQualityReview = canViewQualityReview(permissionUser);
    const canModifyQualityReview = canManageQualityReview(permissionUser);
    const canAccessApiInfo = canViewApiInfo(permissionUser);
    const canManageExternalApiInfo = canManageApiInfo(permissionUser);
    const canAccessTokenUsage = canViewTokenUsage(permissionUser);
    const canAccessChat = canAccessAiChat(permissionUser);
    const canManageTickets = Boolean(permissionUser?.authorization?.effectivePermissionKeys?.includes('email:write'));
    const currentUserId = typeof permissionUser?.id === 'number' ? permissionUser.id : null;
    const defaultModule: DashboardModule = canAccessAnalytics ? 'overview' : 'tickets';
    const availableModules = useMemo<DashboardModule[]>(() => [
        ...(canAccessAnalytics ? (['overview'] as DashboardModule[]) : []),
        'tickets',
        'agent-stats',
        ...(canAccessAnalytics ? (['analytics'] as DashboardModule[]) : []),
        ...(canAccessQualityReview ? (['quality-review'] as DashboardModule[]) : []),
        ...(canAccessDispute ? (['dispute-logs'] as DashboardModule[]) : []),
        ...(canAccessApiInfo ? (['api-info'] as DashboardModule[]) : []),
        ...(canAccessTokenUsage ? (['token-usage'] as DashboardModule[]) : []),
        ...(canAccessChat ? (['chat'] as DashboardModule[]) : []),
    ], [canAccessAnalytics, canAccessApiInfo, canAccessChat, canAccessDispute, canAccessQualityReview, canAccessTokenUsage]);
    const [activeModule, setActiveModule] = useState<DashboardModule>(() => {
        const savedModule = readSavedDashboardModule();
        return isDashboardModule(savedModule) && availableModules.includes(savedModule) ? savedModule : defaultModule;
    });
    const visibleActiveModule = availableModules.includes(activeModule) ? activeModule : defaultModule;
    const [accounts, setAccounts] = useState<MailAccount[]>([]);
    const [accountsLoaded, setAccountsLoaded] = useState(false);
    const [selectedAccountId, setSelectedAccountId] = useState<number | null>(null);
    const selectedAccountIdRef = useRef<number | null>(null);
    const accountsRequestIdRef = useRef(0);
    const [dashboardScopeVersion, setDashboardScopeVersion] = useState(0);
    const [isAccountDropdownOpen, setIsAccountDropdownOpen] = useState(false);
    const accountDropdownRef = useRef<HTMLDivElement>(null);

    const changeActiveModule = useCallback((module: DashboardModule) => {
        setActiveModule(module);
        saveDashboardModule(module);
    }, []);

    useEffect(() => {
        selectedAccountIdRef.current = selectedAccountId;
    }, [selectedAccountId]);

    const loadAccounts = useCallback(async () => {
        const requestId = accountsRequestIdRef.current + 1;
        accountsRequestIdRef.current = requestId;
        try {
            const token = localStorage.getItem('token');
            const response = await fetch('/api/accounts', {
                headers: { 'Authorization': `Bearer ${token}` }
            });
            if (!response.ok || accountsRequestIdRef.current !== requestId) return;

            const data = await response.json();
            const sortedData = [...data].sort((a: MailAccount, b: MailAccount) => a.id - b.id);
            const currentAccountId = selectedAccountIdRef.current;
            const nextAccountId = resolveOperationalAccountSelection(sortedData, currentAccountId);
            setAccounts(sortedData);

            if (nextAccountId !== currentAccountId) {
                selectedAccountIdRef.current = nextAccountId;
                setSelectedAccountId(nextAccountId);
                setDashboardScopeVersion(version => version + 1);
                setIsAccountDropdownOpen(false);
            }
        } catch (error) {
            console.error('Failed to load accounts:', error);
        } finally {
            if (accountsRequestIdRef.current === requestId) {
                setAccountsLoaded(true);
            }
        }
    }, []);

    // Load accounts on mount
    useEffect(() => {
        const timerId = window.setTimeout(() => {
            void loadAccounts();
        }, 0);
        return () => window.clearTimeout(timerId);
    }, [loadAccounts]);

    useEffect(() => {
        const handleAccountsRefreshed = () => {
            void loadAccounts();
        };
        window.addEventListener(ACCOUNT_LIST_REFRESH_EVENT, handleAccountsRefreshed);
        return () => window.removeEventListener(ACCOUNT_LIST_REFRESH_EVENT, handleAccountsRefreshed);
    }, [loadAccounts]);

    const handleSelectDashboardAccount = useCallback((accountId: number) => {
        setIsAccountDropdownOpen(false);
        if (selectedAccountIdRef.current === accountId) return;
        selectedAccountIdRef.current = accountId;
        setSelectedAccountId(accountId);
        setDashboardScopeVersion(version => version + 1);
    }, []);

    const selectedAccount = useMemo(
        () => accounts.find(account => account.id === selectedAccountId) ?? null,
        [accounts, selectedAccountId]
    );
    const dashboardScopeKey = `${selectedAccountId ?? 'none'}-${dashboardScopeVersion}`;

    // Close dropdown when clicking outside
    useEffect(() => {
        const handleClickOutside = (event: MouseEvent) => {
            if (accountDropdownRef.current && !accountDropdownRef.current.contains(event.target as Node)) {
                setIsAccountDropdownOpen(false);
            }
        };
        if (isAccountDropdownOpen) {
            document.addEventListener('mousedown', handleClickOutside);
        }
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, [isAccountDropdownOpen]);

    return (
        <div className={`dashboard-layout${visibleActiveModule === 'agent-stats' ? ' agent-stats-active' : ''}`}>
            <aside className="dashboard-sidebar">
                <div className="sidebar-header">
                    <h2>数据看板</h2>
                    {accounts.length > 1 && (
                        <div className="account-selector-wrapper" ref={accountDropdownRef}>
                            <button
                                className={`account-selector ${isAccountDropdownOpen ? 'open' : ''}`}
                                onClick={() => setIsAccountDropdownOpen(!isAccountDropdownOpen)}
                            >
                                {getShortLabelFromEmail(accounts.find(a => a.id === selectedAccountId)?.email || '')}
                            </button>
                            {isAccountDropdownOpen && (
                                <div className="account-dropdown-menu">
                                    {accounts.map(account => (
                                        <button
                                            key={account.id}
                                            className={`account-dropdown-item ${account.id === selectedAccountId ? 'active' : ''}`}
                                            onClick={() => handleSelectDashboardAccount(account.id)}
                                        >
                                            <span className="item-label">{getShortLabelFromEmail(account.email)}</span>
                                            <span className="item-email">{account.email}</span>
                                        </button>
                                    ))}
                                </div>
                            )}
                        </div>
                    )}
                </div>
                <nav className="sidebar-nav">
                    {/* 数据总览 - 仅管理员可见 */}
                    {canAccessAnalytics && (
                        <button
                            className={`nav-item ${visibleActiveModule === 'overview' ? 'active' : ''}`}
                            onClick={() => changeActiveModule('overview')}
                        >
                            <BarChart3 size={18} />
                            <span>数据总览</span>
                            {visibleActiveModule === 'overview' && <div className="active-indicator" />}
                        </button>
                    )}
                    {/* 邮件工单 - 所有人可见 */}
                    <button
                        className={`nav-item ${visibleActiveModule === 'tickets' ? 'active' : ''}`}
                        onClick={() => changeActiveModule('tickets')}
                    >
                        <FileText size={18} />
                        <span>邮件工单</span>
                        {visibleActiveModule === 'tickets' && <div className="active-indicator" />}
                    </button>
                    {/* 客服数据 - 所有人可见 */}
                    <button
                        className={`nav-item ${visibleActiveModule === 'agent-stats' ? 'active' : ''}`}
                        onClick={() => changeActiveModule('agent-stats')}
                    >
                        <Users size={18} />
                        <span>客服数据</span>
                        {visibleActiveModule === 'agent-stats' && <div className="active-indicator" />}
                    </button>
                    {/* 数据分析 - 仅管理员可见 */}
                    {canAccessAnalytics && (
                        <button
                            className={`nav-item ${visibleActiveModule === 'analytics' ? 'active' : ''}`}
                            onClick={() => changeActiveModule('analytics')}
                        >
                            <PieChartIcon size={18} />
                            <span>数据分析</span>
                            {visibleActiveModule === 'analytics' && <div className="active-indicator" />}
                        </button>
                    )}
                    {canAccessQualityReview && (
                        <button
                            className={`nav-item ${visibleActiveModule === 'quality-review' ? 'active' : ''}`}
                            onClick={() => changeActiveModule('quality-review')}
                        >
                            <Shield size={18} />
                            <span>质检中心</span>
                            {visibleActiveModule === 'quality-review' && <div className="active-indicator" />}
                        </button>
                    )}
                    {/* 争议查询 - 所有人可见 */}
                    {canAccessDispute && (
                        <button
                            className={`nav-item ${visibleActiveModule === 'dispute-logs' ? 'active' : ''}`}
                            onClick={() => changeActiveModule('dispute-logs')}
                        >
                            <AlertTriangle size={18} />
                            <span>争议查询</span>
                            {visibleActiveModule === 'dispute-logs' && <div className="active-indicator" />}
                        </button>
                    )}
                    {/* 接口信息 - 管理员/支持/运营可管理，客服组长只读 */}
                    {canAccessApiInfo && (
                        <button
                            className={`nav-item ${visibleActiveModule === 'api-info' ? 'active' : ''}`}
                            onClick={() => changeActiveModule('api-info')}
                        >
                            <Key size={18} />
                            <span>接口信息</span>
                            {visibleActiveModule === 'api-info' && <div className="active-indicator" />}
                        </button>
                    )}
                    {/* Token 消耗 - 管理员/支持/运营/客服组长可见 */}
                    {canAccessTokenUsage && (
                        <button
                            className={`nav-item ${visibleActiveModule === 'token-usage' ? 'active' : ''}`}
                            onClick={() => changeActiveModule('token-usage')}
                        >
                            <Zap size={18} />
                            <span>Token 消耗</span>
                            {visibleActiveModule === 'token-usage' && <div className="active-indicator" />}
                        </button>
                    )}
                    {/* Chat - 仅管理员角色可见 */}
                    {canAccessChat && (
                        <button
                            className={`nav-item ${visibleActiveModule === 'chat' ? 'active' : ''}`}
                            onClick={() => changeActiveModule('chat')}
                        >
                            <MessageCircle size={18} />
                            <span>Chat</span>
                            {visibleActiveModule === 'chat' && <div className="active-indicator" />}
                        </button>
                    )}
                </nav>
            </aside>

            <main className="dashboard-main">
                {accountsLoaded && accounts.length === 0 ? (
                    <div className="empty-state">
                        <h3>暂无可用邮箱</h3>
                        <p>接入邮箱后即可查看运营数据。</p>
                    </div>
                ) : (
                    <Suspense fallback={<div className="loading-spinner">加载中...</div>}>
                {visibleActiveModule === 'overview' && <OverviewPage key={`overview-${dashboardScopeKey}`} accountId={selectedAccountId} />}
                {visibleActiveModule === 'tickets' && <TicketsModule key={`tickets-${dashboardScopeKey}`} accountId={selectedAccountId} canManage={canManageTickets} />}
                {visibleActiveModule === 'agent-stats' && (
                    <AgentStatsPage
                        key={`agent-stats-${dashboardScopeKey}`}
                        accountId={selectedAccountId}
                        canExport={canAccessAnalytics && canAccessQualityReview}
                    />
                )}
                {visibleActiveModule === 'analytics' && canAccessAnalytics && <AnalyticsModule key={`analytics-${dashboardScopeKey}`} accountId={selectedAccountId} />}
                {visibleActiveModule === 'quality-review' && canAccessQualityReview && (
                    <QualityReviewModule
                        key={`quality-review-${dashboardScopeKey}`}
                        accountId={selectedAccountId}
                        onOpenEmail={onOpenEmail}
                        readOnly={!canModifyQualityReview}
                        currentUserId={currentUserId}
                    />
                )}
                {visibleActiveModule === 'dispute-logs' && canAccessDispute && <DisputeLogsModule key={`dispute-logs-${dashboardScopeKey}`} accountId={selectedAccountId} />}
                {visibleActiveModule === 'api-info' && canAccessApiInfo && (
                    <ApiInfoModule
                        key={`api-info-${dashboardScopeKey}`}
                        account={selectedAccount}
                        accounts={accounts}
                        canManage={canManageExternalApiInfo}
                    />
                )}
                {visibleActiveModule === 'token-usage' && canAccessTokenUsage && <TokenUsageModule />}
                {visibleActiveModule === 'chat' && canAccessChat && <ChatModule key={`chat-${dashboardScopeKey}`} storageScopeKey={dashboardScopeKey} />}
                    </Suspense>
                )}
            </main>
        </div>
    );
}
