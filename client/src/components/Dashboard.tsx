import { useCallback, useMemo, useState, useEffect, useRef } from 'react';
import { BarChart3, FileText, RefreshCw, Clock, CheckCircle, AlertCircle, Pause, User, Tag, ChevronDown, Check, Users, Activity, ArrowRight, RotateCw, AtSign, X, Copy, MessageCircle, Reply, StickyNote, Shield, PieChart as PieChartIcon, Loader, Info, AlertTriangle, Search, ChevronLeft, ChevronRight, Key, Trash2, Plus, Zap } from 'lucide-react';
import { api } from '../api/client';
import AnalyticsModule from './AnalyticsModule';
import TokenUsageModule from './TokenUsageModule';
import QualityReviewModule from './QualityReviewModule';
import { AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, BarChart, Bar, Cell, LineChart, Line, PieChart, Pie, Legend } from 'recharts';
import DOMPurify from 'dompurify';
import CategorySelector from './CategorySelector';
import StatusSelector from './StatusSelector';
import DateRangePicker from './DateRangePicker';
import { buildApiInfoContext } from '../utils/apiInfoContext';
import './Dashboard.css';

const EXTERNAL_API_LOG_PAGE_SIZE = 20;

// Types
type HandlingStatus = 'replied_closed' | 'replied_followup' | 'pending_verification' | 'on_hold';

interface Ticket {
    id: number;
    emailId: number;
    category: string;
    status: 'open' | 'in-progress' | 'resolved' | 'closed';
    priority: 'low' | 'medium' | 'high' | 'urgent';
    assignedTo: number | null;
    notes: string | null;
    receivedAt: string;
    email?: {
        id: number;
        subject: string;
        from: string;
        receivedAt: string;
        folder?: string;
        category?: string | null;
        handlingStatus?: HandlingStatus | null;
        isReplied?: boolean;
        isForwarded?: boolean;
        preview?: string;
        notes?: string | null;
    };
    assignee?: {
        id: number;
        displayName: string;
    };
    replier?: {
        id: number;
        displayName: string;
    };
    handler?: {
        id: number;
        displayName: string;
    } | null;
    handlerSource?: 'reply' | 'assignment' | 'event' | null;
}

interface Category {
    id: number;
    name: string;
    displayName: string;
    color: string;
}

const isHandledByReplyProcess = (email?: { isReplied?: boolean; handlingStatus?: string | null } | null) => {
    if (!email) return false;
    return Boolean(email.isReplied) || ['replied_closed', 'replied_followup', 'on_hold'].includes(email.handlingStatus || '');
};


// Helper component for email copy functionality
const EmailCopyCell = ({ rawFrom }: { rawFrom: string | undefined }) => {
    const [copied, setCopied] = useState(false);
    const email = rawFrom?.match(/<(.+)>/)?.[1] || rawFrom || '';
    const name = rawFrom?.split('<')[0]?.trim() || email || '-';

    const handleCopy = async (e: React.MouseEvent) => {
        e.stopPropagation();
        if (!email) return;

        try {
            // Try modern clipboard API first (requires HTTPS or localhost)
            if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(email);
                setCopied(true);
                setTimeout(() => setCopied(false), 2000);
            } else {
                // Fallback for non-HTTPS environments (production HTTP)
                const textarea = document.createElement('textarea');
                textarea.value = email;
                textarea.style.position = 'fixed';
                textarea.style.opacity = '0';
                document.body.appendChild(textarea);
                textarea.select();
                const successful = document.execCommand('copy');
                document.body.removeChild(textarea);

                if (successful) {
                    setCopied(true);
                    setTimeout(() => setCopied(false), 2000);
                }
            }
        } catch (err) {
            console.error('Failed to copy email:', err);
        }
    };

    return (
        <div className="sender-cell-wrapper">
            <span className="sender-name" title={email}>{name}</span>
            {email && (
                <button
                    className={`sender-copy-btn ${copied ? 'copied' : ''}`}
                    onClick={handleCopy}
                    title={copied ? '已复制' : '复制邮箱地址'}
                >
                    {copied ? <Check size={12} /> : <Copy size={12} />}
                </button>
            )}
        </div>
    );
};

type DashboardModule = 'overview' | 'tickets' | 'agent-stats' | 'analytics' | 'quality-review' | 'dispute-logs' | 'api-info' | 'token-usage' | 'chat';

const formatNumber = (num: number) => new Intl.NumberFormat('en-US').format(num);

function getShortLabelFromEmail(email: string): string {
    if (!email) return '??';
    try {
        const domain = email.split('@')[1];
        if (!domain) return '??';
        const mainPart = domain.split('.')[0].toLowerCase();
        return mainPart.slice(0, 3).toUpperCase();
    } catch {
        return '??';
    }
}

interface MailAccount {
    id: number;
    email: string;
    externalCode: string;
    externalCodeLocked?: boolean;
    externalCodeLegacy?: boolean;
}

interface DashboardProps {
    userRole?: 'superadmin' | 'admin' | 'agent';
    userDepartment?: string;
    onOpenEmail?: (emailId: number, accountId: number) => void;
}

export default function Dashboard({ userRole = 'admin', userDepartment, onOpenEmail }: DashboardProps) {
    // superadmin、运营组、支持组都有管理权限（兼容旧 admin 角色）
    const isAdmin = userRole === 'superadmin' || userRole === 'admin' ||
        userDepartment === 'operations' || userDepartment === 'support';
    const canAccessQualityReview = userRole === 'superadmin' || userDepartment === 'support';
    // Non-admin users default to tickets module, admin users default to overview
    const [activeModule, setActiveModule] = useState<DashboardModule>(isAdmin ? 'overview' : 'tickets');
    const [accounts, setAccounts] = useState<MailAccount[]>([]);
    const [selectedAccountId, setSelectedAccountId] = useState<number | null>(null);
    const [isAccountDropdownOpen, setIsAccountDropdownOpen] = useState(false);
    const accountDropdownRef = useRef<HTMLDivElement>(null);

    // Load accounts on mount
    useEffect(() => {
        const loadAccounts = async () => {
            try {
                const token = localStorage.getItem('token');
                const response = await fetch('/api/accounts', {
                    headers: { 'Authorization': `Bearer ${token}` }
                });
                if (response.ok) {
                    const data = await response.json();
                    // Sort by ID ascending (account 1, 2, 3...)
                    const sortedData = data.sort((a: MailAccount, b: MailAccount) => a.id - b.id);
                    setAccounts(sortedData);
                    // Default to the first configured account.
                    if (sortedData.length > 0 && selectedAccountId === null) {
                        setSelectedAccountId(sortedData[0].id);
                    }
                }
            } catch (error) {
                console.error('Failed to load accounts:', error);
            }
        };
        loadAccounts();
    }, [selectedAccountId]);

    const selectedAccount = useMemo(
        () => accounts.find(account => account.id === selectedAccountId) ?? null,
        [accounts, selectedAccountId]
    );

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
        <div className="dashboard-layout">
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
                                            onClick={() => {
                                                setSelectedAccountId(account.id);
                                                setIsAccountDropdownOpen(false);
                                            }}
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
                    {isAdmin && (
                        <button
                            className={`nav-item ${activeModule === 'overview' ? 'active' : ''}`}
                            onClick={() => setActiveModule('overview')}
                        >
                            <BarChart3 size={18} />
                            <span>数据总览</span>
                            {activeModule === 'overview' && <div className="active-indicator" />}
                        </button>
                    )}
                    {/* 邮件工单 - 所有人可见 */}
                    <button
                        className={`nav-item ${activeModule === 'tickets' ? 'active' : ''}`}
                        onClick={() => setActiveModule('tickets')}
                    >
                        <FileText size={18} />
                        <span>邮件工单</span>
                        {activeModule === 'tickets' && <div className="active-indicator" />}
                    </button>
                    {/* 客服数据 - 所有人可见 */}
                    <button
                        className={`nav-item ${activeModule === 'agent-stats' ? 'active' : ''}`}
                        onClick={() => setActiveModule('agent-stats')}
                    >
                        <Users size={18} />
                        <span>客服数据</span>
                        {activeModule === 'agent-stats' && <div className="active-indicator" />}
                    </button>
                    {/* 数据分析 - 仅管理员可见 */}
                    {isAdmin && (
                        <button
                            className={`nav-item ${activeModule === 'analytics' ? 'active' : ''}`}
                            onClick={() => setActiveModule('analytics')}
                        >
                            <PieChartIcon size={18} />
                            <span>数据分析</span>
                            {activeModule === 'analytics' && <div className="active-indicator" />}
                        </button>
                    )}
                    {canAccessQualityReview && (
                        <button
                            className={`nav-item ${activeModule === 'quality-review' ? 'active' : ''}`}
                            onClick={() => setActiveModule('quality-review')}
                        >
                            <Shield size={18} />
                            <span>质检中心</span>
                            {activeModule === 'quality-review' && <div className="active-indicator" />}
                        </button>
                    )}
                    {/* 争议查询 - 所有人可见 */}
                    <button
                        className={`nav-item ${activeModule === 'dispute-logs' ? 'active' : ''}`}
                        onClick={() => setActiveModule('dispute-logs')}
                    >
                        <AlertTriangle size={18} />
                        <span>争议查询</span>
                        {activeModule === 'dispute-logs' && <div className="active-indicator" />}
                    </button>
                    {/* 接口信息 - 仅管理员可见 */}
                    {isAdmin && (
                        <button
                            className={`nav-item ${activeModule === 'api-info' ? 'active' : ''}`}
                            onClick={() => setActiveModule('api-info')}
                        >
                            <Key size={18} />
                            <span>接口信息</span>
                            {activeModule === 'api-info' && <div className="active-indicator" />}
                        </button>
                    )}
                    {/* Token 消耗 - 仅管理员可见 */}
                    {isAdmin && (
                        <button
                            className={`nav-item ${activeModule === 'token-usage' ? 'active' : ''}`}
                            onClick={() => setActiveModule('token-usage')}
                        >
                            <Zap size={18} />
                            <span>Token 消耗</span>
                            {activeModule === 'token-usage' && <div className="active-indicator" />}
                        </button>
                    )}
                    {/* Chat - 仅管理员可见 */}
                    {isAdmin && (
                        <button
                            className={`nav-item ${activeModule === 'chat' ? 'active' : ''}`}
                            onClick={() => setActiveModule('chat')}
                        >
                            <MessageCircle size={18} />
                            <span>Chat</span>
                            {activeModule === 'chat' && <div className="active-indicator" />}
                        </button>
                    )}
                </nav>
            </aside>

            <main className="dashboard-main">
                {activeModule === 'overview' && <OverviewModule accountId={selectedAccountId} />}
                {activeModule === 'tickets' && <TicketsModule accountId={selectedAccountId} userRole={userRole} userDepartment={userDepartment} />}
                {activeModule === 'agent-stats' && <AgentStatsModule accountId={selectedAccountId} />}
                {activeModule === 'analytics' && <AnalyticsModule accountId={selectedAccountId} />}
                {activeModule === 'quality-review' && canAccessQualityReview && (
                    <QualityReviewModule
                        accountId={selectedAccountId}
                        onOpenEmail={onOpenEmail || (() => {})}
                    />
                )}
                {activeModule === 'dispute-logs' && <DisputeLogsModule accountId={selectedAccountId} />}
                {activeModule === 'api-info' && <ApiInfoModule account={selectedAccount} accounts={accounts} />}
                {activeModule === 'token-usage' && <TokenUsageModule />}
                {activeModule === 'chat' && <ChatModule />}
            </main>
        </div>
    );
}


// === Overview Module ===
interface OverviewData {
    summary: {
        totalReceived: number;
        totalSent: number;
        todayNew: number;
        pending: number;
    };
    trend: {
        labels: string[];
        received: number[];
        sent: number[];
    };
    categoryDistribution: Array<{
        name: string;
        displayName: string;
        count: number;
        color: string;
    }>;
    statusDistribution: {
        [key: string]: number;
    };
    hourlyActivity: number[];
    responseEfficiency: {
        '1h': number;
        '4h': number;
        '24h': number;
        'more': number;
    };
    period: string;
    generatedAt: string;
}

type ConversationTrendPoint = { date: string; count: number };

type ConversationCategoryDistribution = Array<{
    name: string;
    displayName: string;
    count: number;
    color: string;
}>;

interface ConversationsOverviewData {
    summary: {
        incomingEmails: number;
        uniqueUsers: number;
        sessions: number;
        emailDensity: number;
        handledSessions: number;
        completedSessions: number;
        uncompletedSessions: number;
        replyCompletedSessions: number;
        closeCompletedSessions: number;
        coverageRate: number; // 0..1
        completionRate: number; // 0..1
    };
    trend: {
        sessions: ConversationTrendPoint[];
        completed: ConversationTrendPoint[];
    };
    categoryDistribution: {
        all: ConversationCategoryDistribution;
        completed: ConversationCategoryDistribution;
        uncompleted: ConversationCategoryDistribution;
    };
    meta?: {
        sessionGapHours?: number;
        asOf?: string;
        cutoverDate?: string | null;
        cutoverApplied?: boolean;
        includeLegacy?: boolean;
    };
    range?: {
        start: string;
        end: string;
    };
}

interface IncompleteConversationSession {
    sender: string;
    accountId: number | null;
    sessionIndex: number;
    sessionStart: string;
    sessionEnd: string;
    emailCount: number;
    category: string;
    handlingStatus: string | null;
    latestEmailId: number | null;
    latestSubject: string;
    latestPreview: string;
    handled: boolean;
    completed: boolean;
}

interface IncompleteConversationsResponse {
    sessions: IncompleteConversationSession[];
    total: number;
    page: number;
    limit: number;
    sessionGapHours: number;
    range?: {
        start: string;
        end: string;
    };
}

function HelpTip({ text }: { text: string }) {
    return (
        <button
            type="button"
            className="help-icon"
            data-tooltip={text}
            title={text}
            aria-label={text}
        >
            <Info size={14} />
        </button>
    );
}

