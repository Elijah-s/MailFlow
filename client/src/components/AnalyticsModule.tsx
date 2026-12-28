import { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from 'react';
import './settingsPage/SettingsPage.css';
import { FileSpreadsheet, Loader2, Sparkles, RefreshCw, Link2, Edit3, Save, X, Check, Copy, History, Trash2, ChevronDown, ChevronRight, Settings, AlertTriangle, Clock3, ShieldOff } from 'lucide-react';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Cell } from 'recharts';
import { marked } from 'marked';
import { sanitizeAnalysisMarkdownHtml } from '../utils/sanitizeHtml';
import { beijingWeek, getComparePeriod, inclusiveDays, todayBeijing } from '../utils/beijingCalendar';
import DateRangePicker from './DateRangePicker';
import { DataPageTop, Hero, KpiRow, SectionLabel, StackBar } from './dataPage/DataPage';
import CategoryStatsTable, { type OverallDedupe } from './dataPage/CategoryStatsTable';
import { chartTooltip, formatCount } from './dataPage/format';
import './AnalyticsModule.css';
import './dataPage/ReportMarkdown.css';

interface WeeklyReportData {
    period: {
        start: string;
        end: string;
        label: string;
    };
    comparePeriod: {
        start: string;
        end: string;
        label: string;
    };
    accountLabel: string;
    summary: {
        current: {
            total: number;
            handlingStatus: {
                replied_closed: number;
                replied_followup: number;
                pending_verification: number;
                on_hold: number;
                unset: number;
            };
        };
        previous: {
            total: number;
        };
        changeRate: string;
        changeValue: number;
    };
    categoryStats: Array<{
        accountLabel: string;
        category: string;
        displayName: string;
        current: number;
        previous: number;
        changeRate: string;
        changeValue: number;
        dedupeStats?: {
            currentUniqueSenders: number;
            previousUniqueSenders: number;
            currentRepeatSenderCount: number;
            previousRepeatSenderCount: number;
            currentEmailsFromRepeatSenders: number;
            previousEmailsFromRepeatSenders: number;
            currentExtraRepeatEmails: number;
            previousExtraRepeatEmails: number;
        };
        retentionStats?: {
            totalUsers: number;
            directDisputeUsers: number;
            retainableUsers: number;
            retainedUsers: number;
            lostUsers: number;
            retentionRate: string;
        };
    }>;
    senderStats?: {
        currentUnique: number;
        previousUnique: number;
        newSenders: number;
        repeatSenders: number;
        changeRate: string;
    };
    overallDedupe?: OverallDedupe | null;
    dailyTrend: Array<{
        date: string;
        dateShort: string;
        count: number;
    }>;
    generatedAt: string;
}

interface SnapshotMeta {
    snapshotVersion: number;
    dataSource: string;
    generatedAt: string | null;
    period: {
        start: string | null;
        end: string | null;
        compareStart: string | null;
        compareEnd: string | null;
    };
    filters?: {
        direction?: string;
        folders?: string[];
        excludedCategories?: string[];
    } | null;
    baseline: {
        currentTotal: number | null;
        previousTotal: number | null;
        changeRate: string | null;
        currentMaxUpdatedAt: string | null;
        previousMaxUpdatedAt: string | null;
    };
}

interface ReportStaleness {
    isStale: boolean;
    reasonCodes: string[];
    snapshotGeneratedAt: string | null;
    snapshotCurrentTotal: number | null;
    snapshotPreviousTotal: number | null;
    liveCurrentTotal: number | null;
    livePreviousTotal: number | null;
    deltaCurrent: number | null;
    deltaPrevious: number | null;
    lastDataChangeAt: string | null;
}

interface AnalysisData {
    analysis: string;
    aiGenerated: boolean;
    model?: string;
    generatedAt?: string;
    snapshotMeta?: SnapshotMeta | null;
    // 生成时的统计数据快照，用于保存报告和历史回看
    reportSnapshot?: {
        currentTotal: number;
        previousTotal: number;
        changeRate: string;
        periodLabel: string;
        accountLabel: string;
        categoryStats: Array<{
            category: string;
            displayName: string;
            current: number;
            previous: number;
            changeRate: string;
            dedupeStats?: {
                currentUniqueSenders: number;
                previousUniqueSenders: number;
                currentRepeatSenderCount: number;
                previousRepeatSenderCount: number;
                currentEmailsFromRepeatSenders: number;
                previousEmailsFromRepeatSenders: number;
                currentExtraRepeatEmails: number;
                previousExtraRepeatEmails: number;
            };
        }>;
        overallDedupe?: OverallDedupe | null;
    };
}

interface AnalyticsModuleProps {
    accountId: number | null;
}

interface ReportShareState {
    active: boolean;
    expired: boolean;
    expiresAt: string | null;
    revokedAt: string | null;
    shareToken: string | null;
    shareUrl: string | null;
}

interface HistoryReport {
    id: number;
    accountLabel: string;
    dateRangeStart: string;
    dateRangeEnd: string;
    shareToken: string | null;
    shareState?: ReportShareState | null;
    model: string;
    analysis?: string;
    hasEditedAnalysis: boolean;
    snapshotMeta?: SnapshotMeta | null;
    staleness?: ReportStaleness | null;
    createdAt: string;
    updatedAt: string;
}

interface SavedReport {
    id: number;
    shareToken: string | null;
    shareState?: ReportShareState | null;
    updatedAt: string;
    hasEditedAnalysis: boolean;
    content: AnalysisData | null;
    createdAt: string;
    staleness?: ReportStaleness | null;
}

interface HistoryPage {
    items: HistoryReport[];
    total: number;
    hasMore: boolean;
}

type Confirmation = { kind: 'save'; replaceEdits: boolean; updatedAt?: string }
    | { kind: 'delete' | 'editHistory'; report: HistoryReport };

function validAnalysis(value: unknown): value is string {
    return typeof value === 'string' && !!value.trim() && !/^生成分析失败，请重试。?$/.test(value.trim());
}

function reportHeaders() {
    return { Authorization: 'Bearer ' + localStorage.getItem('token'), 'Content-Type': 'application/json' };
}

const conflictMessage = '报告已被更新或删除。你的内容已保留，请先复制正文，再刷新核对最新版本。';

// One independent generation per request stream. Also guard promises that ignore abort (e.g. clipboard).
function useReportRequest(scope: string | number | null) {
    const generation = useRef(0);
    const controller = useRef<AbortController | null>(null);
    const cancel = useCallback(() => {
        generation.current++;
        controller.current?.abort();
    }, []);
    useLayoutEffect(() => cancel, [scope, cancel]);
    const start = useCallback(() => {
        cancel();
        const id = generation.current;
        controller.current = new AbortController();
        return { signal: controller.current.signal, current: () => generation.current === id };
    }, [cancel]);
    return { start, cancel };
}

interface AiModelProvider {
    analysisDefault?: string;
    id: string;
    name: string;
    models: string[];
}

