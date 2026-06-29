import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { TrendingUp, TrendingDown, Minus, FileSpreadsheet, FileText, Loader2, Sparkles, RefreshCw, Link2, Edit3, Save, X, Check, Copy, History, Trash2, ChevronDown, ChevronRight, Settings, Activity, CheckCircle2, XCircle, Ban, Scale, AlertTriangle, Clock3 } from 'lucide-react';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Cell } from 'recharts';
import DOMPurify from 'dompurify';
import { marked } from 'marked';
import DateRangePicker from './DateRangePicker';
import './AnalyticsModule.css';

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
    error?: string;
    generatedAt?: string;
    snapshotMeta?: SnapshotMeta;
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
    };
}

interface AnalyticsModuleProps {
    accountId: number | null;
}

interface HistoryReport {
    id: number;
    accountLabel: string;
    dateRangeStart: string;
    dateRangeEnd: string;
    shareToken: string | null;
    model: string;
    analysis: string;
    snapshotMeta?: SnapshotMeta | null;
    staleness?: ReportStaleness | null;
    createdAt: string;
    updatedAt: string;
}

interface SaveReportResponse {
    id: number;
    shareToken: string;
    shareUrl: string;
}

interface AiModelProvider {
    id: string;
    name: string;
    models: string[];
}

function getDefaultAnalyticsModelKey(providers: AiModelProvider[]): string {
    const vrace = providers.find(provider => provider.name.trim().toLowerCase() === 'vrace');
    if (vrace?.models.includes('gemini-3.1-pro')) return `${vrace.id}:gemini-3.1-pro`;
    if (vrace?.models.length) return `${vrace.id}:${vrace.models[0]}`;

    const firstProviderWithModel = providers.find(provider => provider.models.length > 0);
    return firstProviderWithModel ? `${firstProviderWithModel.id}:${firstProviderWithModel.models[0]}` : '';
}

// Helper: get week start from date
function getWeekStart(date: Date = new Date()): Date {
    const d = new Date(date);
    const day = d.getDay();
    const diff = d.getDate() - day + (day === 0 ? -6 : 1);
    d.setDate(diff);
    d.setHours(0, 0, 0, 0);
    return d;
}