function OverviewModule({ accountId }: { accountId: number | null }) {
    const [showCompare, setShowCompare] = useState(false);

    const [data, setData] = useState<OverviewData | null>(null);
    const [compareData, setCompareData] = useState<OverviewData | null>(null);
    const [conversationData, setConversationData] = useState<ConversationsOverviewData | null>(null);
    const [loading, setLoading] = useState(true);

    // Incomplete conversations drawer
    const [showIncompleteDrawer, setShowIncompleteDrawer] = useState(false);
    const [incompleteSessions, setIncompleteSessions] = useState<IncompleteConversationSession[]>([]);
    const [incompleteTotal, setIncompleteTotal] = useState(0);
    const [incompletePage, setIncompletePage] = useState(1);
    const [incompleteLoading, setIncompleteLoading] = useState(false);

    // Legacy imported data is excluded from operational stats by default.

    // Date filter UI state (decoupled from query to avoid fetching on every change)
    const [uiStartDate, setUiStartDate] = useState<string>('');
    const [uiEndDate, setUiEndDate] = useState<string>('');
    const [uiCompareStartDate, setUiCompareStartDate] = useState<string>('');
    const [uiCompareEndDate, setUiCompareEndDate] = useState<string>('');

    // Applied query state (used for fetching)
    const [queryRange, setQueryRange] = useState<{ startDate: string; endDate: string }>({ startDate: '', endDate: '' });
    const [queryCompareRange, setQueryCompareRange] = useState<{ startDate: string; endDate: string }>({ startDate: '', endDate: '' });



    // Auto-fill comparison dates when toggled
    useEffect(() => {
        if (showCompare && !uiCompareStartDate && !uiCompareEndDate) {
            // Default to last 30 days (user can adjust before applying)
            const end = new Date();
            const start = new Date();
            start.setDate(end.getDate() - 30);
            setUiCompareStartDate(start.toISOString().split('T')[0]);
            setUiCompareEndDate(end.toISOString().split('T')[0]);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [showCompare]);

    // Hide comparison effects immediately when toggle is off
    useEffect(() => {
        if (!showCompare) {
            setCompareData(null);
        }
    }, [showCompare]);

    const normalizeRange = (start: string, end: string) => {
        if (!start || !end) return { startDate: '', endDate: '' };
        if (start <= end) return { startDate: start, endDate: end };
        return { startDate: end, endDate: start };
    };

    const fetchOverviewData = async (options?: { range?: { startDate: string; endDate: string }; compareRange?: { startDate: string; endDate: string } }) => {
        try {
            setLoading(true);
            const token = localStorage.getItem('token');
            const headers = { 'Authorization': `Bearer ${token}` };

            const buildQuery = (start: string, end: string) => {
                const params = new URLSearchParams();
                if (start && end) {
                    params.append('startDate', start);
                    params.append('endDate', end);
                } else {
                    params.append('period', '30d');
                }
                // Add accountId filter
                if (accountId !== null) {
                    params.append('accountId', String(accountId));
                }
                return params;
            };

            const primaryRange = options?.range ?? queryRange;
            const compareRange = options?.compareRange ?? queryCompareRange;

            const primaryQuery = buildQuery(primaryRange.startDate, primaryRange.endDate).toString();
            const conversationsQuery = (() => {
                const params = buildQuery(primaryRange.startDate, primaryRange.endDate);
                return params.toString();
            })();

            // Fetch Primary Data (overview + conversations)
            const [overviewRes, conversationsRes] = await Promise.all([
                fetch(`/api/statistics/overview?${primaryQuery}`, { headers }),
                fetch(`/api/statistics/conversations?${conversationsQuery}`, { headers }),
            ]);

            if (overviewRes.ok) {
                const json = await overviewRes.json();
                setData(json);
            }
            if (conversationsRes.ok) {
                const json = await conversationsRes.json();
                setConversationData(json);
            }

            // Fetch Comparison Data if enabled
            if (showCompare && compareRange.startDate && compareRange.endDate) {
                const compareQuery = buildQuery(compareRange.startDate, compareRange.endDate).toString();
                const [compareRes] = await Promise.all([
                    fetch(`/api/statistics/overview?${compareQuery}`, { headers }),
                ]);

                if (compareRes.ok) {
                    const compareJson = await compareRes.json();
                    setCompareData(compareJson);
                }
            } else {
                setCompareData(null);
            }

        } catch (error) {
            console.error('Failed to fetch overview stats', error);
        } finally {
            setLoading(false);
        }
    };

    const formatPercent = (value: number) => {
        if (!Number.isFinite(value)) return '-';
        return `${(value * 100).toFixed(1)}%`;
    };

    const formatAsOfLabel = (value: string | undefined) => {
        if (!value) return '';
        const d = new Date(value);
        if (!Number.isFinite(d.getTime())) return '';
        return d.toLocaleString('zh-CN');
    };

    const loadIncompleteSessions = async (pageToLoad: number) => {
        if (!conversationData) return;
        const startDate = (queryRange.startDate && queryRange.endDate) ? queryRange.startDate : '';
        const endDate = (queryRange.startDate && queryRange.endDate) ? queryRange.endDate : '';

        try {
            setIncompleteLoading(true);
            const token = localStorage.getItem('token');
            const params = new URLSearchParams();
            if (startDate && endDate) {
                params.append('startDate', startDate);
                params.append('endDate', endDate);
            } else {
                params.append('period', '30d');
            }
            if (accountId !== null) {
                params.append('accountId', String(accountId));
            }
            params.append('page', String(pageToLoad));
            params.append('limit', '50');

            const res = await fetch(`/api/statistics/conversations/incomplete?${params.toString()}`, {
                headers: { 'Authorization': `Bearer ${token}` },
            });
            if (!res.ok) return;
            const json: IncompleteConversationsResponse = await res.json();
            setIncompleteSessions(Array.isArray(json.sessions) ? json.sessions : []);
            setIncompleteTotal(Number(json.total) || 0);
            setIncompletePage(Number(json.page) || pageToLoad);
        } catch (err) {
            console.error('Failed to load incomplete sessions', err);
        } finally {
            setIncompleteLoading(false);
        }
    };

    useEffect(() => {
        if (accountId !== null) {
            fetchOverviewData();
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [accountId]);

    const renderGrowth = (current: number, previous: number) => {
        if (!previous) return null;
        const diff = current - previous;
        const percent = ((diff / previous) * 100).toFixed(1);
        const isPositive = diff >= 0;
        return (
            <div className={`growth-tag ${isPositive ? 'positive' : 'negative'}`}>
                {isPositive ? '↑' : '↓'} {Math.abs(Number(percent))}%
            </div>
        );
    };

    const categoryDistributionData = normalizeCategoryDistribution(data?.categoryDistribution);
    const categoryChartHeight = Math.max(240, categoryDistributionData.length * 28 + 60);



    const primaryRangeStats = useMemo(() => {
        const received = data?.trend?.received?.reduce((sum, value) => sum + (Number(value) || 0), 0) ?? 0;
        return { received };
    }, [data]);

    const compareRangeStats = useMemo(() => {
        const received = compareData?.trend?.received?.reduce((sum, value) => sum + (Number(value) || 0), 0) ?? 0;
        return { received };
    }, [compareData]);



    if (loading && !data) {
        return (
            <div className="overview-container fade-in">
                <div className="loading-state">
                    <Loader size={24} className="spin" />
                    <span>加载数据中...</span>
                </div>
            </div>
        );
    }

    return (
        <div className="overview-container fade-in">
            {/* Header Section */}
            {/* Header: Title + KPIs + Date Picker */}
            <div className="overview-header-row">
                <div className="header-left">
                    <h2 className="overview-title">数据总览</h2>
                </div>

                {/* KPI Metrics in Header - Expanded Layout */}
                <div className="header-kpi-group">
                    <div className="mini-kpi-item received">
                        <div className="label">总收件</div>
                        <div className="value">{data ? formatNumber(data.summary.totalReceived) : '-'}</div>
                        {showCompare && compareData && renderGrowth(data?.summary.totalReceived || 0, compareData.summary.totalReceived)}
                    </div>
                    <div className="mini-kpi-item sent">
                        <div className="label">总回复</div>
                        <div className="value">{data ? formatNumber(data.summary.totalSent) : '-'}</div>
                        {showCompare && compareData && renderGrowth(data?.summary.totalSent || 0, compareData.summary.totalSent)}
                    </div>
                    <div className="mini-kpi-item today">
                        <div className="label">今日新增</div>
                        <div className="value">{data ? formatNumber(data.summary.todayNew) : '-'}</div>
                        {showCompare && compareData && renderGrowth(data?.summary.todayNew || 0, compareData.summary.todayNew)}
                    </div>
                </div>

                {/* Filters - Minimal Date Picker */}
                <div className="header-controls-col">
                    <div className="date-filter-row">
                        {/* Primary Date Range */}
                        <DateRangePicker
                            startDate={uiStartDate}
                            endDate={uiEndDate}
                            onChange={(start, end) => {
                                setUiStartDate(start);
                                setUiEndDate(end);
                                // Trigger update immediately
                                const nextRange = normalizeRange(start, end);
                                const nextCompareRange = normalizeRange(uiCompareStartDate, uiCompareEndDate);
                                setQueryRange(nextRange);
                                setQueryCompareRange(nextCompareRange);
                                fetchOverviewData({ range: nextRange, compareRange: nextCompareRange });
                            }}
                            maxDate={new Date().toISOString().split('T')[0]}
                        />

                        {/* Compare Toggle */}
                        <label className="compare-chip">
                            <input
                                type="checkbox"
                                checked={showCompare}
                                onChange={(e) => setShowCompare(e.target.checked)}
                            />
                            <span>对比</span>
                        </label>

                        {/* Compare Date Range */}
                        {showCompare && (
                            <div className="fade-in-scale">
                                <DateRangePicker
                                    startDate={uiCompareStartDate}
                                    endDate={uiCompareEndDate}
                                    onChange={(start, end) => {
                                        setUiCompareStartDate(start);
                                        setUiCompareEndDate(end);
                                        // Trigger update immediately
                                        const nextRange = normalizeRange(uiStartDate, uiEndDate);
                                        const nextCompareRange = normalizeRange(start, end);
                                        setQueryRange(nextRange);
                                        setQueryCompareRange(nextCompareRange);
                                        fetchOverviewData({ range: nextRange, compareRange: nextCompareRange });
                                    }}
                                    maxDate={new Date().toISOString().split('T')[0]}
                                />
                            </div>
                        )}
                    </div>
                </div>
            </div>



            {/* Management/Ops: Conversations Overview (会话口径) */}
            <div className="glass-card conversation-overview-panel full-width">
                <div className="panel-header">
                    <div className="header-title-group">
                        <h3>
                            <MessageCircle size={18} /> 邮件支持会话概览
                            <span className="range-chip neutral">
                                窗口: {conversationData?.meta?.sessionGapHours ?? 24}h
                            </span>
                            {conversationData?.meta?.asOf && (
                                <span className="range-chip neutral">
                                    截至: {formatAsOfLabel(conversationData.meta.asOf) || '当前'}
                                </span>
                            )}
                            {conversationData?.meta?.cutoverDate && (
                                <span className="range-chip neutral">
                                    上线: {conversationData.meta.cutoverDate}
                                    {conversationData.meta.cutoverApplied ? '（已截断）' : ''}
                                </span>
                            )}
                        </h3>
                        <div className="panel-desc">
                            以"会话"为统计单位，同一收件账号+发件人在窗口时间内的来信聚合为1个会话
                            {conversationData?.meta?.cutoverApplied ? '；为避免历史导入数据干扰，已按上线日期截断统计口径' : ''}
                            {conversationData?.meta?.asOf ? '；完成/未完成以“截至时间”为准（便于查看当前积压）' : ''}
                        </div>
                    </div>
                </div>

                {conversationData ? (
                    <>
                        <div className="conversation-kpi-grid">
                            <div className="conversation-kpi">
                                <div className="label">收件邮件数</div>
                                <div className="value">{formatNumber(conversationData.summary.incomingEmails)}</div>
                                <div className="desc">来信封数，仅收件箱，衡量流量</div>
                            </div>
                            <div className="conversation-kpi">
                                <div className="label">咨询用户数</div>
                                <div className="value">{formatNumber(conversationData.summary.uniqueUsers)}</div>
                                <div className="desc">唯一发件人数量（去重）</div>
                            </div>
                            <div className="conversation-kpi">
                                <div className="label">会话数</div>
                                <div className="value">{formatNumber(conversationData.summary.sessions)}</div>
                                <div className="desc">按{conversationData?.meta?.sessionGapHours ?? 24}h窗口聚合的需求单元</div>
                            </div>

                            <div className="conversation-kpi">
                                <div className="label">已处理会话数</div>
                                <div className="value">{formatNumber(conversationData.summary.handledSessions)}</div>
                                <div className="sub">{formatPercent(conversationData.summary.coverageRate)} 覆盖</div>
                                <div className="desc">已进入处理或已完成</div>
                            </div>
                            <div className="conversation-kpi">
                                <div className="label">已完成会话数</div>
                                <div className="value">{formatNumber(conversationData.summary.completedSessions)}</div>
                                <div className="sub">{formatPercent(conversationData.summary.completionRate)} 完成率</div>
                                <div className="desc">含回复{formatNumber(conversationData.summary.replyCompletedSessions)}个 + 结案{formatNumber(conversationData.summary.closeCompletedSessions)}个</div>
                            </div>
                            <div className="conversation-kpi actionable">
                                <div className="label">未完成会话数</div>
                                <div className="value">{formatNumber(conversationData.summary.uncompletedSessions)}</div>
                                <button
                                    type="button"
                                    className="action-link"
                                    onClick={() => {
                                        setShowIncompleteDrawer(true);
                                        loadIncompleteSessions(1);
                                    }}
                                >
                                    查看列表
                                </button>
                                <div className="desc">截至当前仍未完成的会话存量</div>
                            </div>
                        </div>

                    </>
                ) : (
                    <div className="loading-skeleton" style={{ height: 220 }} />
                )}
            </div>

            {/* Incomplete Conversations Drawer */}
            {showIncompleteDrawer && (
                <div className="conversation-drawer-overlay" onClick={() => setShowIncompleteDrawer(false)}>
                    <div className="conversation-drawer" onClick={(e) => e.stopPropagation()}>
                        <div className="conversation-drawer-header">
                            <div className="title">
                                未完成会话列表
                                <span className="count-chip">{formatNumber(incompleteTotal)} 个</span>
                                <HelpTip text="未完成会话：本区间内发起、截至当前仍未满足“回复完成/结案完成”的会话。列表默认按最近来信时间倒序，便于先处理最新需求。" />
                            </div>
                            <button className="close-btn" type="button" onClick={() => setShowIncompleteDrawer(false)}>
                                <X size={18} />
                            </button>
                        </div>

                        <div className="conversation-drawer-body">
                            {incompleteLoading ? (
                                <div className="loading-state">
                                    <Loader size={20} className="spin" />
                                    <span>加载中...</span>
                                </div>
                            ) : (
                                <>
                                    <div className="conversation-drawer-list">
                                        {incompleteSessions.map((s) => (
                                            <div key={`${s.accountId ?? 'all'}-${s.sender}-${s.sessionIndex}`} className="conversation-row">
                                                <div className="row-main">
                                                    <div className="sender">{s.sender}</div>
                                                    <div className="meta">
                                                        <span className="pill">封数 {s.emailCount}</span>
                                                        {s.handlingStatus && <span className="pill">状态 {s.handlingStatus}</span>}
                                                        <span className="pill">最近 {new Date(s.sessionEnd).toLocaleString('zh-CN')}</span>
                                                    </div>
                                                    <div className="subject">{s.latestSubject || '（无主题）'}</div>
                                                    {s.latestPreview && <div className="preview">{s.latestPreview}</div>}
                                                </div>

                                                <div className="row-actions">
                                                    <button
                                                        type="button"
                                                        className="btn-secondary"
                                                        disabled={!s.latestEmailId}
                                                        onClick={() => {
                                                            if (!s.latestEmailId) return;
                                                            const params = new URLSearchParams();
                                                            params.set('emailId', String(s.latestEmailId));
                                                            if (s.accountId !== null) params.set('accountId', String(s.accountId));
                                                            window.location.href = `/?${params.toString()}`;
                                                        }}
                                                    >
                                                        打开邮件
                                                    </button>
                                                </div>
                                            </div>
                                        ))}
                                        {!incompleteSessions.length && (
                                            <div className="empty-state compact">
                                                <span>当前筛选区间内暂无未完成会话</span>
                                            </div>
                                        )}
                                    </div>

                                    {incompleteTotal > 50 && (
                                        <div className="conversation-drawer-footer">
                                            <button
                                                type="button"
                                                className="btn-secondary"
                                                disabled={incompletePage <= 1}
                                                onClick={() => loadIncompleteSessions(Math.max(1, incompletePage - 1))}
                                            >
                                                上一页
                                            </button>
                                            <div className="page-indicator">
                                                第 {incompletePage} 页
                                            </div>
                                            <button
                                                type="button"
                                                className="btn-secondary"
                                                disabled={incompletePage * 50 >= incompleteTotal}
                                                onClick={() => loadIncompleteSessions(incompletePage + 1)}
                                            >
                                                下一页
                                            </button>
                                        </div>
                                    )}
                                </>
                            )}
                        </div>
                    </div>
                </div>
            )}

            {/* Charts Grid */}
            <div className="charts-grid-layout">

                {/* 1. Trend Chart (Full Width) */}
                <div className="glass-card chart-panel full-width">
                    <div className="panel-header">
                        <div className="header-title-group">
                            <h3>
                                <Activity size={18} /> 邮件流量趋势
                                {data && (
                                    <span className="range-chip received">
                                        筛选收件: {formatNumber(primaryRangeStats.received)}
                                    </span>
                                )}
                            </h3>
                            {data && showCompare && compareData && (
                                <span className="range-chip received compare">
                                    对比收件: {formatNumber(compareRangeStats.received)}
                                </span>
                            )}
                        </div>
                        <div className="legend-custom">
                            <span className="legend-item received">
                                <span className="dot"></span> 收件
                            </span>
                        </div>
                    </div>
                    <div className="chart-wrapper">
                        {data && data.trend ? (
                            <ResponsiveContainer width="100%" height="100%">
                                <AreaChart data={data.trend.labels.map((label, i) => ({
                                    userId: label, // Using userId as label key to match Recharts expectations if needed, or just labels
                                    name: label,
                                    received: data.trend.received[i],
                                    compReceived: compareData?.trend?.received[i],
                                }))} margin={{ top: 10, right: 30, left: 0, bottom: 0 }}>
                                    <defs>
                                        <linearGradient id="colorReceived" x1="0" y1="0" x2="0" y2="1">
                                            <stop offset="5%" stopColor="rgb(var(--accent-blue-rgb))" stopOpacity={0.3} />
                                            <stop offset="95%" stopColor="rgb(var(--accent-blue-rgb))" stopOpacity={0} />
                                        </linearGradient>
                                    </defs>
                                    <XAxis dataKey="name" stroke="var(--text-muted)" fontSize={12} tickLine={false} axisLine={false} />
                                    <YAxis stroke="var(--text-muted)" fontSize={12} tickLine={false} axisLine={false} />
                                    <Tooltip
                                        contentStyle={{ backgroundColor: 'var(--chart-tooltip-bg)', border: '1px solid var(--chart-tooltip-border)', borderRadius: '12px', boxShadow: 'var(--chart-tooltip-shadow)' }}
                                        itemStyle={{ color: 'var(--text-primary)', padding: '2px 0' }}
                                        formatter={(value: number | string | undefined, name: string | undefined) => {
                                            const map: Record<string, string> = {
                                                received: '当前收件',
                                                compReceived: '对比收件',
                                            };
                                            const safeValue = value ?? 0;
                                            const safeName = name || '';
                                            return [safeValue, map[safeName] || safeName];
                                        }}
                                        labelStyle={{ color: 'var(--text-muted)', marginBottom: '8px' }}
                                    />
                                    <CartesianGrid vertical={false} stroke="var(--chart-grid)" />

                                    {/* Comparison Lines (Dashed) */}
                                    {compareData && (
                                        <Area
                                            type="monotone"
                                            dataKey="compReceived"
                                            stroke="rgb(var(--accent-blue-rgb))"
                                            strokeWidth={2}
                                            strokeDasharray="5 5"
                                            fill="none"
                                            animationDuration={1500}
                                            activeDot={{ r: 4, strokeWidth: 0 }}
                                        />
                                    )}

                                    {/* Main Lines (Solid) */}
                                    <Area
                                        type="monotone"
                                        dataKey="received"
                                        stroke="rgb(var(--accent-blue-rgb))"
                                        strokeWidth={3}
                                        fillOpacity={1}
                                        fill="url(#colorReceived)"
                                        animationDuration={1500}
                                    />
                                </AreaChart>
                            </ResponsiveContainer>
                        ) : <div className="loading-skeleton" />}
                    </div>
                </div>

                {/* 2. Category Distribution (Horizontal Bar) */}
                <div className="glass-card chart-panel span-col-2">
                    <div className="panel-header">
                        <h3><Tag size={18} /> 问题类型分布</h3>
                    </div>
                    <div className="chart-wrapper" style={{ height: `${categoryChartHeight}px` }}>
                        {data ? (
                            <ResponsiveContainer width="100%" height="100%">
                                <BarChart
                                    layout="vertical"
                                    data={categoryDistributionData}
                                    margin={{ top: 5, right: 30, left: 40, bottom: 5 }}
                                >
                                    <XAxis type="number" stroke="var(--text-muted)" fontSize={12} tickLine={false} axisLine={false} />
                                    <YAxis
                                        dataKey="displayName"
                                        type="category"
                                        width={120}
                                        tick={{ fill: 'var(--text-secondary)', fontSize: 12 }}
                                        axisLine={false}
                                        tickLine={false}
                                        interval={0}
                                    />
                                    <Tooltip content={<CategoryBarTooltip />} cursor={{ fill: 'var(--chart-cursor)' }} />
                                    <Bar dataKey="count" barSize={20} radius={[0, 4, 4, 0]}>
                                        {categoryDistributionData.map((entry, index) => (
                                            <Cell key={`cell-${index}`} fill={entry.color || '#8884d8'} />
                                        ))}
                                    </Bar>
                                </BarChart>
                            </ResponsiveContainer>
                        ) : <div className="loading-skeleton" />}
                    </div>
                </div>

                {/* 3. Hourly Activity (Heatmap) */}
                <div className="glass-card chart-panel">
                    <div className="panel-header">
                        <h3><CheckCircle size={18} /> 处理状态分布</h3>
                    </div>
                    <div className="chart-wrapper" style={{ height: '400px' }}>
                        {data ? (
                            <ResponsiveContainer width="100%" height="100%">
                                {(() => {
                                    const statusData = buildStatusDistributionData(data.statusDistribution);
                                    const hasAnyStatus = statusData.some(entry => Number(entry.count) > 0);
                                    if (!hasAnyStatus) {
                                        return (
                                            <div className="empty-state">
                                                <CheckCircle size={32} />
                                                <span>该筛选区间内暂无已设置处理状态的数据</span>
                                            </div>
                                        );
                                    }
                                    return (
                                        <BarChart
                                            data={statusData}
                                            margin={{ top: 5, right: 20, left: 10, bottom: 40 }}
                                        >
                                            <XAxis
                                                dataKey="label"
                                                type="category"
                                                stroke="var(--text-muted)"
                                                tick={{ fill: 'var(--text-secondary)', fontSize: 12 }}
                                                tickLine={false}
                                                axisLine={false}
                                                interval={0}
                                                angle={-20}
                                                textAnchor="end"
                                                height={60}
                                            />
                                            <YAxis type="number" stroke="var(--text-muted)" fontSize={12} tickLine={false} axisLine={false} allowDecimals={false} />
                                            <Tooltip content={<StatusBarTooltip />} cursor={{ fill: 'var(--chart-cursor)' }} />
                                            <Bar dataKey="count" barSize={28} radius={[4, 4, 0, 0]}>
                                                {statusData.map((entry, index) => (
                                                    <Cell key={`status-cell-${index}`} fill={entry.color} />
                                                ))}
                                            </Bar>
                                        </BarChart>
                                    );
                                })()}
                            </ResponsiveContainer>
                        ) : <div className="loading-skeleton" />}
                    </div>
                </div>

            </div>
        </div>
    );
}

type CategoryDistributionEntry = { name: string; displayName: string; count: number; color: string };
function normalizeCategoryDistribution(entries: CategoryDistributionEntry[] | undefined | null): CategoryDistributionEntry[] {
    const looksChinese = (value: string) => /[\u4e00-\u9fff\u3400-\u4dbf\uff00-\uffef\u3000-\u303f]/.test(String(value || ''));
    return (entries || []).map(item => ({
        ...item,
        displayName: (() => {
            const label = String(item.displayName || '').trim();
            if (label) return label;
            const fallback = String(item.name || '').trim();
            if (fallback && looksChinese(fallback)) return fallback;
            return '未设置';
        })(),
    }));
}
function CategoryBarTooltip({ active, payload }: { active?: boolean; payload?: Array<{ payload?: CategoryDistributionEntry }> }) {
    if (!active || !payload || payload.length === 0) return null;
    const item = payload[0]?.payload;
    if (!item) return null;

    const displayName = item.displayName || item.name || '未分类';
    const count = Number(item.count) || 0;
    const color = item.color || '#95A5A6';

    return (
        <div className="dashboard-tooltip">
            <div className="tooltip-title">
                <span className="tooltip-dot" style={{ backgroundColor: color }} />
                <span>{displayName}</span>
            </div>
            <div className="tooltip-row">
                <span className="tooltip-label">数量</span>
                <span className="tooltip-value">{new Intl.NumberFormat('en-US').format(count)}</span>
            </div>
        </div>
    );
}

type StatusDistributionEntry = { key: HandlingStatus; label: string; count: number; color: string };
function buildStatusDistributionData(statusDistribution: Record<string, number> | undefined): StatusDistributionEntry[] {
    const dist = statusDistribution || {};

    const getCount = (key: string) => Number(dist[key]) || 0;

    return [
        { key: 'replied_closed', label: '回复-完结', count: getCount('replied_closed'), color: 'rgb(var(--accent-green-rgb))' },
        { key: 'replied_followup', label: '回复-跟进', count: getCount('replied_followup'), color: 'var(--accent-gold)' },
        { key: 'pending_verification', label: '等待核实', count: getCount('pending_verification'), color: 'rgb(var(--accent-blue-rgb))' },
        { key: 'on_hold', label: '挂起', count: getCount('on_hold'), color: 'var(--text-muted)' },
    ];
}

function StatusBarTooltip({ active, payload }: { active?: boolean; payload?: Array<{ payload?: StatusDistributionEntry }> }) {
    if (!active || !payload || payload.length === 0) return null;
    const item = payload[0]?.payload;
    if (!item) return null;

    return (
        <div className="dashboard-tooltip">
            <div className="tooltip-title">
                <span className="tooltip-dot" style={{ backgroundColor: item.color }} />
                <span>{item.label}</span>
            </div>
            <div className="tooltip-row">
                <span className="tooltip-label">数量</span>
                <span className="tooltip-value">{new Intl.NumberFormat('en-US').format(Number(item.count) || 0)}</span>
            </div>
        </div>
    );
}

// === Agent Stats Module (Placeholder) ===
// 隐藏的客服人员名单（不显示在客服数据页面）
const HIDDEN_STAFF_NAMES = ['何丹丹', '杨明', '王奎', '鞠静'];
const SPECIAL_REPLY_OWNED_USER_ID = 2;

function AgentStatsModule({ accountId }: { accountId: number | null }) {
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [agents, setAgents] = useState<Array<{
        id: number;
        username: string;
        displayName: string;
        role: string;
        department?: string;
        assignedTicketCount: number;
        handledTicketCount: number;
    }>>([]);
    const [dailyTrend, setDailyTrend] = useState<Array<{ date: string; assigned: number; handled: number }>>([]);

    const [uiStartDate, setUiStartDate] = useState<string>('');
    const [uiEndDate, setUiEndDate] = useState<string>('');
    const [queryRange, setQueryRange] = useState<{ startDate: string; endDate: string }>({ startDate: '', endDate: '' });



    const [selectedAgent, setSelectedAgent] = useState<{ id: number; displayName: string } | null>(null);
    type AgentDetailTicketRow = {
        ticketId: number;
        emailId: number;
        latestAssignedAt?: string | null;
        handledAt?: string | null;
        email: {
            id: number;
            subject: string;
            from: string;
            receivedAt: string;
            folder?: string;
            category?: string | null;
            handlingStatus?: HandlingStatus | null;
            isReplied?: boolean;
            isForwarded?: boolean;
            notes?: string | null;
        };
    };
    type AgentDetailResponse = {
        agent: { id: number; username: string; displayName: string; role: string };
        summary: { assignedTicketCount: number; handledTicketCount: number };
        categoryDistribution: CategoryDistributionEntry[];
        statusDistribution: Record<string, number>;
        tickets: AgentDetailTicketRow[];
        pagination: { page: number; limit: number; total: number; totalPages: number };
        period: { startDate: string; endDate: string };
        generatedAt: string;
    };
    const [detail, setDetail] = useState<AgentDetailResponse | null>(null);
    const [detailLoading, setDetailLoading] = useState(false);
    const [detailError, setDetailError] = useState<string | null>(null);
    const [detailPage, setDetailPage] = useState(1);
    const [categories, setCategories] = useState<Category[]>([]);

    useEffect(() => {
        const fetchCategories = async () => {
            try {
                const token = localStorage.getItem('token');
                const res = await fetch('/api/categories', {
                    headers: { 'Authorization': `Bearer ${token}` }
                });
                if (res.ok) {
                    const json = await res.json();
                    setCategories(json);
                }
            } catch (e) {
                console.error('Failed to fetch categories', e);
            }
        };
        fetchCategories();
    }, []);

    const getHandlingStatusInfo = (value: string | null | undefined) => {
        const map: Record<string, { label: string; color: string }> = {
            replied_closed: { label: '回复-完结', color: '#10b981' },
            replied_followup: { label: '回复-跟进', color: '#f59e0b' },
            pending_verification: { label: '等待核实', color: '#3b82f6' },
            on_hold: { label: '挂起', color: '#6b7280' },
        };
        return value && map[value] ? map[value] : { label: value || '未设置', color: '#9ca3af' };
    };

    const getCategoryInfo = (categoryName: string | null | undefined) => {
        const key = categoryName || '';
        const category = categories.find(c => c.name === key);
        return {
            label: category?.displayName || categoryName || '未分类',
            color: category?.color || '#9ca3af'
        };
    };



    const fetchAgents = async (range: { startDate: string; endDate: string }) => {
        try {
            setLoading(true);
            setError(null);
            const token = localStorage.getItem('token');
            const headers = { 'Authorization': `Bearer ${token}` };

            const params = new URLSearchParams();
            if (range.startDate && range.endDate) {
                params.append('startDate', range.startDate);
                params.append('endDate', range.endDate);
            } else {
                params.append('period', '30d');
            }
            // Add accountId filter
            if (accountId !== null) {
                params.append('accountId', String(accountId));
            }

            const res = await fetch(`/api/statistics/agents/summary?${params.toString()}`, { headers });
            if (!res.ok) throw new Error('获取客服数据失败');
            const json = await res.json();
            setAgents(json.agents || []);
            setDailyTrend(json.dailyTrend || []);
        } catch (e: unknown) {
            setError(e instanceof Error ? e.message : '获取客服数据失败');
        } finally {
            setLoading(false);
        }
    };

    const normalizeRange = (start: string, end: string) => {
        if (!start || !end) return { startDate: '', endDate: '' };
        if (start <= end) return { startDate: start, endDate: end };
        return { startDate: end, endDate: start };
    };

    const fetchAgentDetail = async (agentId: number, page = 1) => {
        try {
            setDetailLoading(true);
            setDetailError(null);
            const token = localStorage.getItem('token');
            const headers = { 'Authorization': `Bearer ${token}` };

            const params = new URLSearchParams();
            if (queryRange.startDate && queryRange.endDate) {
                params.append('startDate', queryRange.startDate);
                params.append('endDate', queryRange.endDate);
            } else {
                params.append('period', '30d');
            }
            // Add accountId filter
            if (accountId !== null) {
                params.append('accountId', String(accountId));
            }
            params.append('page', String(page));
            params.append('limit', '15');

            const res = await fetch(`/api/statistics/agents/${agentId}/detail?${params.toString()}`, { headers });
            if (!res.ok) throw new Error('获取客服详情失败');
            const json = await res.json();
            setDetail(json);
        } catch (e: unknown) {
            setDetailError(e instanceof Error ? e.message : '获取客服详情失败');
        } finally {
            setDetailLoading(false);
        }
    };

    useEffect(() => {
        if (accountId !== null) {
            fetchAgents(queryRange);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [accountId]);

    const handleDateChange = (start: string, end: string) => {
        setUiStartDate(start);
        setUiEndDate(end);

        // Trigger fetch immediately
        const nextRange = normalizeRange(start, end);
        setQueryRange(nextRange);
        fetchAgents(nextRange);
        if (selectedAgent) {
            setDetailPage(1);
            fetchAgentDetail(selectedAgent.id, 1);
        }
    };

    const openAgentDetail = (agent: { id: number; displayName: string }) => {
        setSelectedAgent(agent);
        setDetail(null);
        setDetailPage(1);
        fetchAgentDetail(agent.id, 1);
    };

    const closeAgentDetail = () => {
        setSelectedAgent(null);
        setDetail(null);
        setDetailPage(1);
        setDetailError(null);
    };

    return (
        <div className="agent-stats-container fade-in">
            <div className="agent-stats-header">
                <div className="header-left">
                    <h2 className="overview-title">客服数据</h2>
                    <p className="agent-stats-subtitle">客服数据按当前筛选时间周期统计；指派表示该周期内归属并进入其工作量的邮件，处理量按真实处理动作归属统计</p>
                </div>

                <div className="agent-stats-controls">
                    <DateRangePicker
                        startDate={uiStartDate}
                        endDate={uiEndDate}
                        onChange={handleDateChange}
                        maxDate={new Date().toISOString().split('T')[0]}
                        align="right"
                    />
                </div>
            </div>

            {error && (
                <div className="error-state">
                    <AlertCircle size={32} />
                    <span>{error}</span>
                    <button type="button" onClick={() => fetchAgents(queryRange)}>重试</button>
                </div>
            )}

            {loading && agents.length === 0 && !error && (
                <div className="loading-state">
                    <Loader size={24} className="spin" />
                    <span>加载客服数据中...</span>
                </div>
            )}

            {(() => {
                // Calculate aggregate stats - split by department
                // 注意：本页全部按当前筛选时间周期统计；支持组不参与指派口径。
                const agentAssigned = agents.filter(a => a.department === 'agent').reduce((sum, a) => sum + (Number(a.assignedTicketCount) || 0), 0);
                const totalAssigned = agents.reduce((sum, a) => sum + (Number(a.assignedTicketCount) || 0), 0);
                const agentHandled = agents.filter(a => a.department === 'agent').reduce((sum, a) => sum + (Number(a.handledTicketCount) || 0), 0);
                // 支持组处理量包括：支持组 + 管理员（superadmin/admin角色）
                const supportHandled = agents.filter(a => a.department === 'support' || a.role === 'superadmin' || a.role === 'admin').reduce((sum, a) => sum + (Number(a.handledTicketCount) || 0), 0);
                const totalHandled = agentHandled + supportHandled;
                const completionRate = agentAssigned > 0
                    ? Math.round((agentHandled / agentAssigned) * 100)
                    : 0;
                const activeAgentsCount = agents.filter(a => (a.department === 'agent' || a.department === 'support' || a.id === SPECIAL_REPLY_OWNED_USER_ID) && (Number(a.handledTicketCount) || 0) > 0).length;

                // Prepare chart data (exclude hidden staff)
                const chartData = agents
                    .filter(a => a.department === 'agent' && !HIDDEN_STAFF_NAMES.includes(a.displayName))
                    .map(a => ({
                        name: a.displayName || a.username,
                        assigned: Number(a.assignedTicketCount) || 0,
                        handled: Number(a.handledTicketCount) || 0
                    }))
                    .sort((a, b) => b.assigned - a.assigned); // Sort by workload

                return (
                    <div className="stats-dashboard fade-in">
                        {/* 1. Team Overview Cards */}
                        <div className="stats-overview-cards">
                            <div className="glass-card stat-card">
                                <div className="stat-icon-wrapper blue">
                                    <FileText size={24} />
                                </div>
                                <div className="stat-content">
                                    <span className="stat-label">周期内指派工单</span>
                                    <span className="stat-value">{formatNumber(totalAssigned)}</span>
                                </div>
                            </div>
                            <div className="glass-card stat-card">
                                <div className="stat-icon-wrapper green">
                                    <CheckCircle size={24} />
                                </div>
                                <div className="stat-content">
                                    <span className="stat-label">总已处理</span>
                                    <span className="stat-value">{formatNumber(totalHandled)}</span>
                                    <div className="stat-breakdown">
                                        <span className="breakdown-item agent">
                                            <User size={12} />
                                            <span>客服</span>
                                            <strong>{formatNumber(agentHandled)}</strong>
                                        </span>
                                        <span className="breakdown-divider"></span>
                                        <span className="breakdown-item admin">
                                            <Shield size={12} />
                                            <span>支持组</span>
                                            <strong>{formatNumber(supportHandled)}</strong>
                                        </span>
                                    </div>
                                </div>
                            </div>
                            <div className="glass-card stat-card">
                                <div className="stat-icon-wrapper purple">
                                    <Activity size={24} />
                                </div>
                                <div className="stat-content">
                                    <span className="stat-label">周期内处理率</span>
                                    <span className="stat-value">{completionRate}%</span>
                                </div>
                            </div>
                            <div className="glass-card stat-card">
                                <div className="stat-icon-wrapper orange">
                                    <Users size={24} />
                                </div>
                                <div className="stat-content">
                                    <span className="stat-label">活跃客服</span>
                                    <span className="stat-value">{activeAgentsCount} <span className="stat-sub">/ {agents.length}</span></span>
                                </div>
                            </div>
                        </div>

                        <div className="stats-main-content">
                            {/* 2. Workload Distribution Chart */}
                            <div className="glass-card stats-chart-section">
                                <div className="section-header">
                                    <h3><BarChart3 size={18} /> 工作量分布</h3>
                                </div>
                                <div className="chart-container">
                                    <ResponsiveContainer width="100%" height={300}>
                                        <BarChart data={chartData} margin={{ top: 20, right: 30, left: 20, bottom: 60 }}>
                                            <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--border-subtle)" />
                                            <XAxis dataKey="name" tick={{ fill: 'var(--text-secondary)', fontSize: 12 }} axisLine={false} tickLine={false} interval={0} angle={-35} textAnchor="end" />
                                            <YAxis tick={{ fill: 'var(--text-secondary)', fontSize: 12 }} axisLine={false} tickLine={false} />
                                            <Tooltip
                                                contentStyle={{ backgroundColor: 'var(--bg-panel)', borderColor: 'var(--border-subtle)', borderRadius: '8px' }}
                                                itemStyle={{ color: 'var(--text-primary)' }}
                                                cursor={{ fill: 'var(--bg-hover)' }}
                                            />
                                            <Bar dataKey="assigned" name="指派" fill="#3b82f6" radius={[4, 4, 0, 0]} barSize={20} />
                                            <Bar dataKey="handled" name="已处理" fill="#10b981" radius={[4, 4, 0, 0]} barSize={20} />
                                        </BarChart>
                                    </ResponsiveContainer>
                                </div>

                                <div className="section-header" style={{ marginTop: '24px' }}>
                                    <h3><Activity size={18} /> 每日服务趋势</h3>
                                </div>
                                <div className="chart-container">
                                    <ResponsiveContainer width="100%" height={250}>
                                        <AreaChart data={dailyTrend} margin={{ top: 10, right: 30, left: 0, bottom: 0 }}>
                                            <defs>
                                                <linearGradient id="colorAssigned" x1="0" y1="0" x2="0" y2="1">
                                                    <stop offset="5%" stopColor="#3b82f6" stopOpacity={0.3} />
                                                    <stop offset="95%" stopColor="#3b82f6" stopOpacity={0} />
                                                </linearGradient>
                                                <linearGradient id="colorHandled" x1="0" y1="0" x2="0" y2="1">
                                                    <stop offset="5%" stopColor="#10b981" stopOpacity={0.3} />
                                                    <stop offset="95%" stopColor="#10b981" stopOpacity={0} />
                                                </linearGradient>
                                            </defs>
                                            <XAxis
                                                dataKey="date"
                                                tick={{ fill: 'var(--text-secondary)', fontSize: 12 }}
                                                axisLine={false}
                                                tickLine={false}
                                                tickFormatter={(str) => str.slice(5)}
                                            />
                                            <YAxis tick={{ fill: 'var(--text-secondary)', fontSize: 12 }} axisLine={false} tickLine={false} />
                                            <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--border-subtle)" />
                                            <Tooltip
                                                contentStyle={{ backgroundColor: 'var(--bg-panel)', borderColor: 'var(--border-subtle)', borderRadius: '8px', color: 'var(--text-primary)' }}
                                                itemStyle={{ color: 'var(--text-primary)' }}
                                            />
                                            <Area type="monotone" dataKey="assigned" name="每日指派" stroke="#3b82f6" fillOpacity={1} fill="url(#colorAssigned)" strokeWidth={2} />
                                            <Area type="monotone" dataKey="handled" name="每日处理" stroke="#10b981" fillOpacity={1} fill="url(#colorHandled)" strokeWidth={2} />
                                        </AreaChart>
                                    </ResponsiveContainer>
                                </div>
                            </div>

                            {/* 3. Agent Roster List */}
                            <div className="glass-card stats-list-section">
                                <div className="section-header">
                                    <h3><Users size={18} /> 客服列表</h3>
                                </div>
                                <div className="agent-list-container">
                                    <table className="agent-list-table">
                                        <thead>
                                            <tr>
                                                <th>客服人员</th>
                                                <th>角色</th>
                                                <th>周期内指派 / 已处理</th>
                                                <th>进度</th>
                                                <th>操作</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {agents
                                                .filter(a => (a.department === 'agent' || a.department === 'support' || a.id === SPECIAL_REPLY_OWNED_USER_ID) && !HIDDEN_STAFF_NAMES.includes(a.displayName))
                                                .sort((a, b) => {
                                                    // 1. 部门排序：客服组(agent)在前，支持组(support)在后
                                                    const aIsAgentLike = a.department === 'agent';
                                                    const bIsAgentLike = b.department === 'agent';
                                                    if (aIsAgentLike !== bIsAgentLike) {
                                                        return aIsAgentLike ? -1 : 1;
                                                    }
                                                    // 2. 同部门内按处理量降序（或者是保持原后端排序）
                                                    // 这里保持原后端排序（role DESC, displayName ASC）
                                                    return 0;
                                                })
                                                .map(agent => {
                                                    const assigned = Number(agent.assignedTicketCount) || 0;
                                                    const handled = Number(agent.handledTicketCount) || 0;
                                                    const isSupport = agent.department === 'support' || agent.id === SPECIAL_REPLY_OWNED_USER_ID;
                                                    const progress = !isSupport && assigned > 0
                                                        ? Math.min(100, Math.round((handled / assigned) * 100))
                                                        : 0;

                                                    return (
                                                        <tr key={agent.id} className="agent-list-row" onClick={() => openAgentDetail({ id: agent.id, displayName: agent.displayName })}>
                                                            <td>
                                                                <div className="agent-info-cell">
                                                                    <div className="agent-avatar-placeholder">
                                                                        {(agent.displayName || agent.username || '?')[0].toUpperCase()}
                                                                    </div>
                                                                    <span className="agent-name-text">{agent.displayName || agent.username}</span>
                                                                </div>
                                                            </td>
                                                            <td>
                                                                <span className={`role-badge ${agent.department || 'agent'}`}>
                                                                    {agent.id === SPECIAL_REPLY_OWNED_USER_ID ? '支持组' : agent.department === 'support' ? '支持组' : '客服'}
                                                                </span>
                                                            </td>
                                                            <td>
                                                                <div className="stats-numbers">
                                                                    {isSupport ? (
                                                                        <>
                                                                            <span className="limit">— / </span>
                                                                            <span className="highlight">{formatNumber(handled)}</span>
                                                                        </>
                                                                    ) : (
                                                                        // 客服组显示指派/已处理
                                                                        <>
                                                                            <span className="highlight">{formatNumber(assigned)}</span>
                                                                            <span className="limit">/ {formatNumber(handled)}</span>
                                                                        </>
                                                                    )}
                                                                </div>
                                                            </td>
                                                            <td style={{ width: '30%' }}>
                                                                {isSupport ? (
                                                                    <span className="progress-text">仅统计已处理</span>
                                                                ) : (
                                                                    <div className="progress-bar-wrapper">
                                                                        <div className="progress-bar-track">
                                                                            <div
                                                                                className="progress-bar-fill"
                                                                                style={{
                                                                                    width: `${progress}%`,
                                                                                    backgroundColor: progress >= 100 ? '#10b981' : '#3b82f6'
                                                                                }}
                                                                            />
                                                                        </div>
                                                                        <span className="progress-text">{progress}%</span>
                                                                    </div>
                                                                )}
                                                            </td>
                                                            <td>
                                                                <button className="view-detail-btn">
                                                                    查看详情
                                                                </button>
                                                            </td>
                                                        </tr>
                                                    );
                                                })}
                                        </tbody>
                                    </table>
                                </div>
                            </div>
                        </div>
                    </div>
                );
            })()}

            {
                selectedAgent && (
                    <div className="agent-detail-overlay" onClick={closeAgentDetail} role="presentation">
                        <div className="agent-detail-drawer" onClick={(e) => e.stopPropagation()} role="presentation">
                            <div className="agent-detail-header">
                                <div className="agent-detail-title">
                                    <Users size={18} />
                                    <span>{selectedAgent.displayName}</span>
                                </div>
                                <button className="icon-btn" type="button" onClick={closeAgentDetail} title="关闭">
                                    <X size={18} />
                                </button>
                            </div>

                            {detailError && (
                                <div className="error-state">
                                    <AlertCircle size={32} />
                                    <span>{detailError}</span>
                                    <button type="button" onClick={() => fetchAgentDetail(selectedAgent.id, detailPage)}>重试</button>
                                </div>
                            )}

                            {detailLoading && (
                                <div className="loading-state">
                                    <RotateCw size={32} className="spinning" />
                                    <span>加载中...</span>
                                </div>
                            )}

                            {detail && !detailLoading && (
                                <div className="agent-detail-body">
                                    <div className="agent-detail-summary">
                                        <div className="summary-item">
                                            <span className="label">周期内指派</span>
                                            <span className="value">{formatNumber(Number(detail.summary?.assignedTicketCount) || 0)}</span>
                                        </div>
                                        <div className="summary-item">
                                            <span className="label">已处理（按真实处理人）</span>
                                            <span className="value">{formatNumber(Number(detail.summary?.handledTicketCount) || 0)}</span>
                                        </div>
                                    </div>

                                    <div className="agent-detail-charts">
                                        <div className="glass-card chart-panel">
                                            <div className="panel-header">
                                                <h3><Tag size={18} /> 问题类型分布</h3>
                                            </div>
                                            <div className="chart-wrapper" style={{ height: '280px' }}>
                                                {detail.categoryDistribution?.length ? (() => {
                                                    const dist = normalizeCategoryDistribution(detail.categoryDistribution);
                                                    const height = Math.max(220, dist.length * 26 + 50);
                                                    return (
                                                        <ResponsiveContainer width="100%" height={height}>
                                                            <BarChart
                                                                layout="vertical"
                                                                data={dist}
                                                                margin={{ top: 5, right: 20, left: 40, bottom: 5 }}
                                                            >
                                                                <XAxis type="number" stroke="var(--text-muted)" fontSize={12} tickLine={false} axisLine={false} />
                                                                <YAxis
                                                                    dataKey="displayName"
                                                                    type="category"
                                                                    width={120}
                                                                    tick={{ fill: 'var(--text-secondary)', fontSize: 12 }}
                                                                    axisLine={false}
                                                                    tickLine={false}
                                                                    interval={0}
                                                                />
                                                                <Tooltip content={<CategoryBarTooltip />} cursor={{ fill: 'var(--chart-cursor)' }} />
                                                                <Bar dataKey="count" barSize={18} radius={[0, 4, 4, 0]}>
                                                                    {dist.map((entry, index: number) => (
                                                                        <Cell key={`agent-cat-${index}`} fill={entry.color || '#8884d8'} />
                                                                    ))}
                                                                </Bar>
                                                            </BarChart>
                                                        </ResponsiveContainer>
                                                    );
                                                })() : (
                                                    <div className="empty-state">
                                                        <Tag size={32} />
                                                        <span>暂无数据</span>
                                                    </div>
                                                )}
                                            </div>
                                        </div>

                                        <div className="glass-card chart-panel">
                                            <div className="panel-header">
                                                <h3><CheckCircle size={18} /> 处理状态分布</h3>
                                            </div>
                                            <div className="chart-wrapper" style={{ height: '280px' }}>
                                                {(() => {
                                                    const statusData = buildStatusDistributionData(detail.statusDistribution);
                                                    const hasAnyStatus = statusData.some(entry => Number(entry.count) > 0);
                                                    if (!hasAnyStatus) {
                                                        return (
                                                            <div className="empty-state">
                                                                <CheckCircle size={32} />
                                                                <span>暂无已设置处理状态的数据</span>
                                                            </div>
                                                        );
                                                    }
                                                    return (
                                                        <ResponsiveContainer width="100%" height="100%">
                                                            <BarChart data={statusData} margin={{ top: 5, right: 10, left: 10, bottom: 40 }}>
                                                                <XAxis
                                                                    dataKey="label"
                                                                    type="category"
                                                                    stroke="var(--text-muted)"
                                                                    tick={{ fill: 'var(--text-secondary)', fontSize: 12 }}
                                                                    tickLine={false}
                                                                    axisLine={false}
                                                                    interval={0}
                                                                    angle={-20}
                                                                    textAnchor="end"
                                                                    height={60}
                                                                />
                                                                <YAxis type="number" stroke="var(--text-muted)" fontSize={12} tickLine={false} axisLine={false} allowDecimals={false} />
                                                                <Tooltip content={<StatusBarTooltip />} cursor={{ fill: 'var(--chart-cursor)' }} />
                                                                <Bar dataKey="count" barSize={24} radius={[4, 4, 0, 0]}>
                                                                    {statusData.map((entry, index: number) => (
                                                                        <Cell key={`agent-status-${index}`} fill={entry.color} />
                                                                    ))}
                                                                </Bar>
                                                            </BarChart>
                                                        </ResponsiveContainer>
                                                    );
                                                })()}
                                            </div>
                                        </div>
                                    </div>

                                    <div className="glass-card chart-panel">
                                        <div className="panel-header">
                                            <h3><FileText size={18} /> 实际处理工单明细</h3>
                                            <span className="panel-subtitle">
                                                共 {formatNumber(Number(detail.pagination?.total) || 0)} 条
                                            </span>
                                        </div>

                                        <div className="agent-ticket-list">
                                            {detail.tickets?.length ? detail.tickets.map((t) => (
                                                <div key={t.ticketId} className="agent-ticket-row">
                                                    <div className="agent-ticket-main">
                                                        <div className="agent-ticket-subject">
                                                            {t.email?.subject || '(无主题)'}
                                                            {!t.email?.isForwarded && ['replied_closed', 'replied_followup'].includes(t.email?.handlingStatus || '') && (
                                                                <span className="replied-badge" title="已回复">
                                                                    <Reply size={11} /> 已回复
                                                                </span>
                                                            )}
                                                            {t.email?.isForwarded && (
                                                                <span className="forwarded-badge" title="已转发">
                                                                    ↗ 已转发
                                                                </span>
                                                            )}
                                                            {/* 等待核实 */}
                                                            {!t.email?.isForwarded && t.email?.handlingStatus === 'pending_verification' && (
                                                                <span className="pending-badge" title="等待核实">
                                                                    ⏳ 等待核实
                                                                </span>
                                                            )}
                                                            {/* 搁置 */}
                                                            {!t.email?.isForwarded && t.email?.handlingStatus === 'on_hold' && (
                                                                <span className="onhold-badge" title="搁置">
                                                                    ⏸ 搁置
                                                                </span>
                                                            )}
                                                            {!t.email?.isForwarded && !t.email?.handlingStatus && isHandledByReplyProcess(t.email) && (
                                                                <span className="replied-badge" title="已处理">
                                                                    <Reply size={11} /> 已处理
                                                                </span>
                                                            )}
                                                            {t.email?.notes && (
                                                                <span className="notes-badge" title="已备注">
                                                                    📝 已备注
                                                                </span>
                                                            )}
                                                        </div>
                                                        <div className="agent-ticket-meta">
                                                            <span className="meta-item"><AtSign size={12} /> {t.email?.from || '-'}</span>
                                                            <span className="meta-item">{t.email?.folder || '-'}</span>
                                                        </div>
                                                        <div className="agent-ticket-actions">
                                                            <span className="meta-item">
                                                                收件: {t.email?.receivedAt ? new Date(t.email.receivedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '-'}
                                                            </span>
                                                            {t.handledAt && (
                                                                <span className="meta-item assigned-time">
                                                                    处理: {new Date(t.handledAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}
                                                                </span>
                                                            )}
                                                            {t.latestAssignedAt && (
                                                                <span className="meta-item assigned-time">
                                                                    指派: {new Date(t.latestAssignedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}
                                                                </span>
                                                            )}
                                                            <button
                                                                className="agent-ticket-view-btn"
                                                                onClick={() => t.email?.id && window.open(`/?emailId=${t.email.id}`, '_blank')}
                                                            >
                                                                查看
                                                            </button>
                                                        </div>
                                                    </div>
                                                    <div className="agent-ticket-tags">
                                                        {(() => {
                                                            const cat = getCategoryInfo(t.email?.category);
                                                            const status = getHandlingStatusInfo(t.email?.handlingStatus);
                                                            return (
                                                                <>
                                                                    <span
                                                                        className="tag-chip"
                                                                        style={{
                                                                            color: cat.color,
                                                                            backgroundColor: `${cat.color}15`,
                                                                            border: `1px solid ${cat.color}30`
                                                                        }}
                                                                    >
                                                                        {cat.label}
                                                                    </span>
                                                                    <span
                                                                        className="tag-chip status"
                                                                        style={{
                                                                            color: status.color,
                                                                            backgroundColor: `${status.color}15`,
                                                                            border: `1px solid ${status.color}30`
                                                                        }}
                                                                    >
                                                                        {status.label}
                                                                    </span>
                                                                </>
                                                            );
                                                        })()}
                                                    </div>
                                                </div>
                                            )) : (
                                                <div className="empty-state">
                                                    <FileText size={32} />
                                                    <span>暂无明细</span>
                                                </div>
                                            )}
                                        </div>

                                        {detail.pagination && detail.pagination.totalPages > 1 && (
                                            <div className="agent-ticket-pagination">
                                                <button
                                                    type="button"
                                                    className="agent-page-btn"
                                                    disabled={detailPage <= 1 || detailLoading}
                                                    onClick={() => {
                                                        const next = Math.max(1, detailPage - 1);
                                                        setDetailPage(next);
                                                        fetchAgentDetail(selectedAgent.id, next);
                                                    }}
                                                >
                                                    上一页
                                                </button>
                                                <span className="page-indicator">
                                                    {detailPage} / {detail.pagination.totalPages}
                                                </span>
                                                <button
                                                    type="button"
                                                    className="agent-page-btn"
                                                    disabled={detailPage >= detail.pagination.totalPages || detailLoading}
                                                    onClick={() => {
                                                        const next = Math.min(detail.pagination.totalPages, detailPage + 1);
                                                        setDetailPage(next);
                                                        fetchAgentDetail(selectedAgent.id, next);
                                                    }}
                                                >
                                                    下一页
                                                </button>
                                            </div>
                                        )}
                                    </div>
                                </div>
                            )}
                        </div>
                    </div>
                )
            }
        </div >
    );
}

// === Tickets Module ===
function TicketsModule({ accountId, userRole, userDepartment }: { accountId: number | null; userRole: 'superadmin' | 'admin' | 'agent'; userDepartment?: string }) {
    // superadmin、运营组、支持组都有管理权限（兼容旧 admin 角色）
    const isAdmin = userRole === 'superadmin' || userRole === 'admin' ||
        userDepartment === 'operations' || userDepartment === 'support';
    const [tickets, setTickets] = useState<Ticket[]>([]);
    const [categories, setCategories] = useState<Category[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);

    // Custom Dropdown State
    const [showCategoryDropdown, setShowCategoryDropdown] = useState(false);
    const categoryDropdownRef = useRef<HTMLDivElement>(null);

    // Custom Handling Status Dropdown State (Email Handling Status)
    const [showHandlingStatusDropdown, setShowHandlingStatusDropdown] = useState(false);
    const handlingStatusDropdownRef = useRef<HTMLDivElement>(null);

    // Agent Dropdown State
    const [showAgentDropdown, setShowAgentDropdown] = useState(false);
    const agentDropdownRef = useRef<HTMLDivElement>(null);

    // Notes Dropdown State
    const [showNotesDropdown, setShowNotesDropdown] = useState(false);
    const notesDropdownRef = useRef<HTMLDivElement>(null);

    // Click outside handler for dropdowns
    useEffect(() => {
        const handleClickOutside = (event: MouseEvent) => {
            if (categoryDropdownRef.current && !categoryDropdownRef.current.contains(event.target as Node)) {
                setShowCategoryDropdown(false);
            }
            if (handlingStatusDropdownRef.current && !handlingStatusDropdownRef.current.contains(event.target as Node)) {
                setShowHandlingStatusDropdown(false);
            }
            if (agentDropdownRef.current && !agentDropdownRef.current.contains(event.target as Node)) {
                setShowAgentDropdown(false);
            }
            if (notesDropdownRef.current && !notesDropdownRef.current.contains(event.target as Node)) {
                setShowNotesDropdown(false);
            }
        };

        if (showCategoryDropdown || showHandlingStatusDropdown || showAgentDropdown || showNotesDropdown) {
            document.addEventListener('mousedown', handleClickOutside);
        }

        return () => {
            document.removeEventListener('mousedown', handleClickOutside);
        };
    }, [showCategoryDropdown, showHandlingStatusDropdown, showAgentDropdown, showNotesDropdown]);

    // Filters
    const [categoryFilter, setCategoryFilter] = useState<string>('');
    const [handlingStatusFilter, setHandlingStatusFilter] = useState<string>('');
    const [dateFromFilter, setDateFromFilter] = useState<string>('');
    const [dateToFilter, setDateToFilter] = useState<string>('');
    const [assignedToFilter, setAssignedToFilter] = useState<string>('');
    const [senderFilter, setSenderFilter] = useState<string>('');
    const [contentFilter, setContentFilter] = useState<string>('');
    const [hasNotesFilter, setHasNotesFilter] = useState<string>(''); // '' = all, 'yes' = has notes, 'no' = no notes

    // Agents list for dropdown
    const [agents, setAgents] = useState<{ id: number; displayName: string }[]>([]);

    // Pagination
    const [page, setPage] = useState(1);
    const [pageSize, setPageSize] = useState(15);
    const [total, setTotal] = useState(0);
    const [totalPages, setTotalPages] = useState(0);

    // Email preview on hover
    const [hoveredTicket, setHoveredTicket] = useState<Ticket | null>(null);
    const [tooltipPosition, setTooltipPosition] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
    const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const leaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const tooltipRef = useRef<HTMLDivElement>(null);

    // Translation state for preview
    const [translatedPreview, setTranslatedPreview] = useState<string | null>(null);
    const [isTranslating, setIsTranslating] = useState(false);

    const fetchTickets = async () => {
        setLoading(true);
        setError(null);
        try {
            const token = localStorage.getItem('token');
            const params = new URLSearchParams();
            if (categoryFilter) params.set('category', categoryFilter);
            if (handlingStatusFilter) params.set('handlingStatus', handlingStatusFilter);
            if (dateFromFilter) params.set('startDate', dateFromFilter);
            if (dateToFilter) params.set('endDate', dateToFilter);
            if (assignedToFilter) params.set('assignedTo', assignedToFilter);
            if (senderFilter) params.set('from', senderFilter);
            if (contentFilter) params.set('content', contentFilter);
            if (hasNotesFilter) params.set('hasNotes', hasNotesFilter);
            if (accountId !== null) params.set('accountId', String(accountId));
            params.set('page', String(page));
            params.set('limit', String(pageSize));

            const response = await fetch(`/api/tickets?${params}`, {
                headers: { 'Authorization': `Bearer ${token}` }
            });
            if (!response.ok) throw new Error('获取工单列表失败');
            const data = await response.json();

            setTickets(data.tickets);
            setTotal(data.total);
            setTotalPages(data.totalPages);
        } catch (err) {
            setError(err instanceof Error ? err.message : '未知错误');
        } finally {
            setLoading(false);
        }
    };

    const fetchCategories = async () => {
        try {
            const token = localStorage.getItem('token');
            const response = await fetch('/api/categories', {
                headers: { 'Authorization': `Bearer ${token}` }
            });
            if (response.ok) {
                const data = await response.json();
                setCategories(data);
            }
        } catch (err) {
            console.error('Failed to fetch categories:', err);
        }
    };

    const fetchAgents = async () => {
        try {
            // Use /api/handlers for ticket filter (includes all users except excluded ones)
            const token = localStorage.getItem('token');
            const response = await fetch('/api/handlers', {
                headers: { 'Authorization': `Bearer ${token}` }
            });
            if (response.ok) {
                const data = await response.json();
                setAgents(data);
            }
        } catch (err) {
            console.error('Failed to fetch handlers:', err);
        }
    };

    useEffect(() => {
        fetchCategories();
        fetchAgents();
    }, []);

    // Reset to page 1 when filters, pageSize, or accountId change
    useEffect(() => {
        setPage(1);
    }, [categoryFilter, handlingStatusFilter, dateFromFilter, dateToFilter, assignedToFilter, senderFilter, contentFilter, hasNotesFilter, pageSize, accountId]);

    // Fetch data when page, pageSize, filters, or accountId change
    useEffect(() => {
        if (accountId !== null) {
            fetchTickets();
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [page, pageSize, categoryFilter, handlingStatusFilter, dateFromFilter, dateToFilter, assignedToFilter, senderFilter, contentFilter, hasNotesFilter, accountId]);

    const updateTicket = async (ticketId: number, payload: Record<string, string | number | boolean | null>) => {
        const token = localStorage.getItem('token');
        const response = await fetch(`/api/tickets/${ticketId}`, {
            method: 'PATCH',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify(payload),
        });
        if (!response.ok) throw new Error('更新工单失败');
    };

    const handleRowCategoryChange = async (ticket: Ticket, nextCategory: string) => {
        setError(null);
        try {
            await updateTicket(ticket.id, { category: nextCategory });
            setTickets(prev => prev.map(t => (
                t.id === ticket.id
                    ? { ...t, category: nextCategory, email: t.email ? { ...t.email, category: nextCategory } : t.email }
                    : t
            )));
        } catch (err) {
            console.error(err);
            setError(err instanceof Error ? err.message : '更新分类失败');
        }
    };

    const handleRowHandlingStatusChange = async (ticket: Ticket, nextStatus: string) => {
        setError(null);
        try {
            await updateTicket(ticket.id, { handlingStatus: nextStatus });
            setTickets(prev => prev.map(t => (
                t.id === ticket.id
                    ? { ...t, email: t.email ? { ...t.email, handlingStatus: nextStatus as HandlingStatus } : t.email }
                    : t
            )));
        } catch (err) {
            console.error(err);
            setError(err instanceof Error ? err.message : '更新处理状态失败');
        }
    };

    const getHandlingStatusName = (value: string | null | undefined) => {
        const map: Record<string, string> = {
            replied_closed: '回复-完结',
            replied_followup: '回复-跟进',
            pending_verification: '等待核实',
            on_hold: '挂起',
        };
        return value ? (map[value] || value) : '未设置';
    };

    const getCategoryName = (categoryName: string) => {
        const category = categories.find(c => c.name === categoryName);
        return category?.displayName || categoryName || '未分类';
    };

    const formatDate = (dateString: string) => {
        const date = new Date(dateString);
        return date.toLocaleDateString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    };

    // Translate preview when hoveredTicket changes
    useEffect(() => {
        if (!hoveredTicket?.email?.preview) {
            setTranslatedPreview(null);
            return;
        }

        const translatePreview = async () => {
            console.log('[Translation] Starting translation for email:', hoveredTicket.email?.id);
            setIsTranslating(true);
            setTranslatedPreview(null);

            try {
                const token = localStorage.getItem('token');
                const previewText = hoveredTicket.email?.preview?.substring(0, 1200) || '';
                console.log('[Translation] Text to translate:', previewText.substring(0, 100) + '...');

                const response = await fetch('/api/translate', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${token}`,
                    },
                    body: JSON.stringify({
                        text: previewText,
                        emailId: hoveredTicket.email?.id,
                    }),
                });

                console.log('[Translation] Response status:', response.status);

                if (response.ok) {
                    const data = await response.json();
                    console.log('[Translation] Response data:', data);

                    // Handle structured translation response: { translation: [...segments...], isStructured: true }
                    if (data.translation) {
                        let translatedText = '';
                        if (Array.isArray(data.translation)) {
                            // Structured format: extract all translated texts
                            translatedText = data.translation
                                .map((seg: { translated?: string }) => seg.translated || '')
                                .join('\n\n');
                        } else if (typeof data.translation === 'string') {
                            translatedText = data.translation;
                        } else {
                            console.warn('[Translation] Unknown translation format:', typeof data.translation);
                        }

                        if (translatedText) {
                            setTranslatedPreview(translatedText);
                            console.log('[Translation] Extracted translation:', translatedText.substring(0, 100) + '...');
                        } else {
                            console.log('[Translation] No translated text extracted');
                        }
                    } else {
                        console.log('[Translation] No translation in response');
                    }
                } else {
                    const errorText = await response.text();
                    console.error('[Translation] API error:', errorText);
                }
            } catch (error) {
                console.error('[Translation] Failed:', error);
            } finally {
                setIsTranslating(false);
            }
        };

        translatePreview();
    }, [hoveredTicket]);

    // Email preview hover handlers
    const handleSubjectMouseEnter = (e: React.MouseEvent<HTMLDivElement>, ticket: Ticket) => {
        // Cancel any pending hide
        if (leaveTimerRef.current) {
            clearTimeout(leaveTimerRef.current);
            leaveTimerRef.current = null;
        }
        if (hoverTimerRef.current) {
            clearTimeout(hoverTimerRef.current);
        }
        // Capture rect immediately since React synthetic events are recycled
        const rect = e.currentTarget.getBoundingClientRect();
        hoverTimerRef.current = setTimeout(() => {
            // Position tooltip: to the right of table, or overlay if not enough space
            const tooltipWidth = 580;
            const tooltipHeight = 500;
            const viewportWidth = window.innerWidth;
            const viewportHeight = window.innerHeight;
            const margin = 20;

            // Try to position to the right of the clicked row
            let left = rect.right + margin;
            if (left + tooltipWidth > viewportWidth - margin) {
                // Not enough space on right, position in center-right area
                left = Math.max(margin, viewportWidth - tooltipWidth - margin);
            }

            // Vertically center relative to the row, but keep in viewport
            let top = rect.top - (tooltipHeight / 2) + (rect.height / 2);
            top = Math.max(margin, Math.min(top, viewportHeight - tooltipHeight - margin));

            setTooltipPosition({ top, left });
            setHoveredTicket(ticket);
            console.log('[Preview] Showing preview for ticket:', ticket.id, 'email:', ticket.email?.id);
        }, 300);
    };

    const handleSubjectMouseLeave = () => {
        if (hoverTimerRef.current) {
            clearTimeout(hoverTimerRef.current);
            hoverTimerRef.current = null;
        }
        // Delay hiding to allow mouse to travel to tooltip
        leaveTimerRef.current = setTimeout(() => {
            setHoveredTicket(null);
        }, 150);
    };

    const handleTooltipMouseEnter = () => {
        // Cancel pending hide when mouse enters tooltip
        if (leaveTimerRef.current) {
            clearTimeout(leaveTimerRef.current);
            leaveTimerRef.current = null;
        }
    };

    const handleTooltipMouseLeave = () => {
        // Hide tooltip when mouse leaves
        setHoveredTicket(null);
    };

    const handleViewEmailDetail = (emailId: number) => {
        // Navigate to mail module with emailId param - Shell will auto-select the email
        setHoveredTicket(null); // Close tooltip
        window.open(`/?emailId=${emailId}`, '_blank');
    };

    return (
        <div className="content-wrapper">
            <header className="content-header">
                <div>
                    <h1>邮件工单</h1>
                    <p className="subtitle">工单管理与跟踪</p>
                </div>
                <div className="header-actions">
                    <button className="btn-refresh" onClick={fetchTickets} disabled={loading}>
                        <RefreshCw size={16} className={loading ? 'spin' : ''} />
                        刷新
                    </button>
                </div>
            </header>

            {/* Filters */}
            <div className="filters-bar">
                {/* Handling Status Filter (处理状态) */}
                <div className="filter-group" ref={handlingStatusDropdownRef}>
                    <div className="custom-dropdown-container">
                        <button
                            className={`custom-select-trigger ${handlingStatusFilter ? 'active' : ''}`}
                            onClick={() => setShowHandlingStatusDropdown(!showHandlingStatusDropdown)}
                        >
                            <Clock size={14} style={{ color: handlingStatusFilter ? 'var(--text-primary)' : 'var(--text-muted)' }} />
                            <span className="custom-select-label">
                                {handlingStatusFilter ? getHandlingStatusName(handlingStatusFilter) : '状态'}
                            </span>
                            <ChevronDown size={14} className={`chevron ${showHandlingStatusDropdown ? 'rotated' : ''}`} />
                        </button>

                        {showHandlingStatusDropdown && (
                            <div className="custom-dropdown-menu">
                                <div className="custom-dropdown-header">选择状态</div>
                                <div className="custom-dropdown-list">
                                    <button
                                        className={`custom-dropdown-item ${!handlingStatusFilter ? 'selected' : ''}`}
                                        onClick={() => {
                                            setHandlingStatusFilter('');
                                            setShowHandlingStatusDropdown(false);
                                        }}
                                    >
                                        <span>全部</span>
                                        {!handlingStatusFilter && <Check size={14} className="custom-check-icon" />}
                                    </button>
                                    {[
                                        { value: 'replied_closed', label: '回复-完结', icon: CheckCircle, className: 'status-resolved' },
                                        { value: 'replied_followup', label: '回复-跟进', icon: Clock, className: 'status-progress' },
                                        { value: 'pending_verification', label: '等待核实', icon: AlertCircle, className: 'status-info' },
                                        { value: 'on_hold', label: '挂起', icon: Pause, className: 'status-closed' }
                                    ].map(item => (
                                        <button
                                            key={item.value}
                                            className={`custom-dropdown-item ${handlingStatusFilter === item.value ? 'selected' : ''}`}
                                            onClick={() => {
                                                setHandlingStatusFilter(item.value);
                                                setShowHandlingStatusDropdown(false);
                                            }}
                                        >
                                            <item.icon size={14} className={item.className} />
                                            <span>{item.label}</span>
                                            {handlingStatusFilter === item.value && <Check size={14} className="custom-check-icon" />}
                                        </button>
                                    ))}
                                </div>
                            </div>
                        )}
                    </div>
                </div>

                <div className="filter-group" ref={categoryDropdownRef}>
                    <div className="custom-dropdown-container">
                        <button
                            className={`custom-select-trigger ${categoryFilter ? 'active' : ''}`}
                            onClick={() => setShowCategoryDropdown(!showCategoryDropdown)}
                        >
                            <Tag size={14} style={{ color: categoryFilter ? 'var(--text-primary)' : 'var(--text-muted)' }} />

                            {/* Color Dot if specific category selected */}
                            {categoryFilter && (() => {
                                const cat = categories.find(c => c.name === categoryFilter);
                                return cat ? (
                                    <span
                                        className="custom-color-dot"
                                        style={{ backgroundColor: cat.color || '#808080' }}
                                    />
                                ) : null;
                            })()}

                            <span className="custom-select-label">
                                {categoryFilter ? getCategoryName(categoryFilter) : '全部类型'}
                            </span>

                            <ChevronDown
                                size={14}
                                className={`chevron ${showCategoryDropdown ? 'rotated' : ''}`}
                            />
                        </button>

                        {showCategoryDropdown && (
                            <div className="custom-dropdown-menu">
                                <div className="custom-dropdown-header">选择问题分类</div>
                                <div className="custom-dropdown-list">
                                    <button
                                        className={`custom-dropdown-item ${!categoryFilter ? 'selected' : ''}`}
                                        onClick={() => {
                                            setCategoryFilter('');
                                            setShowCategoryDropdown(false);
                                        }}
                                    >
                                        <Tag size={14} style={{ opacity: 0.5 }} />
                                        <span>全部类型</span>
                                        {!categoryFilter && <Check size={14} className="custom-check-icon" />}
                                    </button>

                                    {categories.map(cat => (
                                        <button
                                            key={cat.id}
                                            className={`custom-dropdown-item ${categoryFilter === cat.name ? 'selected' : ''}`}
                                            onClick={() => {
                                                setCategoryFilter(cat.name);
                                                setShowCategoryDropdown(false);
                                            }}
                                        >
                                            <span
                                                className="custom-color-dot"
                                                style={{ backgroundColor: cat.color || '#808080' }}
                                            />
                                            <span>{cat.displayName}</span>
                                            {categoryFilter === cat.name && <Check size={14} className="custom-check-icon" />}
                                        </button>
                                    ))}
                                </div>
                            </div>
                        )}
                    </div>
                </div>

                {/* Agent Filter (客服) */}
                <div className="filter-group" ref={agentDropdownRef}>
                    <div className="custom-dropdown-container">
                        <button
                            className={`custom-select-trigger ${assignedToFilter ? 'active' : ''}`}
                            onClick={() => setShowAgentDropdown(!showAgentDropdown)}
                        >
                            <User size={14} style={{ color: assignedToFilter ? 'var(--text-primary)' : 'var(--text-muted)' }} />
                            <span className="custom-select-label">
                                {assignedToFilter
                                    ? agents.find(a => a.id.toString() === assignedToFilter)?.displayName || '处理人'
                                    : '全部处理人'}
                            </span>
                            <ChevronDown
                                size={14}
                                className={`chevron ${showAgentDropdown ? 'rotated' : ''}`}
                            />
                        </button>

                        {showAgentDropdown && (
                            <div className="custom-dropdown-menu">
                                <div className="custom-dropdown-header">选择处理人</div>
                                <div className="custom-dropdown-list">
                                    <button
                                        className={`custom-dropdown-item ${!assignedToFilter ? 'selected' : ''}`}
                                        onClick={() => {
                                            setAssignedToFilter('');
                                            setShowAgentDropdown(false);
                                        }}
                                    >
                                        <User size={14} style={{ opacity: 0.5 }} />
                                        <span>全部处理人</span>
                                        {!assignedToFilter && <Check size={14} className="custom-check-icon" />}
                                    </button>

                                    {agents.map(agent => (
                                        <button
                                            key={agent.id}
                                            className={`custom-dropdown-item ${assignedToFilter === agent.id.toString() ? 'selected' : ''}`}
                                            onClick={() => {
                                                setAssignedToFilter(agent.id.toString());
                                                setShowAgentDropdown(false);
                                            }}
                                        >
                                            <User size={14} />
                                            <span>{agent.displayName}</span>
                                            {assignedToFilter === agent.id.toString() && <Check size={14} className="custom-check-icon" />}
                                        </button>
                                    ))}
                                </div>
                            </div>
                        )}
                    </div>
                </div>

                {/* Sender Filter (发件人) */}
                <div className="filter-group filter-input-group">
                    <AtSign size={14} className="filter-icon" />
                    <input
                        type="text"
                        className="filter-input"
                        placeholder="搜索发件人..."
                        value={senderFilter}
                        onChange={(e) => setSenderFilter(e.target.value)}
                    />
                    {senderFilter && (
                        <button className="filter-clear-btn" onClick={() => setSenderFilter('')}>
                            <X size={12} />
                        </button>
                    )}
                </div>

                {/* Content Filter (内容) */}
                <div className="filter-group filter-input-group">
                    <Search size={14} className="filter-icon" />
                    <input
                        type="text"
                        className="filter-input"
                        placeholder="搜索内容..."
                        value={contentFilter}
                        onChange={(e) => setContentFilter(e.target.value)}
                    />
                    {contentFilter && (
                        <button className="filter-clear-btn" onClick={() => setContentFilter('')}>
                            <X size={12} />
                        </button>
                    )}
                </div>

                {/* Date Range Filter (日期) */}
                <div className="filter-group filter-date-group ticket-date-filter">
                    <DateRangePicker
                        startDate={dateFromFilter}
                        endDate={dateToFilter}
                        onChange={(start, end) => {
                            setDateFromFilter(start);
                            setDateToFilter(end);
                        }}
                        align="right"
                        variant="compact"
                    />
                </div>

                {/* Notes Filter (备注) */}
                <div className="filter-group" ref={notesDropdownRef}>
                    <div className="custom-dropdown-container">
                        <button
                            className={`custom-select-trigger ${hasNotesFilter ? 'active' : ''}`}
                            onClick={() => setShowNotesDropdown(!showNotesDropdown)}
                        >
                            <StickyNote size={14} style={{ color: hasNotesFilter ? 'var(--text-primary)' : 'var(--text-muted)' }} />
                            <span className="custom-select-label">
                                {hasNotesFilter === 'yes' ? '有备注' : hasNotesFilter === 'no' ? '无备注' : '备注'}
                            </span>
                            <ChevronDown size={14} className={`chevron ${showNotesDropdown ? 'rotated' : ''}`} />
                        </button>

                        {showNotesDropdown && (
                            <div className="custom-dropdown-menu">
                                <div className="custom-dropdown-header">筛选备注</div>
                                <div className="custom-dropdown-list">
                                    <button
                                        className={`custom-dropdown-item ${!hasNotesFilter ? 'selected' : ''}`}
                                        onClick={() => {
                                            setHasNotesFilter('');
                                            setShowNotesDropdown(false);
                                        }}
                                    >
                                        <span>全部</span>
                                        {!hasNotesFilter && <Check size={14} className="custom-check-icon" />}
                                    </button>
                                    <button
                                        className={`custom-dropdown-item ${hasNotesFilter === 'yes' ? 'selected' : ''}`}
                                        onClick={() => {
                                            setHasNotesFilter('yes');
                                            setShowNotesDropdown(false);
                                        }}
                                    >
                                        <CheckCircle size={14} className="status-resolved" />
                                        <span>有备注</span>
                                        {hasNotesFilter === 'yes' && <Check size={14} className="custom-check-icon" />}
                                    </button>
                                    <button
                                        className={`custom-dropdown-item ${hasNotesFilter === 'no' ? 'selected' : ''}`}
                                        onClick={() => {
                                            setHasNotesFilter('no');
                                            setShowNotesDropdown(false);
                                        }}
                                    >
                                        <AlertCircle size={14} className="status-info" />
                                        <span>无备注</span>
                                        {hasNotesFilter === 'no' && <Check size={14} className="custom-check-icon" />}
                                    </button>
                                </div>
                            </div>
                        )}
                    </div>
                </div>

                <div className="filter-stats">
                    共 <strong>{total}</strong> 条工单
                </div>
            </div>

            {/* Tickets Table */}
            {error ? (
                <div className="error-state">
                    <AlertCircle size={24} />
                    <p>{error}</p>
                    <button onClick={fetchTickets}>重试</button>
                </div>
            ) : loading ? (
                <div className="loading-state">
                    <RefreshCw size={24} className="spin" />
                    <p>加载中...</p>
                </div>
            ) : tickets.length === 0 ? (
                <div className="empty-state">
                    <FileText size={48} />
                    <p>暂无工单数据</p>
                </div>
            ) : (
                <div className="tickets-table-container">
                    <table className="tickets-table">
                        <thead>
                            <tr>
                                <th>ID</th>
                                <th>邮件主题</th>
                                <th>发件人</th>
                                <th>分类</th>
                                <th>状态</th>
                                <th>处理人</th>
                                <th>时间</th>
                            </tr>
                        </thead>
                        <tbody>
                            {tickets.map(ticket => (
                                <tr key={ticket.id}>
                                    <td className="col-id">#{ticket.id}</td>
                                    <td className="col-subject">
                                        <div
                                            className="subject-with-badge"
                                            onMouseEnter={(e) => handleSubjectMouseEnter(e, ticket)}
                                            onMouseLeave={handleSubjectMouseLeave}
                                        >
                                            <span>{ticket.email?.subject || '(No Subject)'}</span>
                                            {!ticket.email?.isForwarded && ['replied_closed', 'replied_followup'].includes(ticket.email?.handlingStatus || '') && (
                                                <span className="replied-badge">✓ 已回复</span>
                                            )}
                                            {ticket.email?.isForwarded && (
                                                <span className="forwarded-badge">↗ 已转发</span>
                                            )}
                                            {/* 等待核实 */}
                                            {!ticket.email?.isForwarded && ticket.email?.handlingStatus === 'pending_verification' && (
                                                <span className="pending-badge">⏳ 等待核实</span>
                                            )}
                                            {/* 搁置 */}
                                            {!ticket.email?.isForwarded && ticket.email?.handlingStatus === 'on_hold' && (
                                                <span className="onhold-badge">⏸ 搁置</span>
                                            )}
                                            {!ticket.email?.isForwarded && !ticket.email?.handlingStatus && isHandledByReplyProcess(ticket.email) && (
                                                <span className="replied-badge">✓ 已处理</span>
                                            )}
                                            {ticket.email?.notes && (
                                                <span className="notes-badge">📝 已备注</span>
                                            )}
                                        </div>
                                    </td>
                                    <td className="col-from">
                                        <EmailCopyCell rawFrom={ticket.email?.from} />
                                    </td>
                                    <td className="col-category">
                                        <CategorySelector
                                            value={ticket.category || null}
                                            onChange={(next) => handleRowCategoryChange(ticket, next)}
                                            disabled={!isAdmin}
                                        />
                                    </td>
                                    <td className="col-status">
                                        <StatusSelector
                                            value={ticket.email?.handlingStatus || null}
                                            onChange={(next) => handleRowHandlingStatusChange(ticket, next)}
                                            disabled={!isAdmin}
                                        />
                                    </td>
                                    <td className="col-assignee">
                                        {ticket.handler ? (
                                            <span className="assignee-name">
                                                {ticket.handler.displayName}
                                            </span>
                                        ) : (
                                            <span className="unassigned">未分配</span>
                                        )}
                                    </td>
                                    <td className="col-date">
                                        {formatDate(ticket.receivedAt)}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}

            {/* Pagination Footer */}
            {!loading && !error && tickets.length > 0 && (
                <div className="pagination-footer">
                    <div className="pagination-info">
                        共 <strong>{total}</strong> 条记录，第 {page} / {totalPages} 页
                    </div>

                    <div className="pagination-controls">
                        <select
                            className="page-size-select"
                            value={pageSize}
                            onChange={(e) => setPageSize(Number(e.target.value))}
                        >
                            <option value={15}>15条/页</option>
                            <option value={30}>30条/页</option>
                            <option value={50}>50条/页</option>
                            <option value={100}>100条/页</option>
                        </select>

                        <button
                            className="btn-page"
                            disabled={page <= 1}
                            onClick={() => setPage(p => p - 1)}
                        >
                            上一页
                        </button>

                        <button
                            className="btn-page"
                            disabled={page >= totalPages}
                            onClick={() => setPage(p => p + 1)}
                        >
                            下一页
                        </button>
                    </div>
                </div>
            )}

            {/* Email Preview Tooltip */}
            {hoveredTicket && (
                <div
                    ref={tooltipRef}
                    className="email-preview-tooltip"
                    style={{
                        position: 'fixed',
                        top: tooltipPosition.top,
                        left: tooltipPosition.left,
                    }}
                    onMouseEnter={handleTooltipMouseEnter}
                    onMouseLeave={handleTooltipMouseLeave}
                >
                    <div className="preview-header">
                        <span className="preview-subject">{hoveredTicket.email?.subject || '(No Subject)'}</span>
                    </div>
                    <div className="preview-meta">
                        <div className="meta-row">
                            <span className="meta-label">发件人：</span>
                            <span className="meta-value">{hoveredTicket.email?.from || '-'}</span>
                        </div>
                        <div className="meta-row">
                            <span className="meta-label">时间：</span>
                            <span className="meta-value">{hoveredTicket.email?.receivedAt ? formatDate(hoveredTicket.email.receivedAt) : '-'}</span>
                        </div>
                        {hoveredTicket.email?.notes && (
                            <div className="meta-row notes-row">
                                <span className="meta-label">📝 备注：</span>
                                <span className="meta-value notes-value">{hoveredTicket.email.notes}</span>
                            </div>
                        )}
                    </div>
                    <div className="preview-body">
                        <div className="preview-original">
                            <span className="preview-label">原文</span>
                            <div className="preview-text">
                                {(hoveredTicket.email?.preview || '暂无预览').substring(0, 1200)}
                                {(hoveredTicket.email?.preview?.length || 0) > 1200 && '...'}
                            </div>
                        </div>
                        <div className="preview-translation">
                            <span className="preview-label">中文翻译</span>
                            <div className="preview-text">
                                {isTranslating ? (
                                    <span className="translating-hint">⏳ 翻译中...</span>
                                ) : translatedPreview ? (
                                    String(translatedPreview).substring(0, 1200)
                                ) : (
                                    <span className="translating-hint">无翻译</span>
                                )}
                            </div>
                        </div>
                    </div>
                    <div className="preview-actions">
                        <button
                            className="preview-view-btn"
                            onClick={() => hoveredTicket.email?.id && handleViewEmailDetail(hoveredTicket.email.id)}
                        >
                            查看详情
                        </button>
                    </div>
                </div>
            )}
        </div>
    );
}

// === Chat Module ===
interface ChatMessage {
    id: string;
    role: 'user' | 'assistant';
    content: string;
    timestamp: Date;
    toolCalls?: Array<{
        name: string;
        arguments: Record<string, unknown>;
        result: unknown;
    }>;
}

interface AIProvider {
    id: string;
    name: string;
    models: string[];
    isActive: boolean;
}

type ToolCall = {
    name: string;
    arguments: Record<string, unknown>;
    result: unknown;
};

// === Dispute Logs Module ===
// import { Prism as SyntaxHighlighter } from 'react-syntax-highlighter';
// import { vscDarkPlus } from 'react-syntax-highlighter/dist/esm/styles/prism';

interface DisputeQueryLog {
    id: number;
    emailId: number;
    senderEmail: string;
    hasDispute: boolean;
    orderCount: number | null;
    totalAmount: string | null;
    error: string | null;
    queriedAt: string;
    apiResponse: unknown;
    email?: {
        id: number;
        subject: string;
        from: string;
        receivedAt: string;
    };
}

interface ManualDisputeCheckResult {
    hasDispute?: boolean;
    totalAmount?: string;
    orderCount?: number;
    latestDisputeAt?: string;
    error?: string;
}

function DisputeLogsModule({ accountId }: { accountId: number | null }) {
    const [logs, setLogs] = useState<DisputeQueryLog[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [page, setPage] = useState(1);
    const [totalPages, setTotalPages] = useState(1);
    const [total, setTotal] = useState(0);
    const [filter, setFilter] = useState<'all' | 'dispute'>('all');
    const [searchEmail, setSearchEmail] = useState('');
    const [selectedLog, setSelectedLog] = useState<DisputeQueryLog | null>(null);

    // Manual Check State
    const [manualEmail, setManualEmail] = useState('');
    const [manualChecking, setManualChecking] = useState(false);
    const [manualResult, setManualResult] = useState<ManualDisputeCheckResult | null>(null);
    const [showManualTool, setShowManualTool] = useState(false);

    const fetchLogs = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            const params = new URLSearchParams();
            params.set('page', String(page));
            params.set('limit', '20');
            if (filter === 'dispute') params.set('hasDispute', 'true');
            if (searchEmail) params.set('senderEmail', searchEmail);

            const data = await api.getDisputeLogs({
                page,
                limit: 20,
                hasDispute: filter === 'dispute' ? true : undefined,
                senderEmail: searchEmail || undefined,
                accountId: accountId || undefined
            });

            setLogs(data.logs);
            setTotalPages(data.pagination.totalPages);
            setTotal(data.pagination.total);
        } catch (err) {
            setError(err instanceof Error ? err.message : '加载失败');
        } finally {
            setLoading(false);
        }
    }, [accountId, filter, page, searchEmail]);

    const handleManualCheck = async () => {
        if (!manualEmail) return;
        setManualChecking(true);
        setManualResult(null);
        try {
            const res = await api.checkDispute(manualEmail);
            setManualResult(res);
            // Refresh logs if successful as manual check generates a log via service (if wired, but currently it's a dry run)
            // Note: Manual check through API might NOT generate a log if checkDispute doesn't.
            // In our implementation, checkDispute is pure query. checkAndUpdateDispute updates DB.
            // But we wanted manual check to facilitate troubleshooting.
        } catch (err) {
            setManualResult({ error: err instanceof Error ? err.message : '查询失败' });
        } finally {
            setManualChecking(false);
        }
    };

    useEffect(() => {
        fetchLogs();
    }, [fetchLogs]);

    const handleSearch = () => {
        setPage(1);
        fetchLogs();
    };

    const formatDate = (dateStr: string) => {
        const date = new Date(dateStr);
        return date.toLocaleString('zh-CN', {
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit'
        });
    };

    return (
        <div className="dispute-logs-module">
            {/* Header / Toolbar */}
            <div className="module-toolbar">
                <div className="left-tools">
                    <div className="search-box-unified">
                        <Search size={16} className="search-icon" />
                        <input
                            type="text"
                            placeholder="搜索发件人邮箱..."
                            value={searchEmail}
                            onChange={(e) => setSearchEmail(e.target.value)}
                            onKeyDown={(e) => e.key === 'Enter' && handleSearch()}
                        />
                    </div>
                    <div className="filter-pills">
                        <button
                            className={filter === 'all' ? 'active' : ''}
                            onClick={() => { setFilter('all'); setPage(1); }}
                        >
                            全部
                        </button>
                        <button
                            className={filter === 'dispute' ? 'active dispute' : ''}
                            onClick={() => { setFilter('dispute'); setPage(1); }}
                        >
                            <AlertCircle size={14} />
                            有争议
                        </button>
                    </div>
                </div>
                <div className="right-tools">
                    <button
                        className={`tool-btn ${showManualTool ? 'active' : ''}`}
                        onClick={() => setShowManualTool(!showManualTool)}
                    >
                        <Shield size={16} />
                        手动检测
                    </button>
                    <button className="tool-btn icon-only" onClick={() => fetchLogs()} title="刷新">
                        <RefreshCw size={16} />
                    </button>
                </div>
            </div>

            {/* Manual Check Panel */}
            {showManualTool && (
                <div className="manual-check-panel">
                    <div className="check-bar">
                        <input
                            type="text"
                            placeholder="输入邮箱进行手动检测..."
                            value={manualEmail}
                            onChange={(e) => setManualEmail(e.target.value)}
                            onKeyDown={(e) => e.key === 'Enter' && handleManualCheck()}
                        />
                        <button onClick={handleManualCheck} disabled={manualChecking || !manualEmail}>
                            {manualChecking ? <Loader size={14} className="spinning" /> : '检测'}
                        </button>
                    </div>
                    {manualResult && (
                        <div className={`check-result ${manualResult.hasDispute ? 'has-dispute' : 'clean'}`}>
                            {manualResult.error ? (
                                <div className="result-item error">
                                    <AlertTriangle size={16} />
                                    <span>{manualResult.error}</span>
                                </div>
                            ) : manualResult.hasDispute ? (
                                <div className="result-content">
                                    <div className="result-header">
                                        <AlertTriangle size={20} className="text-red-500" />
                                        <span className="text-lg font-bold text-red-500">发现争议记录</span>
                                    </div>
                                    <div className="result-details">
                                        <div className="detail-row">
                                            <span className="label">争议订单数:</span>
                                            <span className="value">{manualResult.orderCount}</span>
                                        </div>
                                        <div className="detail-row">
                                            <span className="label">涉及金额:</span>
                                            <span className="value">{manualResult.totalAmount}</span>
                                        </div>
                                        <div className="detail-row">
                                            <span className="label">最近争议:</span>
                                            <span className="value">{manualResult.latestDisputeAt ? formatDate(manualResult.latestDisputeAt) : '-'}</span>
                                        </div>
                                    </div>
                                </div>
                            ) : (
                                <div className="result-item clean">
                                    <CheckCircle size={18} />
                                    <span>未发现争议记录 (API响应正常)</span>
                                </div>
                            )}
                        </div>
                    )}
                </div>
            )}

            {/* Data Grid */}
            <div className="data-grid-container">
                {loading && !logs.length ? (
                    <div className="loading-state"><Loader size={24} className="spinning" /></div>
                ) : error ? (
                    <div className="error-state"><AlertTriangle size={24} /> {error}</div>
                ) : logs.length === 0 ? (
                    <div className="empty-state">
                        <div className="empty-icon"><FileText size={48} /></div>
                        <div className="empty-text">暂无查询记录</div>
                    </div>
                ) : (
                    <table className="modern-table">
                        <colgroup>
                            <col style={{ width: '15%' }} />
                            <col style={{ width: '20%' }} />
                            <col style={{ width: '25%' }} />
                            <col style={{ width: '10%' }} />
                            <col style={{ width: '10%' }} />
                            <col style={{ width: '15%' }} />
                            <col style={{ width: '5%' }} />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>查询时间</th>
                                <th>发件人</th>
                                <th>邮件主题</th>
                                <th>状态</th>
                                <th>争议金额</th>
                                <th>争议时间</th>
                                <th>操作</th>
                            </tr>
                        </thead>
                        <tbody>
                            {logs.map(log => {
                                // 尝试从 apiResponse 中获取最近的争议时间
                                let latestDisputeTime = '-';
                                if (log.hasDispute && Array.isArray(log.apiResponse) && log.apiResponse.length > 0) {
                                    /* 假设 apiResponse 是订单数组，尝试找 created_at 或类似字段 */
                                    /* 如果没有明确结构，暂时显示为查询时间或 - */
                                    /* 为了安全，我们先检查是否有 time/date 字段 */
                                    const latest = log.apiResponse[0]; // 假设最新的在第一个，或者需要排序
                                    if (latest && (latest.created_at || latest.bp_created || latest.time)) {
                                        latestDisputeTime = formatDate(latest.created_at || latest.bp_created || latest.time);
                                    }
                                }

                                return (
                                    <tr key={log.id} className="table-row">
                                        <td className="text-muted font-mono text-xs">{formatDate(log.queriedAt)}</td>
                                        <td>
                                            <div className="sender-info">
                                                <span className="sender-email" title={log.senderEmail}>{log.senderEmail}</span>
                                            </div>
                                        </td>
                                        <td>
                                            <div className="subject-truncate" title={log.email?.subject}>
                                                {log.email?.subject || '-'}
                                            </div>
                                        </td>
                                        <td>
                                            {log.error ? (
                                                <span className="status-badge error">查询失败</span>
                                            ) : log.hasDispute ? (
                                                <span className="status-badge dispute">发现争议</span>
                                            ) : (
                                                <span className="status-badge clean">无争议</span>
                                            )}
                                        </td>
                                        <td>
                                            {log.hasDispute ? (
                                                <div className="dispute-meta">
                                                    <span className="amount">{log.totalAmount}</span>
                                                    <span className="count text-xs text-muted">({log.orderCount} 笔)</span>
                                                </div>
                                            ) : (
                                                <span className="text-muted text-xs">-</span>
                                            )}
                                        </td>
                                        <td>
                                            {log.hasDispute ? (
                                                <span className="text-xs font-mono">{latestDisputeTime !== '-' ? latestDisputeTime : formatDate(log.queriedAt)}</span>
                                            ) : (
                                                <span className="text-muted text-xs">-</span>
                                            )}
                                        </td>
                                        <td style={{ textAlign: 'right' }}>
                                            <button
                                                className={`action-btn ${selectedLog?.id === log.id ? 'active' : ''}`}
                                                onClick={() => setSelectedLog(log)}
                                                title="查看详情"
                                            >
                                                <StickyNote size={16} />
                                            </button>
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                )}
            </div>

            {/* Pagination footer */}
            <div className="module-footer">
                <span className="total-count">共 {total} 条记录</span>
                <div className="pagination-controls">
                    <button disabled={page <= 1} onClick={() => setPage(p => p - 1)}><ChevronLeft size={16} /></button>
                    <span className="page-num">{page} / {totalPages || 1}</span>
                    <button disabled={page >= totalPages} onClick={() => setPage(p => p + 1)}><ChevronRight size={16} /></button>
                </div>
            </div>

            {/* Details Drawer */}
            {selectedLog && (
                <div className="details-drawer-overlay" onClick={() => setSelectedLog(null)}>
                    <div className="details-drawer" onClick={e => e.stopPropagation()}>
                        <div className="drawer-header">
                            <h3>查询详情</h3>
                            <button onClick={() => setSelectedLog(null)}><X size={20} /></button>
                        </div>
                        <div className="drawer-content">
                            <div className="info-group">
                                <label>发件人</label>
                                <div className="value highlight">{selectedLog.senderEmail}</div>
                            </div>
                            <div className="info-group">
                                <label>关联邮件</label>
                                <div className="value">{selectedLog.email?.subject || 'N/A'}</div>
                            </div>
                            <div className="info-group">
                                <label>查询结果</label>
                                <div className="value">
                                    {selectedLog.hasDispute ? (
                                        <span className="text-red-500 font-bold">发现争议 ( {selectedLog.orderCount} 笔订单 )</span>
                                    ) : (
                                        <span className="text-green-500">无争议</span>
                                    )}
                                </div>
                            </div>
                            {selectedLog.error && (
                                <div className="info-group">
                                    <label>错误信息</label>
                                    <div className="value text-red-400">{selectedLog.error}</div>
                                </div>
                            )}
                            <div className="json-viewer-container">
                                <div className="viewer-header">API 原始响应</div>
                                <div className="json-wrapper">
                                    <div className="json-wrapper">
                                        <pre className="json-pre">
                                            {JSON.stringify(selectedLog.apiResponse, null, 2)}
                                        </pre>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}

// =============================================
// API Info Module - 接口信息管理
// =============================================

import type { ExternalApiKey, ExternalApiLog, ImapIdleStatus } from '../api/client';
function ApiInfoModule({ account, accounts }: { account: MailAccount | null; accounts: MailAccount[] }) {
    const apiInfoContext = buildApiInfoContext(account);
    const [apiKeys, setApiKeys] = useState<ExternalApiKey[]>([]);
    const [logs, setLogs] = useState<ExternalApiLog[]>([]);
    const [logsPage, setLogsPage] = useState(1);
    const [logsTotal, setLogsTotal] = useState(0);
    const [logsTotalPages, setLogsTotalPages] = useState(1);
    const [logsLoading, setLogsLoading] = useState(false);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);

    // 新增对话框
    const [showNewKeyDialog, setShowNewKeyDialog] = useState(false);
    const [newKeyName, setNewKeyName] = useState('');
    const [newKeyAccountId, setNewKeyAccountId] = useState<number | null>(account?.id ?? null);
    const [creating, setCreating] = useState(false);

    // 新创建的密钥（一次性展示）
    const [newlyCreatedKey, setNewlyCreatedKey] = useState<{ name: string; rawKey: string } | null>(null);

    // 复制状态
    const [copiedId, setCopiedId] = useState<number | 'endpoint' | 'newKey' | null>(null);

    // 删除确认
    const [deleteConfirmId, setDeleteConfirmId] = useState<number | null>(null);

    // 日志搜索
    const [logSearchEmail, setLogSearchEmail] = useState('');
    const [logSearchInput, setLogSearchInput] = useState('');

    // 自动刷新
    const [autoRefresh, setAutoRefresh] = useState(false);
    const autoRefreshIntervalRef = useRef<number | null>(null);
    const idleRefreshIntervalRef = useRef<number | null>(null);

    // 清空日志确认
    const [showClearConfirm, setShowClearConfirm] = useState(false);

    // IMAP IDLE 连接状态
    const [idleStatus, setIdleStatus] = useState<ImapIdleStatus | null>(null);
    const [idleLoading, setIdleLoading] = useState(false);

    const applyLogsResponse = (logsRes: Awaited<ReturnType<typeof api.getExternalApiLogs>>) => {
        const totalPages = Math.max(1, logsRes.pagination.totalPages || 1);
        setLogs(logsRes.logs);
        setLogsPage(Math.min(Math.max(logsRes.pagination.page || 1, 1), totalPages));
        setLogsTotal(logsRes.pagination.total || 0);
        setLogsTotalPages(totalPages);
    };

    const fetchLogsOnly = useCallback(async (pageToLoad = logsPage, searchEmail = logSearchEmail, silent = false) => {
        if (!silent) setLogsLoading(true);
        try {
            const logsRes = await api.getExternalApiLogs({
                page: pageToLoad,
                limit: EXTERNAL_API_LOG_PAGE_SIZE,
                queryEmail: searchEmail || undefined
            });
            const totalPages = Math.max(1, logsRes.pagination.totalPages || 1);
            if (logsRes.pagination.total > 0 && pageToLoad > totalPages) {
                const correctedLogsRes = await api.getExternalApiLogs({
                    page: totalPages,
                    limit: EXTERNAL_API_LOG_PAGE_SIZE,
                    queryEmail: searchEmail || undefined
                });
                applyLogsResponse(correctedLogsRes);
                return;
            }
            applyLogsResponse(logsRes);
        } catch {
            // 静默失败
        } finally {
            if (!silent) setLogsLoading(false);
        }
    }, [logSearchEmail, logsPage]);

    const fetchData = useCallback(async (searchEmail?: string, pageToLoad = 1) => {
        setLoading(true);
        setLogsLoading(true);
        setError(null);
        const queryEmail = searchEmail ?? logSearchEmail;
        try {
            const [keysRes, logsRes] = await Promise.all([
                api.getExternalApiKeys(),
                api.getExternalApiLogs({
                    page: pageToLoad,
                    limit: EXTERNAL_API_LOG_PAGE_SIZE,
                    queryEmail: queryEmail || undefined
                })
            ]);
            setApiKeys(keysRes.keys);
            applyLogsResponse(logsRes);
        } catch (err) {
            setError(err instanceof Error ? err.message : '加载失败');
        } finally {
            setLogsLoading(false);
            setLoading(false);
        }
    }, [logSearchEmail]);

    // 获取 IMAP IDLE 连接状态
    const fetchIdleStatus = async () => {
        setIdleLoading(true);
        try {
            const status = await api.getImapIdleStatus();
            setIdleStatus(status);
        } catch {
            // 静默失败
        } finally {
            setIdleLoading(false);
        }
    };

    useEffect(() => {
        fetchData();
        fetchIdleStatus();
    }, [fetchData]);

    useEffect(() => {
        idleRefreshIntervalRef.current = window.setInterval(() => {
            fetchIdleStatus();
        }, 10000);

        return () => {
            if (idleRefreshIntervalRef.current) {
                clearInterval(idleRefreshIntervalRef.current);
                idleRefreshIntervalRef.current = null;
            }
        };
    }, []);

    useEffect(() => {
        setNewKeyAccountId(account?.id ?? null);
    }, [account?.id]);

    // 自动刷新
    useEffect(() => {
        if (autoRefresh) {
            autoRefreshIntervalRef.current = window.setInterval(() => {
                fetchLogsOnly(logsPage, logSearchEmail, true);
            }, 5000); // 每5秒刷新
        } else {
            if (autoRefreshIntervalRef.current) {
                clearInterval(autoRefreshIntervalRef.current);
                autoRefreshIntervalRef.current = null;
            }
        }
        return () => {
            if (autoRefreshIntervalRef.current) {
                clearInterval(autoRefreshIntervalRef.current);
            }
        };
    }, [autoRefresh, fetchLogsOnly, logSearchEmail, logsPage]);

    const handleLogSearch = () => {
        const nextSearchEmail = logSearchInput.trim();
        setLogSearchEmail(nextSearchEmail);
        setLogsPage(1);
        fetchData(nextSearchEmail, 1);
    };

    const handleLogsPageChange = (nextPage: number) => {
        const boundedPage = Math.min(Math.max(nextPage, 1), logsTotalPages);
        if (boundedPage === logsPage || logsLoading) return;
        setLogsPage(boundedPage);
        fetchLogsOnly(boundedPage);
    };

    const handleClearLogs = async () => {
        try {
            await api.clearExternalApiLogs();
            setShowClearConfirm(false);
            setLogs([]);
            setLogsPage(1);
            setLogsTotal(0);
            setLogsTotalPages(1);
        } catch (err) {
            alert(err instanceof Error ? err.message : '清空失败');
        }
    };

    const handleCreateKey = async () => {
        if (!newKeyName.trim() || !newKeyAccountId) return;
        setCreating(true);
        try {
            const res = await api.createExternalApiKey(newKeyName.trim(), newKeyAccountId);
            setNewlyCreatedKey({ name: res.apiKey.name, rawKey: res.rawKey });
            setShowNewKeyDialog(false);
            setNewKeyName('');
            fetchData(undefined, logsPage); // 刷新列表
        } catch (err) {
            alert(err instanceof Error ? err.message : '创建失败');
        } finally {
            setCreating(false);
        }
    };

    const handleDeleteKey = async (keyId: number) => {
        try {
            await api.deleteExternalApiKey(keyId);
            setDeleteConfirmId(null);
            fetchData(undefined, logsPage);
        } catch (err) {
            alert(err instanceof Error ? err.message : '删除失败');
        }
    };

    const handleCopy = async (text: string, id: number | 'endpoint' | 'newKey') => {
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(text);
            } else {
                // 回退方案
                const textarea = document.createElement('textarea');
                textarea.value = text;
                textarea.style.position = 'fixed';
                textarea.style.opacity = '0';
                document.body.appendChild(textarea);
                textarea.select();
                document.execCommand('copy');
                document.body.removeChild(textarea);
            }
            setCopiedId(id);
            setTimeout(() => setCopiedId(null), 2000);
        } catch {
            console.error('复制失败');
        }
    };



    if (!apiInfoContext) {
        return (
            <div className="api-info-container fade-in">
                <div className="empty-state" style={{ padding: '60px 20px', textAlign: 'center' }}>
                    <Key size={48} style={{ opacity: 0.3, marginBottom: '16px' }} />
                    <h3 style={{ color: 'var(--text-secondary)', marginBottom: '8px' }}>暂无接口信息</h3>
                    <p style={{ color: 'var(--text-muted)', fontSize: '14px' }}>
                        当前业务线尚未配置接口信息
                    </p>
                </div>
            </div>
        );
    }

    if (loading && apiKeys.length === 0) {
        return (
            <div className="api-info-module">
                <div className="loading-state">
                    <Loader size={24} className="spin" />
                    <span>加载中...</span>
                </div>
            </div>
        );
    }

    return (
        <div className="api-info-module">
            {/* 标题 */}
            <div className="module-header">
                <h2><Key size={20} /> 接口信息</h2>
            </div>

            {error && (
                <div className="error-banner">
                    <AlertCircle size={16} />
                    <span>{error}</span>
                </div>
            )}

            {/* 新创建的密钥提示 */}
            {newlyCreatedKey && (
                <div className="new-key-banner">
                    <div className="banner-header">
                        <CheckCircle size={18} />
                        <span>密钥创建成功：{newlyCreatedKey.name}</span>
                    </div>
                    <div className="banner-content">
                        <div className="warning-text">
                            <AlertTriangle size={14} />
                            <span>请立即复制保存，此密钥仅展示一次</span>
                        </div>
                        <div className="key-display">
                            <code>{newlyCreatedKey.rawKey}</code>
                            <button
                                className="copy-btn"
                                onClick={() => handleCopy(newlyCreatedKey.rawKey, 'newKey')}
                            >
                                {copiedId === 'newKey' ? <Check size={14} /> : <Copy size={14} />}
                                {copiedId === 'newKey' ? '已复制' : '复制'}
                            </button>
                        </div>
                    </div>
                    <button className="close-banner" onClick={() => setNewlyCreatedKey(null)}>
                        <X size={16} />
                    </button>
                </div>
            )}
            {/* Connection Details Card (Single Line) */}
            <div className="connection-card single-line">
                <span className="method-badge get">GET</span>
                <span className="url-text">
                    <span className="protocol">{window.location.protocol}//</span>
                    <span className="host">{window.location.host}</span>
                    <span className="path">/api/email-check</span>
                </span>
                <span className="divider">|</span>
                <span className="auth-info">
                    <span className="label">AUTH HEADER:</span>
                    <code>X-API-Key</code>
                </span>
                <span className="divider">|</span>
                <span className="auth-info">
                    <span className="label">BUSINESS:</span>
                    <code>{apiInfoContext.businessCode}</code>
                </span>
                <span className="divider">|</span>
                <span className="desc-text">{apiInfoContext.description}</span>
                <button
                    className={`btn-copy-inline ${copiedId === 'endpoint' ? 'copied' : ''}`}
                    onClick={() => handleCopy(`${window.location.protocol}//${window.location.host}/api/email-check`, 'endpoint')}
                    title="复制完整接口链接"
                >
                    {copiedId === 'endpoint' ? <><Check size={14} /> 已复制</> : <><Copy size={14} /> 复制链接</>}
                </button>
            </div>

            {/* API Key 管理 和 IDLE 状态监控 并排布局 */}
            <div className="api-grid-row">
                {/* 左列：API Key 管理 */}
                <div className="section grid-column">
                    <div className="section-header">
                        <h3>API 密钥管理</h3>
                        <button className="tool-btn" onClick={() => setShowNewKeyDialog(true)}>
                            <Plus size={14} />
                            <span>新增密钥</span>
                        </button>
                    </div>

                    {apiKeys.length === 0 ? (
                        <div className="empty-state">
                            <div className="empty-icon-wrapper">
                                <Key size={32} />
                            </div>
                            <p>暂无 API 密钥</p>
                            <button className="btn-primary-ghost" onClick={() => setShowNewKeyDialog(true)}>
                                创建第一个密钥
                            </button>
                        </div>
                    ) : (
                        <div className="api-keys-container">
                            <div className="api-keys-list">
                                {apiKeys.map(key => (
                                    <div key={key.id} className="api-key-item">
                                        <div className="api-key-item-row">
                                            <span className="status-dot connected" />
                                            <div className="api-key-main">
                                                <span className="email-address">{key.name}</span>
                                                <code className="api-key-subline">{key.keyPrefix}****</code>
                                            </div>
                                            <div className="api-key-meta">
                                                <span className="connection-status">
                                                    {key.account ? `${key.account.externalCode} · ${key.account.email}` : '未绑定账户'}
                                                </span>
                                                <span className="api-key-state">活跃</span>
                                            </div>
                                            <div className="api-key-side">
                                                <span className="last-activity">
                                                    创建于 {new Date(key.createdAt).toLocaleDateString('zh-CN')}
                                                </span>
                                            </div>
                                            <div className="api-key-actions">
                                            {deleteConfirmId === key.id ? (
                                                <div className="delete-confirm-wrapper">
                                                    <span className="delete-confirm-label">确认删除？</span>
                                                    <button
                                                        className="btn-inline-secondary"
                                                        onClick={() => setDeleteConfirmId(null)}
                                                    >
                                                        取消
                                                    </button>
                                                    <button
                                                        className="btn-inline-danger"
                                                        onClick={() => handleDeleteKey(key.id)}
                                                    >
                                                        删除
                                                    </button>
                                                </div>
                                            ) : (
                                                <button
                                                    className="btn-icon-danger"
                                                    onClick={() => setDeleteConfirmId(key.id)}
                                                    title="删除密钥"
                                                >
                                                    <Trash2 size={16} />
                                                </button>
                                            )}
                                            </div>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}
                </div>

                {/* 右列：IMAP IDLE 实时连接状态 */}
                <div className="section grid-column">
                    <div className="section-header">
                        <h3><Zap size={16} /> 实时连接状态 (IMAP IDLE)</h3>
                        <button
                            className="btn-icon"
                            onClick={() => fetchIdleStatus()}
                            disabled={idleLoading}
                            title="刷新状态"
                        >
                            <RefreshCw size={14} className={idleLoading ? 'spin' : ''} />
                        </button>
                    </div>
                    {idleStatus ? (
                        <div className="idle-status-grid">
                            <div className="idle-service-status">
                                <span className={`status-indicator ${idleStatus.isRunning ? 'running' : 'stopped'}`} />
                                <span>服务状态：{idleStatus.isRunning ? '运行中' : '已停止'}</span>
                            </div>
                            {idleStatus.connections.length > 0 ? (
                                <div className="idle-connections">
                                    {idleStatus.connections.map(conn => (
                                        <div key={conn.accountId} className="idle-connection-row">
                                            <span className={`status-dot ${conn.connected ? 'connected' : conn.isConnecting ? 'connecting' : 'disconnected'}`} />
                                            <span className="email-address">{conn.email}</span>
                                            <span className="connection-status">
                                                {conn.connected ? '已连接' : conn.isConnecting ? '连接中...' : `断开 (重试 ${conn.reconnectAttempts}/5)`}
                                            </span>
                                            <span className="last-activity">
                                                {conn.lastActivity ? `活跃于 ${Math.round((Date.now() - conn.lastActivity) / 1000 / 60)} 分钟前` : '-'}
                                            </span>
                                        </div>
                                    ))}
                                </div>
                            ) : (
                                <div className="empty-state small">
                                    <p>暂无活跃连接</p>
                                </div>
                            )}
                        </div>
                    ) : (
                        <div className="empty-state small">
                            <p>{idleLoading ? '加载中...' : '无法获取 IDLE 状态'}</p>
                        </div>
                    )}
                </div>
            </div>

            {/* 调用日志 */}
            <div className="section">
                <div className="section-header">
                    <h3>调用日志</h3>
                    <div className="logs-toolbar">
                        <div className="search-box">
                            <input
                                type="text"
                                placeholder="搜索邮箱..."
                                value={logSearchInput}
                                onChange={e => setLogSearchInput(e.target.value)}
                                onKeyDown={e => e.key === 'Enter' && handleLogSearch()}
                            />
                            <button onClick={handleLogSearch}>
                                <Search size={14} />
                            </button>
                        </div>
                        <label className="auto-refresh-toggle">
                            <input
                                type="checkbox"
                                checked={autoRefresh}
                                onChange={e => setAutoRefresh(e.target.checked)}
                            />
                            <span>自动刷新</span>
                            {autoRefresh && <RefreshCw size={12} className="spin" />}
                        </label>
                        <button
                            onClick={() => fetchLogsOnly(logsPage)}
                            className="btn-icon"
                            title="刷新"
                            disabled={logsLoading}
                        >
                            <RefreshCw size={14} className={logsLoading ? 'spin' : ''} />
                        </button>
                        <button
                            onClick={() => setShowClearConfirm(true)}
                            className="btn-danger-outline"
                            disabled={logsTotal === 0}
                        >
                            <Trash2 size={14} />
                            清空
                        </button>
                    </div>
                </div>
                {logs.length === 0 ? (
                    <div className="empty-state small">
                        <p>{logSearchEmail ? '无匹配记录' : '暂无调用记录'}</p>
                    </div>
                ) : (
                    <div className="logs-container">
                        <table className="logs-table">
                            <thead>
                                <tr>
                                    <th>时间</th>
                                    <th>查询邮箱</th>
                                    <th>业务线</th>
                                    <th>结果</th>
                                    <th>使用密钥</th>
                                </tr>
                            </thead>
                            <tbody>
                                {logs.map(log => (
                                    <tr key={log.id} className={log.success ? '' : 'error-row'}>
                                        <td className="time-cell">
                                            {new Date(log.createdAt).toLocaleString('zh-CN')}
                                        </td>
                                        <td className="email-cell">
                                            {log.queryEmail || '-'}
                                        </td>
                                        <td>
                                            {log.account ? `${log.account.externalCode} · ${log.account.email}` : '-'}
                                        </td>
                                        <td>
                                            {log.success ? (
                                                log.resultFound ? (
                                                    <span className="status-badge found">
                                                        找到 {log.resultCount} 封
                                                    </span>
                                                ) : (
                                                    <span className="status-badge not-found">
                                                        未找到
                                                    </span>
                                                )
                                            ) : (
                                                <span className="status-badge error">
                                                    {log.errorMessage || '失败'}
                                                </span>
                                            )}
                                        </td>
                                        <td>
                                            {log.apiKey ? log.apiKey.name : '-'}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                )}
                {logsTotal > 0 && (
                    <div className="api-log-pagination">
                        <div className="api-log-pagination-info">
                            共 <strong>{logsTotal}</strong> 条记录，每页 {EXTERNAL_API_LOG_PAGE_SIZE} 条，第 {logsPage} / {logsTotalPages} 页
                        </div>
                        <div className="api-log-pagination-controls">
                            <button
                                className="api-log-page-btn"
                                disabled={logsPage <= 1 || logsLoading}
                                onClick={() => handleLogsPageChange(logsPage - 1)}
                            >
                                <ChevronLeft size={14} />
                                上一页
                            </button>
                            <button
                                className="api-log-page-btn"
                                disabled={logsPage >= logsTotalPages || logsLoading}
                                onClick={() => handleLogsPageChange(logsPage + 1)}
                            >
                                下一页
                                <ChevronRight size={14} />
                            </button>
                        </div>
                    </div>
                )}
            </div>

            {/* 新增密钥对话框 */}
            {showNewKeyDialog && (
                <div className="dialog-overlay" onClick={() => setShowNewKeyDialog(false)}>
                    <div className="dialog" onClick={e => e.stopPropagation()}>
                        <div className="dialog-header">
                            <h4>新增 API 密钥</h4>
                            <button className="close-btn" onClick={() => setShowNewKeyDialog(false)}>
                                <X size={18} />
                            </button>
                        </div>
                        <div className="dialog-body">
                            <label>
                                密钥名称
                                <input
                                    type="text"
                                    value={newKeyName}
                                    onChange={e => setNewKeyName(e.target.value)}
                                    placeholder="如：合作方 A"
                                    autoFocus
                                />
                            </label>
                            <label style={{ marginTop: '16px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                绑定账户
                                <select
                                    value={newKeyAccountId ?? ''}
                                    onChange={e => setNewKeyAccountId(Number(e.target.value))}
                                >
                                    {accounts.map((item) => (
                                        <option key={item.id} value={item.id}>
                                            {item.externalCode} · {item.email}
                                        </option>
                                    ))}
                                </select>
                            </label>
                        </div>
                        <div className="dialog-footer">
                            <button className="btn-secondary" onClick={() => setShowNewKeyDialog(false)}>
                                取消
                            </button>
                            <button
                                className="tool-btn"
                                onClick={handleCreateKey}
                                disabled={!newKeyName.trim() || !newKeyAccountId || creating}
                            >
                                {creating ? <Loader size={14} className="spin" /> : <Plus size={14} />}
                                {creating ? '创建中...' : '创建'}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* 清空日志确认对话框 */}
            {showClearConfirm && (
                <div className="dialog-overlay" onClick={() => setShowClearConfirm(false)}>
                    <div className="dialog dialog-small" onClick={e => e.stopPropagation()}>
                        <div className="dialog-header">
                            <h4>确认清空</h4>
                            <button className="close-btn" onClick={() => setShowClearConfirm(false)}>
                                <X size={18} />
                            </button>
                        </div>
                        <div className="dialog-body">
                            <p>确定要清空所有调用日志吗？此操作不可撤销。</p>
                        </div>
                        <div className="dialog-footer">
                            <button className="btn-secondary" onClick={() => setShowClearConfirm(false)}>
                                取消
                            </button>
                            <button className="btn-danger" onClick={handleClearLogs}>
                                <Trash2 size={14} />
                                确认清空
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}


function ChatModule() {
    const [messages, setMessages] = useState<ChatMessage[]>([]);
    const [input, setInput] = useState('');
    const [providers, setProviders] = useState<AIProvider[]>([]);
    const [selectedProviderId, setSelectedProviderId] = useState<string>('');
    const [selectedModel, setSelectedModel] = useState<string>('');
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [showToolCalls, setShowToolCalls] = useState(false);

    const messagesEndRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLTextAreaElement>(null);

    // 加载 AI 配置
    useEffect(() => {
        const fetchConfig = async () => {
            try {
                const token = localStorage.getItem('token');
                const res = await fetch('/api/ai-config', {
                    headers: { 'Authorization': `Bearer ${token}` }
                });
                if (res.ok) {
                    const config = await res.json();
                    setProviders(config.providers || []);

                    // 从 localStorage 恢复用户选择的 provider/model
                    const savedProviderId = localStorage.getItem('chat_provider_id');
                    const savedModel = localStorage.getItem('chat_model');

                    // 验证保存的 provider 是否仍然存在
                    const savedProvider = config.providers?.find((p: AIProvider) => p.id === savedProviderId);

                    if (savedProvider) {
                        setSelectedProviderId(savedProviderId!);
                        // 验证保存的 model 是否仍在该 provider 中
                        if (savedModel && savedProvider.models?.includes(savedModel)) {
                            setSelectedModel(savedModel);
                        } else {
                            setSelectedModel(savedProvider.models?.[0] || '');
                        }
                    } else {
                        // 使用默认: 第一个活跃的 provider
                        const activeProvider = config.providers?.find((p: AIProvider) => p.isActive) || config.providers?.[0];
                        if (activeProvider) {
                            setSelectedProviderId(activeProvider.id);
                            setSelectedModel(activeProvider.models?.[0] || '');
                        }
                    }
                }
            } catch (e) {
                console.error('Failed to load AI config:', e);
            }
        };
        fetchConfig();

        // 从 localStorage 恢复会话
        const savedMessages = localStorage.getItem('chat_messages');
        if (savedMessages) {
            try {
                const parsed: unknown = JSON.parse(savedMessages);
                if (Array.isArray(parsed)) {
                    setMessages(parsed.map((m): ChatMessage => {
                        const obj = (m && typeof m === 'object') ? (m as Record<string, unknown>) : {};
                        return {
                            id: String(obj.id || ''),
                            role: obj.role === 'assistant' ? 'assistant' : 'user',
                            content: String(obj.content || ''),
                            timestamp: obj.timestamp ? new Date(String(obj.timestamp)) : new Date(),
                            toolCalls: Array.isArray(obj.toolCalls) ? (obj.toolCalls as ChatMessage['toolCalls']) : undefined,
                        };
                    }).filter(m => m.id));
                }
            } catch (e) {
                console.error('Failed to restore chat messages:', e);
            }
        }
    }, []);

    // 保存消息到 localStorage
    useEffect(() => {
        if (messages.length > 0) {
            localStorage.setItem('chat_messages', JSON.stringify(messages.slice(-50))); // 最多保存50条
        }
    }, [messages]);

    // 滚动到底部
    useEffect(() => {
        messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }, [messages, loading]);

    // 当选择 provider 变化时，更新 model 并保存
    const handleProviderChange = (providerId: string) => {
        setSelectedProviderId(providerId);
        localStorage.setItem('chat_provider_id', providerId);
        const provider = providers.find(p => p.id === providerId);
        if (provider?.models?.length) {
            const newModel = provider.models[0];
            setSelectedModel(newModel);
            localStorage.setItem('chat_model', newModel);
        }
    };

    // 当选择 model 变化时保存
    const handleModelChange = (model: string) => {
        setSelectedModel(model);
        localStorage.setItem('chat_model', model);
    };

    // 发送消息
    const sendMessage = async () => {
        if (!input.trim() || loading) return;

        const userMessage: ChatMessage = {
            id: Date.now().toString(),
            role: 'user',
            content: input.trim(),
            timestamp: new Date()
        };

        setMessages(prev => [...prev, userMessage]);
        setInput('');
        setLoading(true);
        setError(null);

        // 创建一个占位的 assistant 消息用于流式更新
        const assistantMessageId = (Date.now() + 1).toString();
        const assistantMessage: ChatMessage = {
            id: assistantMessageId,
            role: 'assistant',
            content: '',
            timestamp: new Date(),
            toolCalls: []
        };
        setMessages(prev => [...prev, assistantMessage]);

        try {
            const token = localStorage.getItem('token');
            const res = await fetch('/api/chat/stream', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`
                },
                body: JSON.stringify({
                    messages: [...messages, userMessage].map(m => ({
                        role: m.role,
                        content: m.content
                    })),
                    providerId: selectedProviderId,
                    model: selectedModel,
                    enableTools: true
                })
            });

            if (!res.ok) {
                const err = await res.json();
                throw new Error(err.error || `请求失败: ${res.status}`);
            }

            // 处理 SSE 流式响应
            const reader = res.body?.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            let currentContent = '';
            let currentToolCalls: ToolCall[] = [];

            if (reader) {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;

                    buffer += decoder.decode(value, { stream: true });
                    const lines = buffer.split('\n');
                    buffer = lines.pop() || '';

                    for (const line of lines) {
                        if (line.startsWith('event: ')) {
                            // Skip event type line, we parse data directly
                            continue;
                        }
                        if (line.startsWith('data: ')) {
                            const data = line.slice(6);
                            try {
                                const parsed = JSON.parse(data);

                                // 处理不同事件类型
                                if (parsed.content) {
                                    // 文本内容片段
                                    currentContent += parsed.content;
                                    setMessages(prev => prev.map(m =>
                                        m.id === assistantMessageId
                                            ? { ...m, content: currentContent }
                                            : m
                                    ));
                                } else if (parsed.name && parsed.result) {
                                    // 工具调用结果
                                    currentToolCalls.push({
                                        name: parsed.name,
                                        arguments: parsed.arguments || {},
                                        result: parsed.result
                                    });
                                    setMessages(prev => prev.map(m =>
                                        m.id === assistantMessageId
                                            ? { ...m, toolCalls: [...currentToolCalls] }
                                            : m
                                    ));
                                } else if (parsed.count !== undefined) {
                                    // 工具调用开始 - 仅对提示词模拟模式，从显示内容中移除工具调用 JSON 块
                                    // 匹配 ```json {"tool_call": ...} ``` 格式
                                    const toolCallPattern = /```json\s*\n?\s*\{"tool_call"[\s\S]*?\}\s*\n?\s*```/g;
                                    if (toolCallPattern.test(currentContent)) {
                                        const cleanedContent = currentContent.replace(toolCallPattern, '').trim();
                                        currentContent = cleanedContent;
                                        setMessages(prev => prev.map(m =>
                                            m.id === assistantMessageId
                                                ? { ...m, content: cleanedContent }
                                                : m
                                        ));
                                    }
                                } else if (parsed.type === 'clear_content') {
                                    // clear_content 事件 - 工具调用后重置内容累积器
                                    // 保留已收集的工具调用信息，但清空文本内容以准备接收新的 AI 回复
                                    console.log('[Chat] Received clear_content, resetting currentContent');
                                    currentContent = '';
                                    // 不更新 UI，等待新内容到来时自然覆盖
                                } else if (parsed.model) {
                                    // 完成事件
                                    if (parsed.toolCalls) {
                                        currentToolCalls = parsed.toolCalls;
                                        setMessages(prev => prev.map(m =>
                                            m.id === assistantMessageId
                                                ? { ...m, toolCalls: currentToolCalls }
                                                : m
                                        ));
                                    }
                                } else if (parsed.error) {
                                    throw new Error(parsed.error);
                                }
                            } catch {
                                // 忽略解析错误
                            }
                        }
                    }
                }
            }

        } catch (e: unknown) {
            setError(e instanceof Error ? e.message : '发送消息失败');
            console.error('Chat error:', e);
            // 如果出错，移除占位消息
            setMessages(prev => prev.filter(m => m.id !== assistantMessageId || m.content));
        } finally {
            setLoading(false);
        }
    };

    // 处理键盘事件
    const handleKeyDown = (e: React.KeyboardEvent) => {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            sendMessage();
        }
    };

    // 清空会话
    const clearChat = () => {
        setMessages([]);
        localStorage.removeItem('chat_messages');
    };

    // 获取当前 provider 的模型列表
    const currentProvider = providers.find(p => p.id === selectedProviderId);
    const availableModels = currentProvider?.models || [];

    return (
        <div className="chat-container fade-in">
            {/* Header */}
            <div className="chat-header">
                <div className="chat-header-left">
                    <h2>
                        <MessageCircle size={24} />
                        AI 助手
                    </h2>
                    <p className="chat-subtitle">智能数据查询与分析</p>
                </div>
                <div className="chat-header-right">
                    {/* Provider 选择 */}
                    <select
                        className="chat-select"
                        value={selectedProviderId}
                        onChange={(e) => handleProviderChange(e.target.value)}
                    >
                        {providers.map(p => (
                            <option key={p.id} value={p.id}>{p.name}</option>
                        ))}
                    </select>

                    {/* Model 选择 */}
                    <select
                        className="chat-select"
                        value={selectedModel}
                        onChange={(e) => handleModelChange(e.target.value)}
                    >
                        {availableModels.map(m => (
                            <option key={m} value={m}>{m}</option>
                        ))}
                    </select>

                    {/* 清空按钮 */}
                    <button
                        className="chat-clear-btn"
                        onClick={clearChat}
                        title="清空对话"
                    >
                        <X size={16} />
                    </button>
                </div>
            </div>

            {/* Messages */}
            <div className="chat-messages">
                {messages.length === 0 ? (
                    <div className="chat-welcome">
                        <MessageCircle size={48} strokeWidth={1} />
                        <h3>你好！我是 AI 助手</h3>
                        <p>我可以帮你查询工单统计、客服数据、邮件信息等。试着问我：</p>
                        <div className="chat-suggestions">
                            <button onClick={() => setInput('今天有多少新工单？')}>
                                今天有多少新工单？
                            </button>
                            <button onClick={() => setInput('各客服的工作量统计')}>
                                各客服的工作量统计
                            </button>
                            <button onClick={() => setInput('问题类型分布情况')}>
                                问题类型分布情况
                            </button>
                            <button onClick={() => setInput('最近30天的邮件趋势')}>
                                最近30天的邮件趋势
                            </button>
                        </div>
                    </div>
                ) : (
                    messages.map(msg => (
                        <div
                            key={msg.id}
                            className={`chat-message ${msg.role}`}
                        >
                            <div className="message-content">
                                {msg.role === 'assistant' ? (
                                    (() => {
                                        const { segments } = parseChartBlocks(msg.content);
                                        return (
                                            <>
                                                {segments.map((segment, idx) => (
                                                    segment.type === 'text' ? (
                                                        <div key={idx} className="markdown-content"
                                                            dangerouslySetInnerHTML={{
                                                                __html: formatMarkdown(segment.content)
                                                            }}
                                                        />
                                                    ) : (
                                                        <ChatChart key={idx} chart={segment.chart} />
                                                    )
                                                ))}
                                            </>
                                        );
                                    })()
                                ) : (
                                    <p>{msg.content}</p>
                                )}
                            </div>

                            {/* 工具调用显示 */}
                            {msg.toolCalls && msg.toolCalls.length > 0 && (
                                <div className="tool-calls-section">
                                    <button
                                        className="tool-calls-toggle"
                                        onClick={() => setShowToolCalls(!showToolCalls)}
                                    >
                                        <Activity size={14} />
                                        已调用 {msg.toolCalls.length} 个工具
                                        <ChevronDown
                                            size={14}
                                            className={showToolCalls ? 'rotated' : ''}
                                        />
                                    </button>
                                    {showToolCalls && (
                                        <div className="tool-calls-list">
                                            {msg.toolCalls.map((tc, idx) => (
                                                <div key={idx} className="tool-call-item">
                                                    <span className="tool-name">{tc.name}</span>
                                                    <span className="tool-args">
                                                        {JSON.stringify(tc.arguments)}
                                                    </span>
                                                </div>
                                            ))}
                                        </div>
                                    )}
                                </div>
                            )}

                            <span className="message-time">
                                {msg.timestamp.toLocaleTimeString('zh-CN', {
                                    hour: '2-digit',
                                    minute: '2-digit'
                                })}
                            </span>
                        </div>
                    ))
                )}

                {/* Loading indicator */}
                {loading && (
                    <div className="chat-message assistant loading">
                        <div className="typing-indicator">
                            <span></span>
                            <span></span>
                            <span></span>
                        </div>
                    </div>
                )}

                {/* Error message */}
                {error && (
                    <div className="chat-error">
                        <AlertCircle size={16} />
                        {error}
                    </div>
                )}

                <div ref={messagesEndRef} />
            </div>

            {/* Input Area */}
            <div className="chat-input-area">
                <div className="chat-input-wrapper">
                    <textarea
                        ref={inputRef}
                        className="chat-input"
                        placeholder="输入消息... (Shift+Enter 换行)"
                        value={input}
                        onChange={(e) => setInput(e.target.value)}
                        onKeyDown={handleKeyDown}
                        disabled={loading}
                        rows={1}
                    />
                    <button
                        className="chat-send-btn"
                        onClick={sendMessage}
                        disabled={loading || !input.trim()}
                    >
                        {loading ? (
                            <RefreshCw size={18} className="spinning" />
                        ) : (
                            <ArrowRight size={18} />
                        )}
                    </button>
                </div>
            </div>
        </div>
    );
}

// 图表颜色配置
const CHART_COLORS = ['#C9A962', '#8884d8', '#82ca9d', '#ffc658', '#ff7c43', '#a4de6c', '#d0ed57'];

// 图表数据接口
interface ChartData {
    type: 'bar' | 'line' | 'pie';
    title?: string;
    data: Array<{ name: string; value: number;[key: string]: unknown }>;
}

// 内容段落类型
type ContentSegment =
    | { type: 'text'; content: string }
    | { type: 'chart'; chart: ChartData };

// 解析消息中的图表块，返回有序的内容段落
function parseChartBlocks(content: string): { text: string; charts: ChartData[]; segments: ContentSegment[] } {
    const charts: ChartData[] = [];
    const segments: ContentSegment[] = [];
    const chartPattern = /:::chart\s*\n?([\s\S]*?)\n?:::/g;

    let lastIndex = 0;
    let match;

    while ((match = chartPattern.exec(content)) !== null) {
        // 添加图表前的文本段落
        const textBefore = content.slice(lastIndex, match.index).trim();
        if (textBefore) {
            segments.push({ type: 'text', content: textBefore });
        }

        // 解析图表数据
        try {
            const chartData = JSON.parse(match[1].trim());
            if (chartData.type && chartData.data) {
                charts.push(chartData as ChartData);
                segments.push({ type: 'chart', chart: chartData as ChartData });
            }
        } catch (e) {
            console.warn('Failed to parse chart data:', e);
        }

        lastIndex = match.index + match[0].length;
    }

    // 添加最后一段文本
    const textAfter = content.slice(lastIndex).trim();
    if (textAfter) {
        segments.push({ type: 'text', content: textAfter });
    }

    // 移除图表块后的纯文本（向后兼容）
    const text = content.replace(chartPattern, '').trim();

    return { text, charts, segments };
}

// Chat 图表组件
function ChatChart({ chart }: { chart: ChartData }) {
    const { type, title, data } = chart;

    return (
        <div className="chat-chart">
            {title && <div className="chat-chart-title">{title}</div>}
            <ResponsiveContainer width="100%" height={200}>
                {type === 'bar' ? (
                    <BarChart data={data} margin={{ top: 10, right: 20, left: 0, bottom: 5 }}>
                        <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.1)" />
                        <XAxis dataKey="name" tick={{ fill: '#999', fontSize: 12 }} />
                        <YAxis tick={{ fill: '#999', fontSize: 12 }} />
                        <Tooltip
                            contentStyle={{ background: '#1a1a1a', border: '1px solid #333', borderRadius: 8 }}
                            labelStyle={{ color: '#fff' }}
                        />
                        <Bar dataKey="value" fill="#C9A962" radius={[4, 4, 0, 0]}>
                            {data.map((_, index) => (
                                <Cell key={`cell-${index}`} fill={CHART_COLORS[index % CHART_COLORS.length]} />
                            ))}
                        </Bar>
                    </BarChart>
                ) : type === 'line' ? (
                    <LineChart data={data} margin={{ top: 10, right: 20, left: 0, bottom: 5 }}>
                        <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.1)" />
                        <XAxis dataKey="name" tick={{ fill: '#999', fontSize: 12 }} />
                        <YAxis tick={{ fill: '#999', fontSize: 12 }} />
                        <Tooltip
                            contentStyle={{ background: '#1a1a1a', border: '1px solid #333', borderRadius: 8 }}
                            labelStyle={{ color: '#fff' }}
                        />
                        <Line type="monotone" dataKey="value" stroke="#C9A962" strokeWidth={2} dot={{ fill: '#C9A962' }} />
                    </LineChart>
                ) : type === 'pie' ? (
                    <PieChart>
                        <Pie
                            data={data}
                            dataKey="value"
                            nameKey="name"
                            cx="50%"
                            cy="50%"
                            outerRadius={70}
                            label={({ name, percent }) => `${name} ${((percent ?? 0) * 100).toFixed(0)}%`}
                            labelLine={{ stroke: '#666' }}
                        >
                            {data.map((_, index) => (
                                <Cell key={`cell-${index}`} fill={CHART_COLORS[index % CHART_COLORS.length]} />
                            ))}
                        </Pie>
                        <Tooltip
                            contentStyle={{ background: '#1a1a1a', border: '1px solid #333', borderRadius: 8 }}
                        />
                        <Legend />
                    </PieChart>
                ) : null}
            </ResponsiveContainer>
        </div>
    );
}

// 简单的 Markdown 格式化（带 XSS 防护）
function formatMarkdown(text: string): string {
    if (!text) return '';

    let html = text
        // 代码块
        .replace(/```(\w*)\n?([\s\S]*?)```/g, '<pre><code>$2</code></pre>')
        // 行内代码
        .replace(/`([^`]+)`/g, '<code>$1</code>')
        // 粗体
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        // 斜体
        .replace(/\*([^*]+)\*/g, '<em>$1</em>')
        // 标题
        .replace(/^### (.+)$/gm, '<h4>$1</h4>')
        .replace(/^## (.+)$/gm, '<h3>$1</h3>')
        .replace(/^# (.+)$/gm, '<h2>$1</h2>')
        // 列表
        .replace(/^- (.+)$/gm, '<li>$1</li>')
        .replace(/^(\d+)\. (.+)$/gm, '<li>$2</li>')
        // 换行
        .replace(/\n/g, '<br />');

    // 包裹列表项
    html = html.replace(/(<li>.*<\/li>)+/g, '<ul>$&</ul>');

    // XSS 防护：使用 DOMPurify 净化 HTML，只允许安全的标签
    return DOMPurify.sanitize(html, {
        ALLOWED_TAGS: ['p', 'br', 'strong', 'em', 'code', 'pre', 'ul', 'ol', 'li', 'h2', 'h3', 'h4'],
        ALLOWED_ATTR: [],
    });
}