function getDefaultAnalyticsModelKey(providers: AiModelProvider[]): string {
    for (const provider of providers) {
        if (provider.analysisDefault && provider.models.includes(provider.analysisDefault)) {
            return `${provider.id}:${provider.analysisDefault}`;
        }
    }
    const firstProviderWithModel = providers.find(provider => provider.models.length > 0);
    return firstProviderWithModel ? `${firstProviderWithModel.id}:${firstProviderWithModel.models[0]}` : '';
}

// Helper: parse change rate to determine trend
function parseTrend(changeRate: string): 'up' | 'down' | 'stable' {
    if (!changeRate) return 'stable';
    const numericPart = parseFloat(changeRate.replace(/[^-0-9.]/g, ''));
    if (isNaN(numericPart) || Math.abs(numericPart) < 0.01) return 'stable';
    return numericPart > 0 ? 'up' : 'down';
}

// Helper: render markdown to safe HTML
function renderMarkdown(markdown: string): string {
    if (!markdown) return '';
    const html = marked.parse(markdown, { async: false }) as string;
    return sanitizeAnalysisMarkdownHtml(html);
}

function formatDateTime(value?: string | null): string {
    if (!value) return '未知时间';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '未知时间';
    return date.toLocaleString('zh-CN', { hour12: false });
}

function buildStalenessMessage(staleness?: ReportStaleness | null): string | null {
    if (!staleness) return null;
    if (!staleness.isStale) {
        return '该历史快照与当前实时统计一致。';
    }

    const parts: string[] = [];
    if (staleness.snapshotCurrentTotal !== null && staleness.liveCurrentTotal !== null) {
        const delta = staleness.deltaCurrent ?? 0;
        const deltaLabel = delta === 0 ? '无变化' : `${delta > 0 ? '+' : ''}${delta} 封`;
        parts.push(`当前周期快照 ${staleness.snapshotCurrentTotal} 封，实时 ${staleness.liveCurrentTotal} 封（${deltaLabel}）`);
    }

    if (staleness.snapshotPreviousTotal !== null && staleness.livePreviousTotal !== null && staleness.deltaPrevious !== 0) {
        const delta = staleness.deltaPrevious ?? 0;
        parts.push(`对比周期快照 ${staleness.snapshotPreviousTotal} 封，实时 ${staleness.livePreviousTotal} 封（${delta > 0 ? '+' : ''}${delta} 封）`);
    }

    if (staleness.lastDataChangeAt) {
        parts.push(`最后一次相关数据变更时间 ${formatDateTime(staleness.lastDataChangeAt)}`);
    }

    return parts.join('；');
}