// Helper: format date as YYYY-MM-DD (Local Time)
function formatDateISO(date: Date): string {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

// Helper: calculate compare period (previous period of same duration)
function getComparePeriod(startStr: string, endStr: string): { start: string; end: string } {
    const start = new Date(startStr + 'T00:00:00');
    const end = new Date(endStr + 'T23:59:59');
    const durationMs = end.getTime() - start.getTime();
    const durationDays = Math.ceil(durationMs / (1000 * 60 * 60 * 24));

    const compareEnd = new Date(start);
    compareEnd.setDate(compareEnd.getDate() - 1);

    const compareStart = new Date(compareEnd);
    compareStart.setDate(compareStart.getDate() - durationDays + 1);

    return {
        start: formatDateISO(compareStart),
        end: formatDateISO(compareEnd)
    };
}

// Helper: parse change rate to determine trend
function parseTrend(changeRate: string): 'up' | 'down' | 'stable' {
    if (!changeRate) return 'stable';
    const numericPart = parseFloat(changeRate.replace(/[^-0-9.]/g, ''));
    if (isNaN(numericPart) || Math.abs(numericPart) < 0.01) return 'stable';
    return numericPart > 0 ? 'up' : 'down';
}

// Helper: get trend icon
function TrendIcon({ trend, size = 14 }: { trend: 'up' | 'down' | 'stable'; size?: number }) {
    if (trend === 'up') return <TrendingUp size={size} />;
    if (trend === 'down') return <TrendingDown size={size} />;
    return <Minus size={size} />;
}

function TrendChartTooltip({ active, payload, label }: { active?: boolean; payload?: Array<{ value?: number }>; label?: string }) {
    if (!active || !payload || payload.length === 0) return null;

    return (
        <div className="analytics-chart-tooltip">
            <div className="analytics-chart-tooltip-label">{label}</div>
            <div className="analytics-chart-tooltip-value">
                <span className="analytics-chart-tooltip-key">邮件量</span>
                <strong>{payload[0]?.value ?? 0} 封</strong>
            </div>
        </div>
    );
}

// Helper: render markdown to safe HTML
function renderMarkdown(markdown: string): string {
    if (!markdown) return '';
    const html = marked.parse(markdown, { async: false }) as string;
    return DOMPurify.sanitize(html, {
        ADD_TAGS: ['span'],
        ADD_ATTR: ['class']
    });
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
    const [data, setData] = useState<WeeklyReportData | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [exporting, setExporting] = useState<'excel' | 'pdf' | null>(null);

    // Date range state - default to current week (Monday to Sunday)
    const getDefaultDateRange = () => {
        const now = new Date();
        const start = getWeekStart(now);
        const end = new Date(start);
        end.setDate(end.getDate() + 6); // Sunday
        return {
            start: formatDateISO(start),
            end: formatDateISO(end)
        };
    };

    const [dateRange, setDateRange] = useState(getDefaultDateRange);

    // AI Analysis state
    const [analysis, setAnalysis] = useState<AnalysisData | null>(null);
    const [analysisLoading, setAnalysisLoading] = useState(false);
    const [savedReportContext, setSavedReportContext] = useState<{
        createdAt: string;
        snapshotMeta?: SnapshotMeta | null;
        staleness?: ReportStaleness | null;
    } | null>(null);

    // Share and Edit state
    const [reportId, setReportId] = useState<number | null>(null);
    const [shareToken, setShareToken] = useState<string | null>(null);
    const [isEditing, setIsEditing] = useState(false);
    const [editedContent, setEditedContent] = useState('');
    const [saving, setSaving] = useState(false);
    const [copied, setCopied] = useState(false);

    // History reports state
    const [historyReports, setHistoryReports] = useState<HistoryReport[]>([]);
    const [historyExpanded, setHistoryExpanded] = useState(false);
    const [expandedReportId, setExpandedReportId] = useState<number | null>(null);
    const [deletingId, setDeletingId] = useState<number | null>(null);
    const [editingHistoryId, setEditingHistoryId] = useState<number | null>(null);
    const [historyEditedContent, setHistoryEditedContent] = useState('');

    // Model selection state
    const [availableModels, setAvailableModels] = useState<AiModelProvider[]>([]);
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
    const averageDailyEmails = useMemo(() => {
        if (!currentTotal) return 0;
        return Math.round(currentTotal / 7);
    }, [currentTotal]);
    const shouldShowDedupeStats = (dedupeStats?: WeeklyReportData['categoryStats'][number]['dedupeStats']) =>
        !!dedupeStats && ((dedupeStats.currentRepeatSenderCount || 0) > 0 || (dedupeStats.currentExtraRepeatEmails || 0) > 0);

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
        const fetchModels = async () => {
            try {
                const token = localStorage.getItem('token');
                const res = await fetch('/api/ai/models', {
                    headers: { 'Authorization': `Bearer ${token}` }
                });
                if (res.ok) {
                    const providers = await res.json();
                    setAvailableModels(providers);

                    const defaultKey = getDefaultAnalyticsModelKey(providers);
                    if (defaultKey) setSelectedModelKey(defaultKey);
                }
            } catch (error) {
                console.error('Fetch models error:', error);
            }
        };
        fetchModels();
    }, []);

    // Load custom prompt when account changes
    useEffect(() => {
        const loadPrompts = async () => {
            if (!accountId) return;
            try {
                const token = localStorage.getItem('token');

                // Load default prompt template
                const defaultRes = await fetch(`/api/analytics/default-prompt?accountId=${accountId}`, {
                    headers: { 'Authorization': `Bearer ${token}` }
                });
                if (defaultRes.ok) {
                    const json = await defaultRes.json();
                    setDefaultPrompt(json.prompt);
                }

                // Load custom prompt for this account
                const customRes = await fetch(`/api/analytics/custom-prompt?accountId=${accountId}`, {
                    headers: { 'Authorization': `Bearer ${token}` }
                });
                if (customRes.ok) {
                    const json = await customRes.json();
                    setIsCustomPrompt(!json.isDefault);
                    setCustomPrompt(json.prompt || '');
                }
            } catch (error) {
                console.error('Load prompts error:', error);
            }
        };
        loadPrompts();
    }, [accountId]);

    // Fetch history reports
    const fetchHistoryReports = useCallback(async () => {
        if (!accountId) return;
        try {
            const token = localStorage.getItem('token');
            const res = await fetch(`/api/analytics/reports?accountId=${accountId}`, {
                headers: { 'Authorization': `Bearer ${token}` }
            });
            if (res.ok) {
                const data = await res.json();
                setHistoryReports(data);
            }
        } catch (error) {
            console.error('Fetch history reports error:', error);
        }
    }, [accountId]);

    // Fetch data
    useEffect(() => {
        if (accountId === null) return;

        const fetchData = async () => {
            setLoading(true);
            setError(null);
            try {
                const token = localStorage.getItem('token');
                const params = new URLSearchParams({
                    weekStart: dateRange.start,
                    weekEnd: dateRange.end,
                    accountId: String(accountId)
                });
                const res = await fetch(`/api/analytics/weekly-report?${params}`, {
                    headers: { 'Authorization': `Bearer ${token}` }
                });
                if (!res.ok) {
                    throw new Error('Failed to fetch analytics data');
                }
                const json = await res.json();
                setData(json);

                // Fetch history reports
                fetchHistoryReports();
            } catch (err) {
                console.error('Analytics fetch error:', err);
                setError(err instanceof Error ? err.message : 'Failed to load data');
            } finally {
                setLoading(false);
            }
        };

        fetchData();
    }, [accountId, dateRange, fetchHistoryReports]);

    // Format date range label
    const getDateRangeLabel = () => {
        const start = new Date(dateRange.start);
        const end = new Date(dateRange.end);
        const formatDate = (d: Date) => `${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;
        return `${formatDate(start)}-${formatDate(end)}`;
    };

    // Export handlers (placeholder)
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
                a.href = url;
                a.download = `周报_${getDateRangeLabel()}_${data.accountLabel}.${format === 'excel' ? 'xlsx' : 'pdf'}`;
                document.body.appendChild(a);
                a.click();
                window.URL.revokeObjectURL(url);
                a.remove();
            }
        } catch (err) {
            console.error('Export error:', err);
        } finally {
            setExporting(null);
        }
    };

    // Generate AI analysis
    const handleGenerateAnalysis = async () => {
        if (!accountId) return;
        setAnalysisLoading(true);
        try {
            const token = localStorage.getItem('token');
            const res = await fetch('/api/analytics/generate-analysis', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`
                },
                body: JSON.stringify({
                    weekStart: dateRange.start,
                    weekEnd: dateRange.end,
                    accountId,
                    threshold: 10,
                    model: selectedModelKey ? selectedModelKey.split(':')[1] : undefined,
                    providerId: selectedModelKey ? selectedModelKey.split(':')[0] : undefined
                })
            });
            if (!res.ok) {
                let message = '生成分析失败，请重试。';
                try {
                    const errorBody = await res.json() as { error?: string };
                    if (errorBody.error) message = errorBody.error;
                } catch {
                    // Keep the generic message when the backend does not return JSON.
                }
                throw new Error(message);
            }
            const json = await res.json();
            setAnalysis(json);
            setSavedReportContext(null);

            // 如果后端返回了快照数据，自动更新 KPI 卡片以保持一致
            if (json.reportSnapshot) {
                setData(prev => prev ? {
                    ...prev,
                    summary: {
                        ...prev.summary,
                        current: { ...prev.summary.current, total: json.reportSnapshot.currentTotal },
                        previous: { ...prev.summary.previous, total: json.reportSnapshot.previousTotal },
                        changeRate: json.reportSnapshot.changeRate,
                    }
                } : prev);
            }
        } catch (err) {
            console.error('Analysis error:', err);
            setAnalysis({
                analysis: '生成分析失败，请重试。',
                aiGenerated: false,
                error: err instanceof Error ? err.message : 'Unknown error'
            });
        } finally {
            setAnalysisLoading(false);
        }
    };

    // Load saved analysis when date range or account changes
    useEffect(() => {
        // 清除当前状态
        setAnalysis(null);
        setReportId(null);
        setShareToken(null);
        setIsEditing(false);
        setSavedReportContext(null);

        // 检查是否有已保存的分析报告
        const loadSavedReport = async () => {
            if (!accountId || !dateRange.start || !dateRange.end) return;

            try {
                const token = localStorage.getItem('token');
                const params = new URLSearchParams({
                    accountId: String(accountId),
                    dateRangeStart: dateRange.start,
                    dateRangeEnd: dateRange.end,
                });
                const res = await fetch(`/api/analytics/saved-report?${params}`, {
                    headers: { 'Authorization': `Bearer ${token}` }
                });
                if (res.ok) {
                    const json = await res.json();
                    if (json.found) {
                        // 恢复已保存的分析
                        setAnalysis({
                            analysis: json.analysis,
                            aiGenerated: true,
                            model: json.model,
                            snapshotMeta: json.snapshotMeta,
                        });
                        setReportId(json.id);
                        setShareToken(json.shareToken);
                        setSavedReportContext({
                            createdAt: json.createdAt,
                            snapshotMeta: json.snapshotMeta,
                            staleness: json.staleness,
                        });
                    }
                }
            } catch (err) {
                console.error('Load saved report error:', err);
            }
        };

        loadSavedReport();
    }, [dateRange, accountId]);

    // Save report and get share link
    const handleSaveReport = async (): Promise<SaveReportResponse | null> => {
        if (!analysis || !accountId || !data) return null;
        setSaving(true);
        try {
            const token = localStorage.getItem('token');
            const res = await fetch('/api/analytics/save-report', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`
                },
                body: JSON.stringify({
                    accountId,
                    dateRangeStart: dateRange.start,
                    dateRangeEnd: dateRange.end,
                    // 优先使用后端生成分析时的快照数据，确保与 AI 文本中的数字一致
                    reportData: analysis.reportSnapshot || data,
                    snapshotMeta: analysis.snapshotMeta,
                    analysis: analysis.analysis,
                    model: analysis.model
                })
            });
            if (res.ok) {
                const json: SaveReportResponse = await res.json();
                setReportId(json.id);
                setShareToken(json.shareToken);
                await fetchHistoryReports();
                return json;
            }
        } catch (err) {
            console.error('Save report error:', err);
        } finally {
            setSaving(false);
        }
        return null;
    };

    // Copy share link
    const handleCopyShareLink = async () => {
        if (!shareToken) return;
        const shareUrl = `${window.location.origin}/share/${shareToken}`;
        try {
            await navigator.clipboard.writeText(shareUrl);
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
        } catch (err) {
            console.error('Copy failed:', err);
        }
    };

    // Start editing
    const handleStartEdit = () => {
        if (analysis) {
            setEditedContent(analysis.analysis);
            setIsEditing(true);
        }
    };

    // Save edited content
    const handleSaveEdit = async () => {
        let effectiveReportId = reportId;
        let effectiveShareToken = shareToken;

        if (!effectiveReportId) {
            const savedReport = await handleSaveReport();
            effectiveReportId = savedReport?.id ?? null;
            effectiveShareToken = savedReport?.shareToken ?? effectiveShareToken;
        }

        if (!effectiveReportId) return;

        setSaving(true);
        try {
            const token = localStorage.getItem('token');
            const res = await fetch(`/api/analytics/report/${effectiveReportId}`, {
                method: 'PUT',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`
                },
                body: JSON.stringify({
                    editedAnalysis: editedContent
                })
            });
            if (res.ok) {
                const updatedReport = await res.json();
                setAnalysis(prev => prev ? { ...prev, analysis: editedContent } : null);
                setReportId(effectiveReportId);
                if (effectiveShareToken) {
                    setShareToken(effectiveShareToken);
                }
                setHistoryReports(prev => prev.map(report =>
                    report.id === effectiveReportId
                        ? { ...report, analysis: editedContent, updatedAt: updatedReport.updatedAt }
                        : report
                ));
                await fetchHistoryReports();
                setIsEditing(false);
            }
        } catch (err) {
            console.error('Save edit error:', err);
        } finally {
            setSaving(false);
        }
    };

    // Cancel editing
    const handleCancelEdit = () => {
        setIsEditing(false);
        setEditedContent('');
    };

    // History Actions
    const handleDeleteHistory = async (id: number, e: React.MouseEvent) => {
        e.stopPropagation();
        if (!confirm('确定要删除这条报告记录吗？此操作无法撤销。')) return;

        setDeletingId(id);
        try {
            const token = localStorage.getItem('token');
            const res = await fetch(`/api/analytics/report/${id}`, {
                method: 'DELETE',
                headers: { 'Authorization': `Bearer ${token}` }
            });

            if (res.ok) {
                setHistoryReports(prev => prev.filter(r => r.id !== id));
                if (expandedReportId === id) setExpandedReportId(null);
            } else {
                alert('删除失败');
            }
        } catch (error) {
            console.error('Delete report error:', error);
            alert('删除出错');
        } finally {
            setDeletingId(null);
        }
    };

    const handleEditHistory = (report: HistoryReport, e: React.MouseEvent) => {
        e.stopPropagation();
        setEditingHistoryId(report.id);
        setHistoryEditedContent(report.analysis);
        // Ensure it is expanded
        setExpandedReportId(report.id);
    };

    const handleCancelEditHistory = () => {
        setEditingHistoryId(null);
        setHistoryEditedContent('');
    };

    const handleUseHistoryPeriod = (report: HistoryReport, e: React.MouseEvent) => {
        e.stopPropagation();
        setDateRange({
            start: report.dateRangeStart,
            end: report.dateRangeEnd,
        });
        setHistoryExpanded(false);
    };

    const handleSaveHistory = async (id: number) => {
        try {
            const token = localStorage.getItem('token');
            const res = await fetch(`/api/analytics/report/${id}`, {
                method: 'PUT',
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({ editedAnalysis: historyEditedContent })
            });

            if (res.ok) {
                const updatedReport = await res.json();

                // Update list
                setHistoryReports(prev => prev.map(r =>
                    r.id === id ? { ...r, analysis: historyEditedContent, updatedAt: updatedReport.updatedAt } : r
                ));

                if (reportId === id) {
                    setAnalysis(prev => prev ? { ...prev, analysis: historyEditedContent } : prev);
                }

                setEditingHistoryId(null);
                setHistoryEditedContent('');
            } else {
                alert('保存失败');
            }
        } catch (error) {
            console.error('Update report error:', error);
            alert('保存出错');
        }
    };

    const handleShareHistory = async (report: HistoryReport, e: React.MouseEvent) => {
        e.stopPropagation();

        // Use existing share logic, but simpler: just generate link
        // If it already has a token, use it. If not, we might need to generate one?
        // Actually the backend `GET /reports` returns shareToken. 
        // If shareToken is null, we might need to generate one. 
        // But currently generate-link is tied to creating a report or checking existing.
        // For simplicity, let's assume valid reports have tokens or we handle it later.
        // Wait, regular generation flow generates token.

        const token = report.shareToken;
        // Construct link
        if (token) {
            const link = `${window.location.origin}/share/${token}`;
            await navigator.clipboard.writeText(link);

            // Show a visual feedback - maybe reuse 'copied' state or a local one?
            // Since this is inside a list item, we might need a separate way to show "Copied!".
            // For now, let's just alert or use a temporary state if possible.
            alert('分享链接已复制到剪贴板');
        } else {
            alert('无法生成分享链接');
        }
    };

    const toggleHistoryItem = (id: number) => {
        if (editingHistoryId === id) return; // Prevent collapse while editing
        setExpandedReportId(prev => prev === id ? null : id);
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

    if (loading) {
        return (
            <div className="analytics-module">
                <div className="analytics-loading">
                    <Loader2 className="spinning" size={32} />
                    <span>加载数据中...</span>
                </div>
            </div>
        );
    }

    if (error) {
        return (
            <div className="analytics-module">
                <div className="analytics-error">
                    <span>{error}</span>
                    <button onClick={() => setDateRange(getDefaultDateRange)}>重试</button>
                </div>
            </div>
        );
    }

    if (!data) {
        return (
            <div className="analytics-module">
                <div className="analytics-empty">暂无数据</div>
            </div>
        );
    }

    const savedReportMessage = buildStalenessMessage(savedReportContext?.staleness);

    return (
        <div className="analytics-module">
            {/* Header */}
            <div className="analytics-header">
                <div className="header-left">
                    <h2>数据分析</h2>
                    <span className="account-badge">{data.accountLabel}</span>
                </div>
                <div className="header-center">
                    <DateRangePicker
                        startDate={dateRange.start}
                        endDate={dateRange.end}
                        onChange={(start, end) => setDateRange({ start, end })}
                        maxDate={formatDateISO(new Date())}
                    />
                </div>
                <div className="header-right">
                    <button
                        className="export-btn"
                        onClick={() => handleExport('excel')}
                        disabled={!!exporting}
                    >
                        {exporting === 'excel' ? <Loader2 className="spinning" size={14} /> : <FileSpreadsheet size={14} />}
                        <span>导出Excel</span>
                    </button>
                    <button
                        className="export-btn disabled-btn"
                        disabled={true}
                        title="PDF 导出功能开发中"
                    >
                        <FileText size={14} />
                        <span>导出PDF</span>
                    </button>
                </div>
            </div>

            {/* === KPI Overview === */}
            <section className="analytics-section">
                <div className="section-header-with-action">
                    <div className="analytics-section-heading">
                        <h3 className="section-title">
                            周度数据概览
                            <span className="ai-hint">({getDateRangeLabel()})</span>
                        </h3>
                    </div>
                </div>

                <div className="kpi-grid-container">
                    {/* 本周邮件量卡片 */}
                    <div className="kpi-card-item primary data-card analytics-kpi-card analytics-kpi-card-featured">
                        <div className="analytics-kpi-card-head">
                            <div className="kpi-label">本周邮件总量</div>
                            <span className="analytics-kpi-chip analytics-kpi-chip-neutral">核心指标</span>
                        </div>
                        <div className="kpi-value-group">
                            <span className="kpi-value">{data?.summary.current.total || 0}</span>
                            {data?.summary.changeRate && (
                                <span className={`kpi-trend ${parseTrend(data.summary.changeRate)}`}>
                                    <TrendIcon trend={parseTrend(data.summary.changeRate)} />
                                    {data.summary.changeRate}
                                </span>
                            )}
                        </div>
                        <div className="analytics-kpi-support-row">
                            <div className="analytics-kpi-support-item">
                                <span className="analytics-kpi-support-label">回复完结</span>
                                <span className="analytics-kpi-support-value success">{data?.summary.current.handlingStatus.replied_closed || 0}</span>
                            </div>
                            <div className="analytics-kpi-support-item">
                                <span className="analytics-kpi-support-label">持续跟进</span>
                                <span className="analytics-kpi-support-value accent">{data?.summary.current.handlingStatus.replied_followup || 0}</span>
                            </div>
                            <div className="analytics-kpi-support-item">
                                <span className="analytics-kpi-support-label">当前挂起</span>
                                <span className="analytics-kpi-support-value danger">{data?.summary.current.handlingStatus.on_hold || 0}</span>
                            </div>
                        </div>
                    </div>

                    {/* 独立发件人统计卡片 */}
                    <div className="kpi-card-item secondary data-card analytics-kpi-card">
                        <div className="analytics-kpi-card-head">
                            <div className="kpi-label">用户维度概览</div>
                            <span className="analytics-kpi-chip analytics-kpi-chip-blue">去重视角</span>
                        </div>
                        <div className="kpi-value-group">
                            <span className="kpi-value">{data?.senderStats?.currentUnique || 0}</span>
                            {data?.senderStats?.changeRate && (
                                <span className={`kpi-trend ${parseTrend(data.senderStats.changeRate)}`}>
                                    <TrendIcon trend={parseTrend(data.senderStats.changeRate)} />
                                    {data.senderStats.changeRate}
                                </span>
                            )}
                        </div>
                        <div className="analytics-kpi-support-row">
                            <div className="analytics-kpi-support-item">
                                <span className="analytics-kpi-support-label">新发件人</span>
                                <span className="analytics-kpi-support-value info">{data?.senderStats?.newSenders || 0} 人</span>
                            </div>
                            <div className="analytics-kpi-support-item">
                                <span className="analytics-kpi-support-label">复发用户</span>
                                <span className="analytics-kpi-support-value accent">{data?.senderStats?.repeatSenders || 0} 人</span>
                            </div>
                            <div className="analytics-kpi-support-item">
                                <span className="analytics-kpi-support-label">上周发件人</span>
                                <span className="analytics-kpi-support-value muted">{data?.senderStats?.previousUnique || 0} 人</span>
                            </div>
                        </div>
                    </div>

                    {/* 日均及峰值卡片 */}
                    <div className="kpi-card-item tertiary data-card analytics-kpi-card">
                        <div className="analytics-kpi-card-head">
                            <div className="kpi-label">节奏与峰值</div>
                            <span className="analytics-kpi-chip analytics-kpi-chip-green">流量波动</span>
                        </div>
                        <div className="kpi-item-row analytics-kpi-stack">
                            <div className="analytics-kpi-inline-header">
                                <span className="analytics-kpi-support-label">日均进线量</span>
                                <span className="analytics-kpi-support-label">峰值日</span>
                            </div>
                            <div className="kpi-value-group analytics-kpi-stack-values">
                                <span className="kpi-value analytics-kpi-compact-value">{averageDailyEmails}</span>
                                <div className="analytics-kpi-peak">
                                    <span className="analytics-kpi-peak-value">
                                        {peakTrendPoint ? `${peakTrendPoint.count} 封` : '--'}
                                    </span>
                                    <span className="analytics-kpi-peak-label">
                                        {peakTrendPoint
                                            ? new Date(peakTrendPoint.date).toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' })
                                            : '--'}
                                    </span>
                                </div>
                            </div>
                        </div>
                        <div className="analytics-kpi-meter">
                            <div className="analytics-kpi-meter-header">
                                <span className="analytics-kpi-support-label">排队 / 等待核实</span>
                                <span className="analytics-kpi-meter-value">{data?.summary.current.handlingStatus.pending_verification || 0}</span>
                            </div>
                            <div className="analytics-kpi-meter-track">
                                <div
                                    className="analytics-kpi-meter-fill"
                                    style={{
                                        width: `${Math.min(100, ((data?.summary.current.handlingStatus.pending_verification || 0) / Math.max(1, data?.summary.current.total || 1)) * 100)}%`,
                                    }}
                                />
                            </div>
                        </div>
                    </div>
                </div>
            </section>

            {/* === Trend Chart Section === */}
            {data && data.dailyTrend.length > 0 && (
                <section className="analytics-section">
                    <div className="analytics-section-heading analytics-chart-header">
                        <div>
                            <h3 className="section-title">数量趋势对比 <span className="ai-hint">(本时间段 vs 前一时间段)</span></h3>
                        </div>
                        <div className="analytics-chart-meta">
                            <div className="analytics-chart-meta-item">
                                <span className="analytics-chart-meta-label">峰值</span>
                                <strong>{peakTrendPoint ? `${peakTrendPoint.count} 封` : '--'}</strong>
                            </div>
                            <div className="analytics-chart-meta-item">
                                <span className="analytics-chart-meta-label">峰值日期</span>
                                <strong>{peakTrendPoint ? peakTrendPoint.dateShort : '--'}</strong>
                            </div>
                            <div className="analytics-chart-meta-item">
                                <span className="analytics-chart-meta-label">日均</span>
                                <strong>{averageDailyEmails} 封</strong>
                            </div>
                        </div>
                    </div>
                    <div className="chart-panel chart-panel-seamless analytics-chart-shell" style={{ height: 320 }}>
                        <ResponsiveContainer width="100%" height="100%">
                            <BarChart data={data.dailyTrend} margin={{ top: 24, right: 18, left: 0, bottom: 8 }} barSize={20} barCategoryGap="26%">
                                <CartesianGrid strokeDasharray="2 10" vertical={false} stroke="var(--border-subtle)" />
                                <XAxis
                                    dataKey="dateShort"
                                    stroke="var(--text-muted)"
                                    fontSize={12}
                                    tickLine={false}
                                    axisLine={false}
                                    dy={12}
                                />
                                <YAxis
                                    stroke="var(--text-muted)"
                                    fontSize={12}
                                    tickLine={false}
                                    axisLine={false}
                                    allowDecimals={false}
                                />
                                <Tooltip cursor={{ fill: 'rgba(255,255,255,0.03)' }} content={<TrendChartTooltip />} />
                                <Bar
                                    dataKey="count"
                                    radius={[8, 8, 2, 2]}
                                >
                                    {data.dailyTrend.map((entry, index) => (
                                        <Cell
                                            key={`trend-cell-${entry.date}-${index}`}
                                            fill={entry.date === peakTrendPoint?.date ? 'var(--accent-gold)' : 'var(--border-strong)'}
                                        />
                                    ))}
                                </Bar>
                            </BarChart>
                        </ResponsiveContainer>
                    </div>
                </section>
            )}

            {/* Module 2: Category Statistics */}
            <section className="analytics-section">
                <div className="analytics-section-heading analytics-table-heading">
                    <div>
                        <h3 className="section-title">邮件问题类型统计</h3>
                    </div>
                    <div className="analytics-table-caption">按本周邮件量排序，子行展示去重口径与专项统计</div>
                </div>
                <div className="modern-table-wrapper analytics-table-shell">
                    <table className="modern-table">
                        <thead>
                            <tr>
                                <th style={{ width: '35%' }}>问题类型</th>
                                <th style={{ width: '35%' }}>占比</th>
                                <th style={{ width: '10%' }} className="text-right">本周</th>
                                <th style={{ width: '10%' }} className="text-right">上周</th>
                                <th style={{ width: '10%' }} className="text-right">变化</th>
                            </tr>
                        </thead>
                        <tbody>
                            {data.categoryStats.map((cat, idx) => {
                                const trend = parseTrend(cat.changeRate);
                                const total = data.summary.current.total || 1;
                                const percent = Math.round((cat.current / total) * 100);

                                return (
                                    <React.Fragment key={idx}>
                                        <tr>
                                            <td>{cat.displayName}</td>
                                            <td>
                                                <div className="progress-cell-content">
                                                    <div className="progress-bar-bg">
                                                        <div
                                                            className="progress-bar-fill"
                                                            style={{ width: `${Math.min(percent, 100)}%` }}
                                                        />
                                                    </div>
                                                    <span className="progress-text">{percent}%</span>
                                                </div>
                                            </td>
                                            <td className="number">{cat.current}</td>
                                            <td className="number" style={{ color: 'var(--text-muted)' }}>{cat.previous}</td>
                                            <td>
                                                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                                                    <div className={`kpi-trend ${trend}`} style={{ width: 'fit-content' }}>
                                                        <TrendIcon trend={trend} />
                                                        <span>{cat.changeRate}</span>
                                                    </div>
                                                </div>
                                            </td>
                                        </tr>
                                        {shouldShowDedupeStats(cat.dedupeStats) && (() => {
                                            const dedupe = cat.dedupeStats!;
                                            return (
                                            <tr className="retention-stats-row dedupe-stats-row">
                                                <td colSpan={5}>
                                                    <div className="analytics-dedupe-note">
                                                        <div className="analytics-dedupe-note-head">
                                                            <span className="analytics-dedupe-note-kicker">去重口径</span>
                                                            <div className="analytics-dedupe-note-summary">
                                                                本周 <strong>{dedupe.currentUniqueSenders}</strong> 位用户贡献 <strong>{cat.current}</strong> 封邮件，
                                                                其中 <strong>{dedupe.currentRepeatSenderCount}</strong> 位用户重复跟进，
                                                                额外产生 <strong>{dedupe.currentExtraRepeatEmails}</strong> 封重复邮件。
                                                            </div>
                                                        </div>
                                                        <div className="analytics-dedupe-note-metrics">
                                                            <span className="analytics-dedupe-pill">
                                                                去重用户 <strong>{dedupe.currentUniqueSenders}</strong> 人
                                                            </span>
                                                            <span className="analytics-dedupe-pill">
                                                                重复来信 <strong>{dedupe.currentRepeatSenderCount}</strong> 人
                                                            </span>
                                                            <span className="analytics-dedupe-pill">
                                                                额外重复 <strong>{dedupe.currentExtraRepeatEmails}</strong> 封
                                                            </span>
                                                        </div>
                                                        <div className="analytics-dedupe-note-foot">
                                                            上周去重 <strong>{dedupe.previousUniqueSenders}</strong> 人；
                                                            本周有 <strong>{dedupe.currentEmailsFromRepeatSenders}</strong> 封邮件来自重复来信用户。
                                                        </div>
                                                    </div>
                                                </td>
                                            </tr>
                                            );
                                        })()}
                                        {/* 退款挽留率子行 */}
                                        {cat.retentionStats && (
                                            <tr className="retention-stats-row">
                                                <td colSpan={5}>
                                                    <div className="retention-stats-content">
                                                        <div className="retention-main">
                                                            <Activity size={16} className="retention-icon-svg" />
                                                            <span className="retention-label">挽留率</span>
                                                            <span className={`retention-rate-badge ${parseFloat(cat.retentionStats.retentionRate) >= 70 ? 'good' : parseFloat(cat.retentionStats.retentionRate) >= 50 ? 'normal' : 'poor'}`}>
                                                                {cat.retentionStats.retentionRate}
                                                            </span>
                                                        </div>
                                                        <div className="retention-divider"></div>
                                                        <div className="retention-stats-group">
                                                            <span className="retention-stat success">
                                                                <CheckCircle2 size={14} />
                                                                成功 <strong>{cat.retentionStats.retainedUsers}</strong> 人
                                                            </span>
                                                            <span className="retention-stat fail">
                                                                <XCircle size={14} />
                                                                失败 <strong>{cat.retentionStats.lostUsers}</strong> 人
                                                            </span>
                                                            <span className="retention-stat excluded" title="首封邮件即表示争议退款的用户，不计入挽留率计算">
                                                                <Ban size={14} />
                                                                排除 <strong>{cat.retentionStats.directDisputeUsers}</strong> 人
                                                            </span>
                                                        </div>
                                                        <div className="retention-divider"></div>
                                                        <div className="retention-summary">
                                                            <span className="summary-label">
                                                                <Scale size={14} style={{ marginRight: 4, display: 'inline-block', verticalAlign: 'text-bottom' }} />
                                                                统计口径
                                                            </span>
                                                            <span className="summary-value">
                                                                <strong>{cat.retentionStats.totalUsers}</strong> 用户 / <strong>{cat.current}</strong> 封邮件
                                                            </span>
                                                        </div>
                                                    </div>
                                                </td>
                                            </tr>
                                        )}
                                    </React.Fragment>
                                );
                            })}
                            {data.categoryStats.length === 0 && (
                                <tr>
                                    <td colSpan={5} className="empty-row" style={{ textAlign: 'center', padding: '32px', color: 'var(--text-muted)' }}>暂无分类数据</td>
                                </tr>
                            )}
                        </tbody>
                    </table>
                </div>
            </section>

            {/* Module 4: AI Analysis */}
            <section className="analytics-section">
                <div className="section-header-with-action">
                    <div className="analytics-section-heading analytics-report-heading">
                        <div>
                            <h3 className="section-title">邮件问题分析</h3>
                        </div>
                    </div>
                    <div className="section-actions">
                        <div className="analytics-model-toolbar">
                            <div className="custom-dropdown-container" ref={modelDropdownRef}>
                                <button
                                    className={`custom-select-trigger ${modelDropdownOpen ? 'active' : ''}`}
                                    onClick={() => !analysisLoading && setModelDropdownOpen(!modelDropdownOpen)}
                                    disabled={analysisLoading}
                                    title="选择 AI 分析模型"
                                >
                                    <Sparkles size={14} style={{ color: 'var(--accent-gold)' }} />
                                    <span className="custom-select-label">
                                        {selectedModelKey ? selectedModelKey.split(':')[1] : '选择模型'}
                                    </span>
                                    <ChevronDown size={14} className={`chevron ${modelDropdownOpen ? 'rotated' : ''}`} />
                                </button>

                                {modelDropdownOpen && (
                                    <div className="custom-dropdown-menu">
                                        <div className="custom-dropdown-list">
                                            {availableModels.map(p => (
                                                <div key={p.id}>
                                                    <div className="custom-dropdown-header" style={{ margin: '0 -4px 4px -4px' }}>{p.name}</div>
                                                    {p.models.map(m => {
                                                        const val = `${p.id}:${m}`;
                                                        return (
                                                            <button
                                                                key={val}
                                                                className={`custom-dropdown-item ${selectedModelKey === val ? 'selected' : ''}`}
                                                                onClick={() => {
                                                                    setSelectedModelKey(val);
                                                                    setModelDropdownOpen(false);
                                                                }}
                                                            >
                                                                <span>{m}</span>
                                                                {selectedModelKey === val && <Check size={14} className="custom-check-icon" />}
                                                            </button>
                                                        );
                                                    })}
                                                </div>
                                            ))}
                                        </div>
                                    </div>
                                )}
                            </div>

                            <button
                                className="action-btn prompt-btn analytics-inline-prompt-btn"
                                onClick={handleOpenPromptEditor}
                                disabled={analysisLoading}
                                title={isCustomPrompt ? "编辑自定义提示词" : "自定义提示词"}
                            >
                                <Settings size={14} />
                                {isCustomPrompt && <span className="custom-badge">自定义</span>}
                            </button>
                        </div>

                        {/* 分析后的操作按钮 */}
                        {analysis && !analysisLoading && !isEditing && (
                            <>
                                <button
                                    className="action-btn edit-btn"
                                    onClick={handleStartEdit}
                                    title="编辑内容"
                                >
                                    <Edit3 size={14} />
                                    <span>编辑</span>
                                </button>
                                {shareToken ? (
                                    <button
                                        className={`action-btn share-btn ${copied ? 'copied' : ''}`}
                                        onClick={handleCopyShareLink}
                                        title="复制分享链接"
                                    >
                                        {copied ? <Check size={14} /> : <Copy size={14} />}
                                        <span>{copied ? '已复制' : '复制链接'}</span>
                                    </button>
                                ) : (
                                    <button
                                        className="action-btn share-btn"
                                        onClick={handleSaveReport}
                                        disabled={saving}
                                        title="生成分享链接"
                                    >
                                        {saving ? <Loader2 className="spinning" size={14} /> : <Link2 size={14} />}
                                        <span>{saving ? '保存中...' : '分享链接'}</span>
                                    </button>
                                )}
                            </>
                        )}
                        {/* 编辑模式的按钮 */}
                        {isEditing && (
                            <>
                                <button
                                    className="action-btn save-btn"
                                    onClick={handleSaveEdit}
                                    disabled={saving}
                                >
                                    {saving ? <Loader2 className="spinning" size={14} /> : <Save size={14} />}
                                    <span>{saving ? '保存中...' : '保存'}</span>
                                </button>
                                <button
                                    className="action-btn cancel-btn"
                                    onClick={handleCancelEdit}
                                >
                                    <X size={14} />
                                    <span>取消</span>
                                </button>
                            </>
                        )}
                        {/* 生成分析按钮 */}
                        <button
                            className="generate-analysis-btn"
                            onClick={handleGenerateAnalysis}
                            disabled={analysisLoading}
                        >
                            {analysisLoading ? (
                                <>
                                    <Loader2 className="spinning" size={14} />
                                    <span>生成中...</span>
                                </>
                            ) : analysis ? (
                                <>
                                    <RefreshCw size={14} />
                                    <span>重新生成</span>
                                </>
                            ) : (
                                <>
                                    <Sparkles size={14} />
                                    <span>生成分析</span>
                                </>
                            )}
                        </button>
                    </div>
                </div>
                {savedReportContext && (
                    <div className={`report-staleness-banner ${savedReportContext.staleness?.isStale ? 'stale' : 'fresh'}`}>
                        <div className="report-staleness-banner-icon">
                            {savedReportContext.staleness?.isStale ? <AlertTriangle size={16} /> : <Clock3 size={16} />}
                        </div>
                        <div className="report-staleness-banner-content">
                            <div className="report-staleness-banner-title">
                                已加载历史快照报告，生成时间 {formatDateTime(savedReportContext.createdAt)}
                            </div>
                            <div className="report-staleness-banner-text">
                                上方统计卡展示当前实时数据，下面的报告正文展示保存时的历史快照。
                                {savedReportMessage ? ` ${savedReportMessage}` : ''}
                            </div>
                        </div>
                    </div>
                )}
                <div className="analysis-content-wrapper">
                    {!analysis && !analysisLoading && (
                        <div className="analysis-placeholder">
                            <Sparkles size={24} />
                            <p>点击「生成分析」按钮，自动分析问题类型趋势和细分</p>
                            <p className="analysis-hint">数量超过10条的问题类型将进行子类型细分</p>
                        </div>
                    )}
                    {analysisLoading && (
                        <div className="analysis-loading">
                            <Loader2 className="spinning" size={24} />
                            <span>AI 正在分析数据，请稍候...</span>
                        </div>
                    )}
                    {analysis && !analysisLoading && (
                        <div className={`analysis-result ${isEditing ? 'editing' : ''}`}>
                            {analysis.error && (
                                <div className="analysis-error-banner">
                                    {analysis.error}
                                </div>
                            )}

                            {/* 内容展示/编辑区域 */}
                            {isEditing ? (
                                <textarea
                                    className="analysis-editor analysis-editor-main"
                                    value={editedContent}
                                    onChange={(e) => setEditedContent(e.target.value)}
                                    placeholder="请输入Markdown格式的分析内容..."
                                />
                            ) : (
                                <div
                                    className="analysis-markdown"
                                    dangerouslySetInnerHTML={{ __html: renderMarkdown(analysis.analysis) }}
                                />
                            )}
                        </div>
                    )}
                </div>
            </section>

            {/* History Reports Section */}
            <section className="analytics-section history-section">
                <div
                    className="section-header-with-action history-header"
                    onClick={() => setHistoryExpanded(!historyExpanded)}
                >
                    <div className="analytics-section-heading analytics-history-heading">
                        <div className="section-title">
                            <History size={18} />
                            <span>历史记录</span>
                            {historyReports.length > 0 && <span className="history-count">({historyReports.length})</span>}
                        </div>
                    </div>
                    {historyExpanded ? <ChevronDown size={20} className="text-muted" /> : <ChevronRight size={20} className="text-muted" />}
                </div>

                {
                    historyExpanded && (
                        <div className="history-list">
                            {historyReports.length === 0 ? (
                                <div className="history-empty">暂无历史报告</div>
                            ) : (
                                historyReports.map(report => (
                                    <div key={report.id} className={`history-item ${expandedReportId === report.id ? 'expanded' : ''}`}>
                                        <div className="history-item-header" onClick={() => toggleHistoryItem(report.id)}>
                                            <div className="history-item-left">
                                                {expandedReportId === report.id ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                                                <span className="history-date">
                                                    {report.dateRangeStart} 至 {report.dateRangeEnd}
                                                </span>
                                                <span className="history-meta">
                                                    vs {(() => {
                                                        const compare = getComparePeriod(report.dateRangeStart, report.dateRangeEnd);
                                                        return `${compare.start} 至 ${compare.end}`;
                                                    })()}
                                                    &nbsp; {new Date(report.createdAt).toLocaleString('zh-CN', { hour12: false })}
                                                </span>
                                                <span className={`history-status-badge ${report.staleness?.isStale ? 'stale' : 'fresh'}`}>
                                                    {report.staleness?.isStale ? '快照已过期' : '历史快照'}
                                                </span>
                                            </div>
                                            <div className="history-item-right">
                                                {expandedReportId === report.id && (
                                                    <button
                                                        className="action-btn share-btn"
                                                        onClick={(e) => handleShareHistory(report, e)}
                                                        title="生成分享链接"
                                                    >
                                                        <Link2 size={14} />
                                                        <span>生成分享链接</span>
                                                    </button>
                                                )}
                                            </div>
                                        </div>

                                        {expandedReportId === report.id && (
                                            <div className="history-item-content">
                                                <div className="history-author">作者: {report.accountLabel} (Model: {report.model})</div>
                                                <div className={`report-staleness-banner compact ${report.staleness?.isStale ? 'stale' : 'fresh'}`}>
                                                    <div className="report-staleness-banner-icon">
                                                        {report.staleness?.isStale ? <AlertTriangle size={16} /> : <Clock3 size={16} />}
                                                    </div>
                                                    <div className="report-staleness-banner-content">
                                                        <div className="report-staleness-banner-title">
                                                            这是 {formatDateTime(report.createdAt)} 生成的历史快照
                                                        </div>
                                                        <div className="report-staleness-banner-text">
                                                            {buildStalenessMessage(report.staleness)}
                                                        </div>
                                                    </div>
                                                </div>

                                                {editingHistoryId === report.id ? (
                                                    <div className="analysis-editor-wrapper">
                                                        <textarea
                                                            className="analysis-editor analysis-editor-history"
                                                            value={historyEditedContent}
                                                            onChange={(e) => setHistoryEditedContent(e.target.value)}
                                                        />
                                                        <div className="editor-actions">
                                                            <button
                                                                className="action-btn cancel-btn"
                                                                onClick={handleCancelEditHistory}
                                                            >
                                                                <X size={14} /> 取消
                                                            </button>
                                                            <button
                                                                className="action-btn save-btn"
                                                                onClick={() => handleSaveHistory(report.id)}
                                                            >
                                                                <Save size={14} /> 保存
                                                            </button>
                                                        </div>
                                                    </div>
                                                ) : (
                                                    <div className="history-markdown-container">
                                                        <div
                                                            className="analysis-markdown"
                                                            dangerouslySetInnerHTML={{ __html: renderMarkdown(report.analysis) }}
                                                        />
                                                        <div className="history-actions-footer">
                                                            <button
                                                                className="action-btn prompt-btn"
                                                                onClick={(e) => handleUseHistoryPeriod(report, e)}
                                                            >
                                                                <RefreshCw size={14} /> 切换到此周期
                                                            </button>
                                                            <button
                                                                className="action-btn edit-btn"
                                                                onClick={(e) => handleEditHistory(report, e)}
                                                            >
                                                                <Edit3 size={14} /> 编辑
                                                            </button>
                                                            <button
                                                                className="action-btn cancel-btn"
                                                                onClick={(e) => handleDeleteHistory(report.id, e)}
                                                                disabled={deletingId === report.id}
                                                            >
                                                                {deletingId === report.id ? <Loader2 size={14} className="spinning" /> : <Trash2 size={14} />}
                                                                删除
                                                            </button>
                                                        </div>
                                                    </div>
                                                )}
                                            </div>
                                        )}
                                    </div>
                                ))
                            )}
                        </div>
                    )
                }
            </section>

            {/* Footer */}
            <div className="analytics-footer">
                <div className="footer-content">
                    {analysis && (
                        <div className="footer-model">
                            {analysis.aiGenerated && analysis.model ? (
                                <span>模型: {analysis.model}</span>
                            ) : (
                                !analysis.aiGenerated && <span>基础统计版本</span>
                            )}
                        </div>
                    )}
                    <span className="generated-at">生成时间: {new Date(data.generatedAt).toLocaleString('zh-CN')}</span>
                </div>
            </div>

            {/* Prompt Editor Modal */}
            {promptEditorOpen && (
                <div className="modal-overlay" onClick={() => setPromptEditorOpen(false)}>
                    <div className="modal-content prompt-editor-modal" onClick={e => e.stopPropagation()}>
                        <div className="modal-header">
                            <h3>编辑提示词模板</h3>
                            <button className="modal-close" onClick={() => setPromptEditorOpen(false)}>
                                <X size={20} />
                            </button>
                        </div>
                        <div className="modal-body">
                            <div className="prompt-editor-hint">
                                <p>可用变量（将在生成时自动替换）：</p>
                                <code>${'${accountLabel}'}</code>
                                <code>${'${periodLabel}'}</code>
                                <code>${'${currentTotal}'}</code>
                                <code>${'${previousTotal}'}</code>
                                <code>${'${changeRateStr}'}</code>
                                <code>${'${categoryStatsSummary}'}</code>
                                <code>${'${emailContentText}'}</code>
                            </div>
                            <textarea
                                className="prompt-editor-textarea"
                                value={customPrompt}
                                onChange={(e) => setCustomPrompt(e.target.value)}
                                placeholder="请输入自定义提示词..."
                                rows={20}
                            />
                        </div>
                        <div className="modal-footer">
                            <button
                                className="action-btn cancel-btn"
                                onClick={handleResetPrompt}
                                title="恢复为系统默认提示词"
                            >
                                <RefreshCw size={14} />
                                <span>恢复默认</span>
                            </button>
                            <div className="modal-footer-right">
                                <button
                                    className="action-btn cancel-btn"
                                    onClick={() => setPromptEditorOpen(false)}
                                >
                                    <X size={14} />
                                    <span>取消</span>
                                </button>
                                <button
                                    className="action-btn save-btn"
                                    onClick={handleSavePrompt}
                                    disabled={promptSaving}
                                >
                                    {promptSaving ? <Loader2 className="spinning" size={14} /> : <Save size={14} />}
                                    <span>{promptSaving ? '保存中...' : '保存'}</span>
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