export default function AnalyticsModule({ accountId }: AnalyticsModuleProps) {
    const [weeklyData, setWeeklyData] = useState<WeeklyReportData | null>(null);
    const [retry, setRetry] = useState(0);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [exporting, setExporting] = useState<'excel' | 'pdf' | null>(null);

    // Date range state - default to current week (Monday to Sunday)
    const [dateRange, setDateRange] = useState(() => beijingWeek());

    const scope = [accountId, dateRange.start, dateRange.end].join(':');
    const { start: startWeekly } = useReportRequest(scope);
    const { start: startAnalysis, cancel: cancelAnalysis } = useReportRequest(scope);
    const { start: startWrite } = useReportRequest(scope);
    const { start: startCopy, cancel: cancelCopy } = useReportRequest(scope);
    const { start: startHistory, cancel: cancelHistory } = useReportRequest(accountId);
    const { start: startDetail, cancel: cancelDetail } = useReportRequest(scope);
    const [saved, setSaved] = useState<SavedReport | null>(null);
    const [draft, setDraft] = useState<AnalysisData | null>(null);
    const [analysisError, setAnalysisError] = useState<string | null>(null);
    const [analysisLoading, setAnalysisLoading] = useState(false);
    const [editedContent, setEditedContent] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
    const [copied, setCopied] = useState<number | null>(null);
    const [shareExpiryDays, setShareExpiryDays] = useState<1 | 7 | 30>(7);
    const [shareActionReportId, setShareActionReportId] = useState<number | null>(null);
    const [history, setHistory] = useState<HistoryPage | null>(null);
    const [historyExpanded, setHistoryExpanded] = useState(false);
    const [historyLoading, setHistoryLoading] = useState(false);
    const [historyError, setHistoryError] = useState<string | null>(null);
    const [expandedReportId, setExpandedReportId] = useState<number | null>(null);
    const [detailError, setDetailError] = useState<string | null>(null);
    const [historyEditedContent, setHistoryEditedContent] = useState<string | null>(null);
    const analysis = draft ?? saved?.content;
    const hasUnsavedDraft = draft !== null;
    const savedReportContext = !hasUnsavedDraft && saved?.content ? saved : null;
    const isEditing = editedContent !== null;
    const busy = saving || analysisLoading;
    const historyReports = history?.items;
    const snapshot = draft?.reportSnapshot;
    const data = weeklyData && snapshot ? {
        ...weeklyData,
        summary: {
            ...weeklyData.summary,
            current: { ...weeklyData.summary.current, total: snapshot.currentTotal },
            previous: { ...weeklyData.summary.previous, total: snapshot.previousTotal },
            changeRate: snapshot.changeRate,
        },
        overallDedupe: snapshot.overallDedupe ?? weeklyData.overallDedupe,
    } : weeklyData;

    // Model selection state
    const [availableModels, setAvailableModels] = useState<AiModelProvider[]>([]);
    const explicitModel = useRef(false);
    const [selectedModelKey, setSelectedModelKey] = useState<string>(''); // format: providerId:modelName

    // Dropdown UI state
    const [modelDropdownOpen, setModelDropdownOpen] = useState(false);
    const modelDropdownRef = useRef<HTMLDivElement>(null);

    // Prompt editor state
    const [promptEditorOpen, setPromptEditorOpen] = useState(false);
    const [customPrompt, setCustomPrompt] = useState('');
    const [defaultPrompt, setDefaultPrompt] = useState('');
    const [promptSaving, setPromptSaving] = useState(false);
    const [isCustomPrompt, setIsCustomPrompt] = useState(false);

    const peakTrendPoint = useMemo(() => {
        const trendData = data?.dailyTrend || [];
        if (!trendData.length) return null;
        return [...trendData].sort((a, b) => b.count - a.count)[0];
    }, [data?.dailyTrend]);
    const currentTotal = data?.summary?.current?.total || 0;
    const rangeDays = inclusiveDays(dateRange.start, dateRange.end);
    const averageDailyEmails = currentTotal ? Math.round(currentTotal / rangeDays) : 0;
    // Click outside handler for dropdown
    useEffect(() => {
        const handleClickOutside = (event: MouseEvent) => {
            if (modelDropdownRef.current && !modelDropdownRef.current.contains(event.target as Node)) {
                setModelDropdownOpen(false);
            }
        };

        if (modelDropdownOpen) {
            document.addEventListener('mousedown', handleClickOutside);
        }

        return () => {
            document.removeEventListener('mousedown', handleClickOutside);
        };
    }, [modelDropdownOpen]);

    // Fetch available models
    useEffect(() => {
        const controller = new AbortController();
        const fetchModels = async () => {
            try {
                const token = localStorage.getItem('token');
                const res = await fetch('/api/ai/models', {
                    headers: { 'Authorization': `Bearer ${token}` },
                    signal: controller.signal,
                });
                if (res.ok && !controller.signal.aborted) {
                    const providers = await res.json();
                    if (controller.signal.aborted) return;
                    setAvailableModels(providers);

                    const defaultKey = getDefaultAnalyticsModelKey(providers);
                    if (defaultKey) setSelectedModelKey(defaultKey);
                }
            } catch (error) {
                if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) return;
                console.error('Fetch models error:', error);
            }
        };
        void fetchModels();
        return () => { controller.abort(); };
    }, []);

    // Load default + custom prompts in parallel when account changes
    useEffect(() => {
        if (!accountId) return;
        const controller = new AbortController();

        const loadPrompts = async () => {
            try {
                const token = localStorage.getItem('token');
                const headers = { 'Authorization': `Bearer ${token}` };

                const [defaultRes, customRes] = await Promise.all([
                    fetch(`/api/analytics/default-prompt?accountId=${accountId}`, { headers, signal: controller.signal }),
                    fetch(`/api/analytics/custom-prompt?accountId=${accountId}`, { headers, signal: controller.signal }),
                ]);
                if (controller.signal.aborted) return;

                if (defaultRes.ok) {
                    const json = await defaultRes.json();
                    if (!controller.signal.aborted) setDefaultPrompt(json.prompt);
                }
                if (customRes.ok) {
                    const json = await customRes.json();
                    if (!controller.signal.aborted) {
                        setIsCustomPrompt(!json.isDefault);
                        setCustomPrompt(json.prompt || '');
                    }
                }
            } catch (error) {
                if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) return;
                console.error('Load prompts error:', error);
            }
        };
        void loadPrompts();
        return () => { controller.abort(); };
    }, [accountId]);

    const fetchHistoryReports = useCallback(async (offset = 0) => {
        if (!accountId) return;
        const request = startHistory();
        setHistoryLoading(true);
        setHistoryError(null);
        try {
            const params = new URLSearchParams({ accountId: String(accountId), summaryOnly: '1', limit: '20', offset: String(offset) });
            const res = await fetch('/api/analytics/reports?' + params, { headers: reportHeaders(), signal: request.signal });
            if (!res.ok) throw new Error();
            const page: HistoryPage = await res.json();
            if (!Array.isArray(page.items)) throw new Error();
            if (!request.current()) return;
            setHistory(prev => {
                if (!offset || !prev) return page;
                const ids = new Set(prev.items.map(item => item.id));
                return { ...page, items: [...prev.items, ...page.items.filter(item => !ids.has(item.id))] };
            });
        } catch {
            if (request.current()) setHistoryError('加载历史报告失败');
        } finally {
            if (request.current()) setHistoryLoading(false);
        }
    }, [accountId, startHistory]);

    useLayoutEffect(() => {
        setHistory(null);
        setHistoryLoading(false);
        setHistoryError(null);
    }, [accountId]);

    useEffect(() => {
        if (historyExpanded && !history && !historyError) void fetchHistoryReports();
    }, [historyExpanded, history, historyError, fetchHistoryReports]);

    useLayoutEffect(() => {
        setWeeklyData(null);
        setLoading(accountId !== null);
        setError(null);
        setSaved(null);
        setDraft(null);
        setAnalysisError(null);
        setAnalysisLoading(false);
        setSaving(false);
        setCopied(null);
        setConfirmation(null);
        setEditedContent(null);
        setExpandedReportId(null);
        setDetailError(null);
        setHistoryEditedContent(null);
    }, [accountId, scope]);

    useEffect(() => {
        if (!accountId) return;
        const request = startWeekly();
        const fetchData = async () => {
            setLoading(true);
            setError(null);
            try {
                const params = new URLSearchParams({ weekStart: dateRange.start, weekEnd: dateRange.end, accountId: String(accountId) });
                const res = await fetch('/api/analytics/weekly-report?' + params, { headers: reportHeaders(), signal: request.signal });
                if (!res.ok) {
                    let message = '获取数据分析失败';
                    try {
                        const errJson = await res.json();
                        if (res.status === 403 && errJson?.code === 'ANALYTICS_ACCOUNT_SCOPE_DENIED') {
                            message = errJson.error || '您没有该业务线邮箱的数据分析权限，请联系管理员在「人员管理 → 报表业务线权限」中授权';
                        } else if (errJson?.error) {
                            message = errJson.error;
                        }
                    } catch {
                        // keep default message
                    }
                    if (request.current()) setError(message);
                    return;
                }
                const json: WeeklyReportData = await res.json();
                if (request.current()) setWeeklyData(json);
            } catch {
                if (request.current()) setError('获取数据分析失败');
            } finally {
                if (request.current()) setLoading(false);
            }
        };
        void fetchData();
    }, [accountId, dateRange.start, dateRange.end, retry, startWeekly]);

    // Format date range label
    const getDateRangeLabel = () => [dateRange.start, dateRange.end]
        .map(value => value.slice(5).replace('-', '.')).join('-');

    const handleExport = async (format: 'excel' | 'pdf') => {
        if (!data || !accountId) return;
        setExporting(format);
        try {
            const token = localStorage.getItem('token');
            const params = new URLSearchParams({
                weekStart: dateRange.start,
                weekEnd: dateRange.end,
                accountId: String(accountId),
                format
            });
            const res = await fetch(`/api/analytics/export?${params}`, {
                headers: { 'Authorization': `Bearer ${token}` }
            });
            if (res.ok) {
                const blob = await res.blob();
                const url = window.URL.createObjectURL(blob);
                const a = document.createElement('a');
                try {
                    a.href = url;
                    a.download = `周报_${getDateRangeLabel()}_${data.accountLabel}.${format === 'excel' ? 'xlsx' : 'pdf'}`;
                    document.body.appendChild(a);
                    a.click();
                } finally {
                    a.remove();
                    window.URL.revokeObjectURL(url);
                }
            }
        } catch (err) {
            console.error('Export error:', err);
        } finally {
            setExporting(null);
        }
    };

    useEffect(() => {
        if (!accountId) return;
        const request = startAnalysis();
        const loadSavedReport = async () => {
            try {
                const params = new URLSearchParams({
                    accountId: String(accountId), dateRangeStart: dateRange.start, dateRangeEnd: dateRange.end,
                });
                const res = await fetch('/api/analytics/saved-report?' + params, { headers: reportHeaders(), signal: request.signal });
                if (!res.ok) throw new Error();
                const report: HistoryReport & { found: boolean; reportData?: AnalysisData['reportSnapshot'] } = await res.json();
                if (!request.current() || !report.found) return;
                const content = validAnalysis(report.analysis) ? {
                    analysis: report.analysis, aiGenerated: !report.analysis.includes('当前为基础统计版本'),
                    model: report.model, snapshotMeta: report.snapshotMeta, reportSnapshot: report.reportData,
                } : null;
                if (!content) setAnalysisError('已保存的报告正文无效，请重新生成。');
                setSaved({
                    id: report.id,
                    shareToken: report.shareToken,
                    shareState: report.shareState ?? null,
                    updatedAt: report.updatedAt,
                    hasEditedAnalysis: report.hasEditedAnalysis,
                    createdAt: report.createdAt,
                    staleness: report.staleness,
                    content,
                });
            } catch {
                if (request.current()) setAnalysisError('读取已保存的报告失败，请刷新重试。');
            }
        };
        void loadSavedReport();
    }, [accountId, dateRange.start, dateRange.end, startAnalysis]);

    const handleGenerateAnalysis = async () => {
        if (!accountId || busy || isEditing) return;
        const request = startAnalysis();
        cancelCopy();
        setCopied(null);
        setAnalysisLoading(true);
        setAnalysisError(null);
        const timeout = AbortSignal.timeout(300_000);
        try {
            const res = await fetch('/api/analytics/generate-analysis', {
                method: 'POST', headers: reportHeaders(), signal: AbortSignal.any([request.signal, timeout]),
                body: JSON.stringify({
                    weekStart: dateRange.start, weekEnd: dateRange.end, accountId, threshold: 10,
                    model: explicitModel.current && selectedModelKey ? selectedModelKey.split(':')[1] : undefined,
                    providerId: explicitModel.current && selectedModelKey ? selectedModelKey.split(':')[0] : undefined,
                }),
            });
            const result: AnalysisData & { error?: string } = await res.json();
            if (!request.current()) return;
            if (!res.ok || result.error || typeof result.aiGenerated !== 'boolean' || !validAnalysis(result.analysis)) {
                setAnalysisError(result.error || '生成分析失败，请重试。');
                return;
            }
            setDraft(result);
        } catch (reason) {
            const timedOut = timeout.aborted || (reason instanceof Error && reason.name === 'TimeoutError');
            if (request.current()) setAnalysisError(timedOut ? '生成分析超时，请重试。' : '生成分析失败，请重试。');
        } finally {
            if (request.current()) setAnalysisLoading(false);
        }
    };

    const refreshHistory = () => {
        cancelCopy();
        setCopied(null);
        cancelHistory();
        cancelDetail();
        setExpandedReportId(null);
        setDetailError(null);
        setHistoryError(null);
        setHistory(null);
        setHistoryLoading(false);
    };

    const handleSaveReport = async (confirmed?: Extract<Confirmation, { kind: 'save' }>) => {
        if (!analysis || !accountId || !data || busy) return;
        if (!validAnalysis(editedContent ?? analysis.analysis)) {
            setAnalysisError('请输入有效的报告正文。');
            return;
        }
        if (saved && !confirmed) {
            setConfirmation({ kind: 'save', replaceEdits: saved.hasEditedAnalysis });
            return;
        }
        const request = startWrite();
        const editSaved = saved && !hasUnsavedDraft && isEditing;
        setSaving(true);
        setAnalysisError(null);
        try {
            const res = await fetch(editSaved ? '/api/analytics/report/' + saved.id : '/api/analytics/save-report', {
                method: editSaved ? 'PUT' : 'POST', headers: reportHeaders(), signal: request.signal,
                body: JSON.stringify(editSaved ? { editedAnalysis: editedContent, expectedUpdatedAt: saved.updatedAt } : {
                    accountId, dateRangeStart: dateRange.start, dateRangeEnd: dateRange.end,
                    reportData: analysis.reportSnapshot || data, snapshotMeta: analysis.snapshotMeta,
                    analysis: analysis.analysis, model: analysis.model,
                    editedAnalysis: editedContent ?? undefined,
                    expectedReportId: saved?.id ?? null,
                    expectedUpdatedAt: saved?.updatedAt ?? confirmed?.updatedAt,
                    replaceEditedAnalysis: confirmed?.replaceEdits ?? false,
                }),
            });
            const result = await res.json();
            if (!request.current()) return;
            if (res.status === 409 && result.code === 'EDITED_ANALYSIS_CONFIRM_REQUIRED') {
                setConfirmation({ kind: 'save', replaceEdits: true, updatedAt: result.updatedAt });
                return;
            }
            if (!res.ok) {
                setAnalysisError(result.code === 'REPORT_CONFLICT' ? conflictMessage : result.error || '保存报告失败');
                return;
            }
            setSaved({
                id: result.id,
                shareToken: result.shareToken !== undefined ? result.shareToken : (editSaved ? saved.shareToken : null),
                shareState: result.shareState !== undefined ? result.shareState : (editSaved ? saved.shareState ?? null : null),
                updatedAt: result.updatedAt,
                hasEditedAnalysis: result.hasEditedAnalysis,
                content: { ...analysis, analysis: result.editedAnalysis ?? editedContent ?? analysis.analysis },
                createdAt: saved?.createdAt ?? result.updatedAt,
                staleness: editSaved ? saved.staleness : null,
            });
            setDraft(null);
            setEditedContent(null);
            refreshHistory();
        } catch {
            if (request.current()) setAnalysisError('保存报告失败，请重试。');
        } finally {
            if (request.current()) setSaving(false);
        }
    };

    const copyLink = async (report: Pick<SavedReport, 'id' | 'shareToken'>, historyItem = false) => {
        if (!report.shareToken) return;
        const request = startCopy();
        try {
            await navigator.clipboard.writeText(window.location.origin + '/share/' + report.shareToken);
            if (!request.current()) return;
            setCopied(report.id);
            setTimeout(() => { if (request.current()) setCopied(null); }, 2000);
        } catch {
            if (request.current()) (historyItem ? setDetailError : setAnalysisError)('复制分享链接失败，请重试。');
        }
    };

    const applyShareUpdate = (reportId: number, shareState: ReportShareState, updatedAt?: string) => {
        setSaved(prev => (prev && prev.id === reportId ? {
            ...prev,
            shareToken: shareState.shareToken,
            shareState,
            updatedAt: updatedAt ?? prev.updatedAt,
        } : prev));
        setHistory(prev => prev && ({
            ...prev,
            items: prev.items.map(item => (item.id === reportId ? {
                ...item,
                shareToken: shareState.shareToken,
                shareState,
                updatedAt: updatedAt ?? item.updatedAt,
            } : item)),
        }));
    };

    const handleIssueShare = async (reportId: number, historyItem = false) => {
        setShareActionReportId(reportId);
        if (historyItem) setDetailError(null);
        else setAnalysisError(null);
        try {
            const res = await fetch(`/api/analytics/report/${reportId}/share`, {
                method: 'POST',
                headers: reportHeaders(),
                body: JSON.stringify({ expiresInDays: shareExpiryDays }),
            });
            const result = await res.json();
            if (!res.ok || !result.shareState) {
                const msg = result?.error || '生成分享链接失败，请重试。';
                if (historyItem) setDetailError(msg);
                else setAnalysisError(msg);
                return;
            }
            applyShareUpdate(reportId, result.shareState, result.updatedAt);
            if (result.shareState.shareToken) {
                void copyLink({ id: reportId, shareToken: result.shareState.shareToken }, historyItem);
            }
        } catch {
            const msg = '生成分享链接失败，请重试。';
            if (historyItem) setDetailError(msg);
            else setAnalysisError(msg);
        } finally {
            setShareActionReportId(null);
        }
    };

    const handleRevokeShare = async (reportId: number, historyItem = false) => {
        setShareActionReportId(reportId);
        if (historyItem) setDetailError(null);
        else setAnalysisError(null);
        try {
            const res = await fetch(`/api/analytics/report/${reportId}/share`, {
                method: 'DELETE',
                headers: reportHeaders(),
            });
            const result = await res.json();
            if (!res.ok || !result.shareState) {
                const msg = result?.error || '撤销分享链接失败，请重试。';
                if (historyItem) setDetailError(msg);
                else setAnalysisError(msg);
                return;
            }
            applyShareUpdate(reportId, result.shareState, result.updatedAt);
            setCopied(prev => (prev === reportId ? null : prev));
        } catch {
            const msg = '撤销分享链接失败，请重试。';
            if (historyItem) setDetailError(msg);
            else setAnalysisError(msg);
        } finally {
            setShareActionReportId(null);
        }
    };

    const loadHistoryDetail = async (report: HistoryReport) => {
        const request = startDetail();
        setDetailError(null);
        setExpandedReportId(report.id);
        if (validAnalysis(report.analysis)) return;
        try {
            const res = await fetch('/api/analytics/report/' + report.id + '?accountId=' + accountId, {
                headers: reportHeaders(), signal: request.signal,
            });
            if (!res.ok) throw new Error();
            const detail: HistoryReport = await res.json();
            if (!request.current()) return;
            if (detail.id !== report.id || !validAnalysis(detail.analysis)) throw new Error();
            setHistory(prev => prev && { ...prev, items: prev.items.map(item => item.id === report.id ? { ...item, ...detail } : item) });
        } catch {
            if (request.current()) setDetailError('读取历史报告正文失败');
        }
    };

    const toggleHistoryItem = (report: HistoryReport) => {
        if (historyEditedContent !== null || saving) return;
        cancelCopy();
        setCopied(null);
        if (expandedReportId === report.id) {
            cancelDetail();
            setExpandedReportId(null);
        } else {
            void loadHistoryDetail(report);
        }
    };

    const handleHistoryWrite = async (report: HistoryReport, deleting: boolean) => {
        if (busy || isEditing || (!deleting && !validAnalysis(historyEditedContent))) return;
        const request = startWrite();
        setSaving(true);
        setDetailError(null);
        try {
            const res = await fetch('/api/analytics/report/' + report.id, {
                method: deleting ? 'DELETE' : 'PUT', headers: reportHeaders(), signal: request.signal,
                body: JSON.stringify({ expectedUpdatedAt: report.updatedAt, ...(!deleting && { editedAnalysis: historyEditedContent }) }),
            });
            const result = await res.json();
            if (!request.current()) return;
            if (!res.ok) {
                const conflict = deleting ? '报告已被更新或删除，未执行删除。请刷新后核对最新版本。' : conflictMessage;
                setDetailError(result.code === 'REPORT_CONFLICT' ? conflict : result.error || '操作失败，请重试。');
                return;
            }
            const matchesPeriod = report.dateRangeStart === dateRange.start && report.dateRangeEnd === dateRange.end;
            if (matchesPeriod || saved?.id === report.id) cancelAnalysis();
            if (deleting) {
                setSaved(prev => prev?.id === report.id ? null : prev);
                if (matchesPeriod || saved?.id === report.id) setAnalysisError(null);
                refreshHistory();
            } else {
                const text: string = result.editedAnalysis ?? historyEditedContent;
                const updated = { ...report, analysis: text, updatedAt: result.updatedAt, hasEditedAnalysis: true };
                setHistory(prev => prev && { ...prev, items: prev.items.map(item => item.id === report.id ? updated : item) });
                if (saved?.id === report.id || (!saved && matchesPeriod)) {
                    setSaved({ ...updated, content: { ...saved?.content, analysis: text, model: report.model,
                        aiGenerated: saved?.content?.aiGenerated ?? true, snapshotMeta: report.snapshotMeta } });
                }
            }
            setHistoryEditedContent(null);
        } catch {
            if (request.current()) setDetailError('操作失败，请重试。');
        } finally {
            if (request.current()) setSaving(false);
        }
    };

    const confirmWrite = () => {
        if (!confirmation) return;
        setConfirmation(null);
        if (confirmation.kind === 'save') void handleSaveReport(confirmation);
        else void handleHistoryWrite(confirmation.report, confirmation.kind === 'delete');
    };

    // Prompt editor handlers
    const handleOpenPromptEditor = () => {
        // If custom prompt exists, show it; otherwise show default
        setCustomPrompt(customPrompt || defaultPrompt);
        setPromptEditorOpen(true);
    };

    const handleSavePrompt = async () => {
        if (!accountId) return;
        setPromptSaving(true);
        try {
            const token = localStorage.getItem('token');
            const res = await fetch('/api/analytics/custom-prompt', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`
                },
                body: JSON.stringify({
                    accountId,
                    prompt: customPrompt
                })
            });
            if (res.ok) {
                const json = await res.json();
                setIsCustomPrompt(!json.isDefault);
                setPromptEditorOpen(false);
            } else {
                alert('保存提示词失败');
            }
        } catch (error) {
            console.error('Save prompt error:', error);
            alert('保存提示词出错');
        } finally {
            setPromptSaving(false);
        }
    };

    const handleResetPrompt = () => {
        setCustomPrompt(defaultPrompt);
    };

    const renderedAnalysisHtml = useMemo(
        () => (analysis?.analysis ? renderMarkdown(analysis.analysis) : ''),
        [analysis?.analysis],
    );

    const expandedHistoryReport = useMemo(
        () => historyReports?.find(r => r.id === expandedReportId) ?? null,
        [historyReports, expandedReportId],
    );
    const renderedExpandedHistoryHtml = useMemo(
        () => (expandedHistoryReport?.analysis ? renderMarkdown(expandedHistoryReport.analysis) : ''),
        [expandedHistoryReport?.analysis],
    );

    const tools = <>
        <DateRangePicker startDate={dateRange.start} endDate={dateRange.end} onChange={(start, end) => setDateRange(start && end ? { start, end } : beijingWeek())} maxDate={todayBeijing()} align="right" variant="compact" />
        <button type="button" className="dp-tool" onClick={() => handleExport('excel')} disabled={!!exporting}>
            {exporting === 'excel' ? <Loader2 className="spinning" size={13} /> : <FileSpreadsheet size={13} />}导出 Excel</button>
    </>;

    if (loading) return <div className="dp"><DataPageTop title="数据分析" tools={tools} /><p className="dp-empty"><Loader2 className="spinning" size={14} /> 加载数据中…</p></div>;
    if (error) return <div className="dp"><DataPageTop title="数据分析" tools={tools} /><p className="dp-empty">{error} <button type="button" className="dp-link" onClick={() => setRetry(value => value + 1)}>重试</button></p></div>;
    if (!data) return <div className="dp"><DataPageTop title="数据分析" tools={tools} /><p className="dp-empty">暂无数据</p></div>;

    const savedReportMessage = buildStalenessMessage(savedReportContext?.staleness);
    const status = data.summary.current.handlingStatus;
    const totalTrend = parseTrend(data.summary.changeRate);
    const senders = data.senderStats;

    return (
        <div className="dp an fade-in">
            <DataPageTop title="数据分析" meta={`${data.accountLabel} · ${data.period.label}，对比 ${data.comparePeriod.label}`} tools={tools} />

            <Hero value={formatCount(data.summary.current.total)} unit="封来信">
                {data.summary.changeRate && <>比上一周期 <b className={totalTrend === 'up' ? 'is-up' : totalTrend === 'down' ? 'is-down' : undefined}>{data.summary.changeRate}</b>（上一周期 {formatCount(data.summary.previous.total)} 封）。</>}
                {senders && <>共 <b>{formatCount(senders.currentUnique)}</b> 位用户来信，其中新用户 <b>{formatCount(senders.newSenders)}</b> 位、再次来信 <b>{formatCount(senders.repeatSenders)}</b> 位。</>}
                日均 <b>{formatCount(averageDailyEmails)}</b> 封{peakTrendPoint ? <>，{peakTrendPoint.dateShort} 最多（<b>{formatCount(peakTrendPoint.count)}</b> 封）</> : null}。
                {status.pending_verification > 0 && <>目前 <b className="is-warn">{formatCount(status.pending_verification)}</b> 封等待核实。</>}
            </Hero>

            {data.dailyTrend.length > 0 && <div className="dp-cols">
                <section className="dp-section">
                    <SectionLabel title="每日来信" meta="深色为最多的一天" />
                    <div className="dp-chart">
                        <ResponsiveContainer width="100%" height="100%">
                            <BarChart data={data.dailyTrend} margin={{ top: 8, right: 0, left: -16, bottom: 0 }} barCategoryGap="24%">
                                <CartesianGrid vertical={false} stroke="var(--dp-line)" />
                                <XAxis dataKey="dateShort" tickLine={false} axisLine={false} fontSize={12} stroke="var(--dp-muted)" minTickGap={12} />
                                <YAxis tickLine={false} axisLine={false} fontSize={12} stroke="var(--dp-muted)" allowDecimals={false} />
                                <Tooltip {...chartTooltip} cursor={{ fill: 'var(--dp-line)' }} formatter={value => [`${value ?? 0} 封`, '来信']} />
                                <Bar dataKey="count" radius={[2, 2, 0, 0]} isAnimationActive={false}>
                                    {data.dailyTrend.map((entry, index) => <Cell key={`${entry.date}-${index}`} fill={entry.date === peakTrendPoint?.date ? 'var(--dp-accent)' : 'oklch(70% 0.10 268 / 0.55)'} />)}
                                </Bar>
                            </BarChart>
                        </ResponsiveContainer>
                    </div>
                </section>
                <section className="dp-section">
                    <SectionLabel title="处理状态" meta={`${formatCount(data.summary.current.total)} 封`} />
                    <StackBar items={[
                        { key: 'replied_closed', label: '回复完结', value: status.replied_closed || 0, color: 'var(--dp-c1)' },
                        { key: 'replied_followup', label: '持续跟进', value: status.replied_followup || 0, color: 'var(--dp-c2)' },
                        { key: 'pending_verification', label: '等待核实', value: status.pending_verification || 0, color: 'var(--dp-c3)' },
                        { key: 'on_hold', label: '挂起', value: status.on_hold || 0, color: 'var(--dp-c4)' },
                        { key: 'unset', label: '未设置', value: status.unset || 0, color: 'oklch(90% 0.006 68)' },
                    ]} />
                    {senders && <div className="an-senders" style={{ marginTop: 32 }}>
                        <SectionLabel title="来信用户" meta={senders.changeRate ? `环比 ${senders.changeRate}` : undefined} />
                        <KpiRow items={[
                            { key: 'unique', label: '本期', value: formatCount(senders.currentUnique) },
                            { key: 'new', label: '新用户', value: formatCount(senders.newSenders) },
                            { key: 'repeat', label: '再次来信', value: formatCount(senders.repeatSenders) },
                            { key: 'previous', label: '上一周期', value: formatCount(senders.previousUnique) },
                        ]} />
                    </div>}
                </section>
            </div>}

            <section className="dp-section an-block">
                <SectionLabel title="问题类型" meta="按本期来信量排序，人数按发件人去重" />
                {data.categoryStats.length ? <CategoryStatsTable
                    rows={data.categoryStats}
                    total={{
                        current: data.summary.current.total,
                        previous: data.summary.previous.total,
                        changeRate: data.summary.changeRate,
                        overall: data.overallDedupe,
                    }}
                    showShare
                /> : <p className="dp-empty">暂无分类数据</p>}
            </section>

            <section className="dp-section an-block">
                <SectionLabel title="AI 分析报告" meta={analysis ? (analysis.aiGenerated ? undefined : '基础统计版本') : '数量超过 10 封的问题类型会再细分子类型'} />
                <div className="an-toolbar">
                    <div className="custom-dropdown-container" ref={modelDropdownRef}>
                        <button type="button" className={`dp-tool ${modelDropdownOpen ? 'is-open' : ''}`} onClick={() => !analysisLoading && setModelDropdownOpen(!modelDropdownOpen)} disabled={analysisLoading} title="选择 AI 分析模型">
                            <Sparkles size={13} />{selectedModelKey ? selectedModelKey.split(':')[1] : '选择模型'}<ChevronDown size={13} />
                        </button>
                        {modelDropdownOpen && <div className="custom-dropdown-menu"><div className="custom-dropdown-list">
                            {availableModels.map(provider => <div key={provider.id}>
                                <div className="custom-dropdown-header" style={{ margin: '0 -4px 4px -4px' }}>{provider.name}</div>
                                {provider.models.map(model => {
                                    const value = `${provider.id}:${model}`;
                                    return <button key={value} type="button" className={`custom-dropdown-item ${selectedModelKey === value ? 'selected' : ''}`} onClick={() => { explicitModel.current = true; setSelectedModelKey(value); setModelDropdownOpen(false); }}>
                                        <span>{model}</span>{selectedModelKey === value && <Check size={14} className="custom-check-icon" />}</button>;
                                })}
                            </div>)}
                        </div></div>}
                    </div>
                    <button type="button" className="dp-tool" onClick={handleOpenPromptEditor} disabled={analysisLoading} title={isCustomPrompt ? '编辑自定义提示词' : '自定义提示词'}>
                        <Settings size={13} />{isCustomPrompt ? '提示词（已自定义）' : '提示词'}</button>
                    <span className="an-toolbar-gap" />
                    {hasUnsavedDraft && <strong className="is-warn">未保存草稿</strong>}
                    {analysis && !analysisLoading && !isEditing && <>
                        <button type="button" className="dp-tool" disabled={saving || historyEditedContent !== null} onClick={() => setEditedContent(analysis.analysis)}><Edit3 size={13} />编辑</button>
                        {hasUnsavedDraft && <button type="button" className="dp-tool" disabled={saving} onClick={() => { setDraft(null); setAnalysisError(null); }}>
                            {saved?.content ? '放弃草稿，恢复已保存版本' : '放弃草稿'}</button>}
                        {(hasUnsavedDraft || !saved) ? (
                            <button type="button" className="dp-tool" onClick={() => handleSaveReport()} disabled={saving || historyEditedContent !== null}>
                                <Save size={13} />{saving ? '保存中…' : saved ? '更新已保存报告' : '保存报告'}
                            </button>
                        ) : (
                            <>
                                {saved.shareToken ? (
                                    <>
                                        <button type="button" className="dp-tool" onClick={() => copyLink(saved)}>
                                            {copied === saved.id ? <Check size={13} /> : <Copy size={13} />}
                                            {copied === saved.id ? '已复制' : '复制分享链接'}
                                        </button>
                                        <select
                                            className="dp-tool"
                                            aria-label="分享有效期"
                                            value={shareExpiryDays}
                                            disabled={shareActionReportId === saved.id}
                                            onChange={e => setShareExpiryDays(Number(e.target.value) as 1 | 7 | 30)}
                                        >
                                            <option value={1}>1 天</option>
                                            <option value={7}>7 天</option>
                                            <option value={30}>30 天</option>
                                        </select>
                                        <button
                                            type="button"
                                            className="dp-tool"
                                            disabled={shareActionReportId === saved.id}
                                            onClick={() => void handleIssueShare(saved.id, false)}
                                        >
                                            <RefreshCw size={13} />轮换链接
                                        </button>
                                        <button
                                            type="button"
                                            className="dp-tool an-danger"
                                            disabled={shareActionReportId === saved.id}
                                            onClick={() => void handleRevokeShare(saved.id, false)}
                                        >
                                            <ShieldOff size={13} />撤销分享
                                        </button>
                                    </>
                                ) : (
                                    <>
                                        <select
                                            className="dp-tool"
                                            aria-label="分享有效期"
                                            value={shareExpiryDays}
                                            disabled={shareActionReportId === saved.id}
                                            onChange={e => setShareExpiryDays(Number(e.target.value) as 1 | 7 | 30)}
                                        >
                                            <option value={1}>1 天</option>
                                            <option value={7}>7 天（默认）</option>
                                            <option value={30}>30 天</option>
                                        </select>
                                        <button
                                            type="button"
                                            className="dp-tool"
                                            disabled={shareActionReportId === saved.id}
                                            onClick={() => void handleIssueShare(saved.id, false)}
                                        >
                                            <Link2 size={13} />{shareActionReportId === saved.id ? '生成中…' : saved.shareState?.expired ? '重新开启分享' : '开启分享'}
                                        </button>
                                    </>
                                )}
                            </>
                        )}
                    </>}
                    {isEditing && <>
                        <button type="button" className="dp-tool" disabled={saving} onClick={() => setEditedContent(null)}><X size={13} />取消</button>
                        <button type="button" className="dp-tool" aria-pressed="true" onClick={() => handleSaveReport()} disabled={saving || !validAnalysis(editedContent)}><Save size={13} />{saving ? '保存中…' : '保存'}</button>
                    </>}
                    <button type="button" className="dp-tool" aria-pressed="true" onClick={handleGenerateAnalysis} disabled={busy || isEditing || historyEditedContent !== null}>
                        {analysisLoading ? <Loader2 className="spinning" size={13} /> : analysis ? <RefreshCw size={13} /> : <Sparkles size={13} />}
                        {analysisLoading ? '生成中…' : analysis ? '重新生成' : '生成分析'}</button>
                </div>

                {analysisError && <div role="alert" className="an-note is-stale"><AlertTriangle size={14} /><p>{analysisError}</p></div>}
                {savedReportContext && <div className={`an-note ${savedReportContext.staleness?.isStale ? 'is-stale' : ''}`}>
                    {savedReportContext.staleness?.isStale ? <AlertTriangle size={14} /> : <Clock3 size={14} />}
                    <p>
                        <strong>已加载 {formatDateTime(savedReportContext.updatedAt || savedReportContext.createdAt)} 保存的报告。</strong>
                        上方数字是当前实时数据，下面的正文是保存时的快照。
                        {savedReportContext.shareState?.active && savedReportContext.shareState.expiresAt && ` 当前分享链接有效至 ${formatDateTime(savedReportContext.shareState.expiresAt)}。`}
                        {savedReportContext.shareState?.expired && savedReportContext.shareState.expiresAt && ` 原分享链接已于 ${formatDateTime(savedReportContext.shareState.expiresAt)} 过期，可按需重新开启分享。`}
                        {savedReportContext.shareState?.revokedAt && ' 当前分享链接已撤销。'}
                        {savedReportMessage ? ` ${savedReportMessage}` : ''}
                    </p>
                </div>}

                {!analysis && !analysisLoading && <p className="dp-empty">点「生成分析」，AI 会根据本期数据分析各类问题的变化和细分原因。</p>}
                {analysisLoading && <p className="dp-empty"><Loader2 className="spinning" size={14} /> AI 正在分析数据，请稍候…</p>}
                {analysis && !analysisLoading && <div className="an-report">
                    {isEditing
                        ? <textarea className="an-editor" disabled={saving} value={editedContent} onChange={event => setEditedContent(event.target.value)} placeholder="Markdown 格式的分析内容" />
                        : <div className="analysis-markdown" dangerouslySetInnerHTML={{ __html: renderedAnalysisHtml }} />}
                </div>}
            </section>

            <section className="dp-section an-block">
                <button type="button" className="an-history-toggle" aria-expanded={historyExpanded} onClick={() => setHistoryExpanded(!historyExpanded)}>
                    <SectionLabel title={<>{historyExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}<History size={14} />历史报告</>} meta={history ? history.total + ' 份' : undefined} />
                </button>
                {historyExpanded && <>
                    {historyLoading && <p className="dp-empty">正在加载历史报告…</p>}
                    {historyError && <p role="alert" className="an-note is-stale">{historyError}
                        <button type="button" className="dp-link" onClick={() => fetchHistoryReports(historyReports?.length)}>重试</button></p>}
                    {historyReports?.length === 0 && <p className="dp-empty">暂无历史报告</p>}
                    <ol className="an-history">
                    {historyReports?.map(report => {
                        const open = expandedReportId === report.id;
                        const compare = getComparePeriod(report.dateRangeStart, report.dateRangeEnd);
                        return <li key={report.id} className={open ? 'is-open' : undefined}>
                            <button type="button" className="an-history-row" aria-expanded={open} onClick={() => toggleHistoryItem(report)}>
                                {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                                <strong className="dp-num">{report.dateRangeStart} 至 {report.dateRangeEnd}</strong>
                                <span>对比 {compare.start} 至 {compare.end}</span>
                                <span className="dp-num">{formatDateTime(report.createdAt)}</span>
                                <em className={report.staleness?.isStale ? 'is-stale' : undefined}>{report.staleness?.isStale ? '数据已有变化' : '快照'}</em>
                            </button>
                            {open && <div className="an-history-body">
                                <p className="an-history-meta">{[report.accountLabel, buildStalenessMessage(report.staleness)].filter(Boolean).join(' · ')}</p>
                                {detailError && <p role="alert" className="an-note is-stale">{detailError}
                                    {!validAnalysis(report.analysis) && <button type="button" className="dp-link" onClick={() => loadHistoryDetail(report)}>重试</button>}</p>}
                                {!validAnalysis(report.analysis) ? (!detailError && <p>正在读取正文…</p>) : historyEditedContent !== null ? <>
                                    <textarea className="an-editor" disabled={saving} value={historyEditedContent} onChange={event => setHistoryEditedContent(event.target.value)} />
                                    <div className="an-actions">
                                        <button type="button" className="dp-tool" disabled={saving} onClick={() => setHistoryEditedContent(null)}><X size={13} />取消</button>
                                        <button type="button" className="dp-tool" disabled={busy || !validAnalysis(historyEditedContent)} aria-pressed="true" onClick={() => setConfirmation({ kind: 'editHistory', report })}><Save size={13} />保存</button>
                                    </div>
                                </> : <>
                                    <div className="analysis-markdown" dangerouslySetInnerHTML={{ __html: renderedExpandedHistoryHtml }} />
                                    <div className="an-actions">
                                        <button type="button" className="dp-tool" onClick={() => {
                                            setDateRange({ start: report.dateRangeStart, end: report.dateRangeEnd });
                                            setHistoryExpanded(false);
                                        }}><RefreshCw size={13} />切换到此周期</button>
                                        {report.shareToken ? (
                                            <>
                                                <button type="button" className="dp-tool" onClick={() => copyLink(report, true)}>
                                                    <Link2 size={13} />{copied === report.id ? '已复制' : '复制历史分享链接'}
                                                </button>
                                                <button
                                                    type="button"
                                                    className="dp-tool an-danger"
                                                    disabled={shareActionReportId === report.id}
                                                    onClick={() => void handleRevokeShare(report.id, true)}
                                                >
                                                    <ShieldOff size={13} />撤销分享
                                                </button>
                                            </>
                                        ) : (
                                            <button
                                                type="button"
                                                className="dp-tool"
                                                disabled={shareActionReportId === report.id}
                                                onClick={() => void handleIssueShare(report.id, true)}
                                            >
                                                <Link2 size={13} />{shareActionReportId === report.id ? '生成中…' : '开启分享'}
                                            </button>
                                        )}
                                        <button type="button" className="dp-tool" disabled={busy || isEditing} onClick={() => setHistoryEditedContent(report.analysis ?? null)}><Edit3 size={13} />编辑</button>
                                        <button type="button" className="dp-tool an-danger" disabled={busy || isEditing} onClick={() => setConfirmation({ kind: 'delete', report })}>
                                            <Trash2 size={13} />删除</button>
                                    </div>
                                </>}
                            </div>}
                        </li>;
                    })}
                    </ol>
                    {history?.hasMore && !historyLoading && !historyError && <button type="button" className="dp-tool" onClick={() => fetchHistoryReports(history.items.length)}>加载更多历史报告</button>}
                </>}
            </section>

            {confirmation && <div className="sp-dialog-backdrop" onKeyDown={event => { if (event.key === 'Escape') setConfirmation(null); }}>
                <div role="dialog" aria-modal="true" aria-labelledby="report-confirm-title" className="sp-dialog">
                    <h3 id="report-confirm-title">{confirmation.kind === 'delete' ? '删除历史报告？' : '更新已保存的报告？'}</h3>
                    {confirmation.kind === 'delete' ? <p>删除后分享链接将失效，此操作无法撤销。</p> : <>
                        <p>保存后，原分享链接中的内容会同步更新，已收到链接的人将看到新版本。</p>
                        {(confirmation.kind === 'save' ? confirmation.replaceEdits : confirmation.report.hasEditedAnalysis) &&
                            <p><strong>上次的人工编辑将被替换，无法恢复。</strong></p>}
                    </>}
                    <div className="sp-dialog-actions">
                        <button type="button" className="sp-btn" autoFocus onClick={() => setConfirmation(null)}>取消</button>
                        <button type="button" className={confirmation.kind === 'delete' ? 'sp-btn is-danger is-solid' : 'sp-btn is-primary'} onClick={confirmWrite}>
                            {confirmation.kind === 'delete' ? '确认删除' : '确认更新'}</button>
                    </div>
                </div>
            </div>}

            <p className="an-footer">统计生成于 {new Date(data.generatedAt).toLocaleString('zh-CN')}</p>

            {promptEditorOpen && <div className="an-modal-backdrop" onClick={() => setPromptEditorOpen(false)} role="presentation">
                <div className="an-modal" onClick={event => event.stopPropagation()} role="dialog" aria-label="编辑提示词模板">
                    <DataPageTop title="编辑提示词模板" tools={<button type="button" className="dp-tool" aria-label="关闭" onClick={() => setPromptEditorOpen(false)}><X size={14} /></button>} />
                    <p className="an-vars">生成时会自动替换这些变量：
                        {['accountLabel', 'periodLabel', 'currentTotal', 'previousTotal', 'changeRateStr', 'categoryStatsSummary', 'emailContentText'].map(name => <code key={name}>{'${' + name + '}'}</code>)}</p>
                    <textarea className="an-editor an-prompt" value={customPrompt} onChange={event => setCustomPrompt(event.target.value)} placeholder="请输入自定义提示词…" rows={20} />
                    <div className="an-actions">
                        <button type="button" className="dp-tool" onClick={handleResetPrompt} title="恢复为系统默认提示词"><RefreshCw size={13} />恢复默认</button>
                        <span className="an-toolbar-gap" />
                        <button type="button" className="dp-tool" onClick={() => setPromptEditorOpen(false)}><X size={13} />取消</button>
                        <button type="button" className="dp-tool" aria-pressed="true" onClick={handleSavePrompt} disabled={promptSaving}>{promptSaving ? <Loader2 className="spinning" size={13} /> : <Save size={13} />}{promptSaving ? '保存中…' : '保存'}</button>
                    </div>
                </div>
            </div>}
        </div>
    );
}
