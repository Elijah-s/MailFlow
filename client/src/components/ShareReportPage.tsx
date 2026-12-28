import { useState, useEffect, useMemo } from 'react';
import { AlertTriangle, Clock3, Loader2 } from 'lucide-react';
import { DataPageTop, Hero, SectionLabel } from './dataPage/DataPage';
import CategoryStatsTable, { type OverallDedupe } from './dataPage/CategoryStatsTable';
import { formatCount, formatShare } from './dataPage/format';
import './dataPage/ReportMarkdown.css';
import { marked } from 'marked';
import { sanitizeAnalysisMarkdownHtml } from '../utils/sanitizeHtml';
import './ShareReportPage.css';

interface ReportData {
    id: number;
    accountLabel: string;
    dateRangeStart: string;
    dateRangeEnd: string;
    snapshotMeta?: {
        generatedAt: string | null;
        baseline: {
            currentTotal: number | null;
            previousTotal: number | null;
        };
    } | null;
    staleness?: {
        isStale: boolean;
        snapshotGeneratedAt: string | null;
        snapshotCurrentTotal: number | null;
        snapshotPreviousTotal: number | null;
        liveCurrentTotal: number | null;
        livePreviousTotal: number | null;
        deltaCurrent: number | null;
        deltaPrevious: number | null;
        lastDataChangeAt: string | null;
    } | null;
    reportData: {
        dailyTrend?: { date: string; count: number }[];
        categoryStats?: {
            category: string;
            displayName: string;
            current: number;
            previous: number;
            change?: string;
            changeRate?: string;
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
        }[];
        overallDedupe?: OverallDedupe | null;
        kpi?: { totalEmails: number; change: string; avgDaily: number; peakDay: string };
        currentTotal?: number;
        previousTotal?: number;
        changeRate?: string;
    } | null;
    analysis: string;
    model: string;
    shareExpiresAt?: string | null;
    createdAt: string;
    updatedAt: string;
}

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

export default function ShareReportPage() {
    const [report, setReport] = useState<ReportData | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [theme] = useState<'light'>('light'); // 分享页面固定使用白金主题

    // 从URL获取token
    const getTokenFromUrl = () => {
        const path = window.location.pathname;
        const match = path.match(/\/share\/([A-Za-z0-9_-]+)/);
        return match ? match[1] : null;
    };

    // 分享页面固定使用 light 主题，不允许切换

    // 初始化主题
    useEffect(() => {
        document.documentElement.setAttribute('data-theme', theme);
    }, [theme]);

    // 获取报告数据
    useEffect(() => {
        const controller = new AbortController();

        const fetchReport = async () => {
            const shareToken = getTokenFromUrl();
            if (!shareToken) {
                setError('无效的分享链接');
                setLoading(false);
                return;
            }

            try {
                const authToken = localStorage.getItem('token');
                const headers: Record<string, string> = {};
                if (authToken) {
                    headers['Authorization'] = `Bearer ${authToken}`;
                }

                const res = await fetch(`/api/analytics/share/${shareToken}`, {
                    headers,
                    signal: controller.signal,
                });
                if (controller.signal.aborted) return;

                if (!res.ok) {
                    let errorCode: string | null = null;
                    try {
                        const errBody = await res.json();
                        if (errBody && typeof errBody.code === 'string') {
                            errorCode = errBody.code;
                        }
                    } catch {
                        // ignore parse error
                    }
                    if (res.status === 401 || errorCode === 'AUTH_REQUIRED') {
                        setError('登录已过期，请重新登录后再打开此链接');
                    } else if (res.status === 403) {
                        if (errorCode === 'ANALYTICS_ACCOUNT_SCOPE_DENIED') {
                            setError('您没有该业务线邮箱的报表查看权限，请联系管理员授权');
                        } else if (errorCode === 'AUTH_PERMISSION_DENIED') {
                            setError('您没有数据分析报表查看权限，请联系管理员授权');
                        } else {
                            setError('您没有查看此报告的权限，请联系管理员确认授权');
                        }
                    } else if (res.status === 404 || errorCode === 'SHARE_LINK_UNAVAILABLE') {
                        setError('该分享链接不存在、已过期、已被撤销，或您无权查看该业务线报表。如需继续查看，请登录系统在「数据分析 → 历史报告」中核对，或联系管理员确认权限/重新生成分享链接。');
                    } else {
                        setError('获取报告失败');
                    }
                    setLoading(false);
                    return;
                }
                const data = await res.json();
                if (!controller.signal.aborted) {
                    setReport(data);
                }
            } catch (err) {
                if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) return;
                console.error('Fetch report error:', err);
                setError('网络错误，请稍后重试');
            } finally {
                if (!controller.signal.aborted) {
                    setLoading(false);
                }
            }
        };

        void fetchReport();
        return () => { controller.abort(); };
    }, []);

    // The model sometimes opens with "基于您提供的……"; the report body starts at its first heading.
    const analysis = useMemo(
        () => (report?.analysis ? report.analysis.replace(/^基于您提供的[^\n]*\n+/, '') : ''),
        [report?.analysis],
    );
    const analysisHtml = useMemo(() => (analysis ? renderMarkdown(analysis) : ''), [analysis]);

    const formatDate = (dateStr: string) => dateStr.slice(0, 10).replaceAll('-', '/');

    if (loading) return <div className="sr-page"><div className="dp sr"><p className="dp-empty"><Loader2 size={14} className="spinning" /> 加载中…</p></div></div>;
    if (error) return <div className="sr-page"><div className="dp sr"><DataPageTop title="无法打开报告" /><p className="sr-error">{error}</p></div></div>;
    if (!report) return null;

    const reportData = report.reportData;
    const categoryStats = reportData?.categoryStats || [];
    const current = reportData?.currentTotal ?? report.snapshotMeta?.baseline?.currentTotal ?? reportData?.kpi?.totalEmails ?? null;
    const previous = reportData?.previousTotal ?? report.snapshotMeta?.baseline?.previousTotal ?? null;
    const changeRate = reportData?.changeRate || reportData?.kpi?.change || '';
    const changeNumber = parseFloat(String(changeRate).replace(/[^-0-9.]/g, ''));
    const stale = report.staleness?.isStale;

    return <div className="sr-page"><article className="dp sr">
        <DataPageTop title={`${report.accountLabel} 周度问题分析报告`} meta={`${formatDate(report.dateRangeStart)} – ${formatDate(report.dateRangeEnd)}`} />

        {current !== null && <Hero value={formatCount(current)} unit="封来信">
            {previous !== null && <>上一周期 <b>{formatCount(previous)}</b> 封</>}
            {changeRate && <>，变化 <b className={changeNumber > 0 ? 'is-up' : changeNumber < 0 ? 'is-down' : undefined}>{changeRate}</b></>}
            {previous !== null || changeRate ? '。' : ''}
            {categoryStats[0] && <>来信最多的是 <b>{categoryStats[0].displayName || categoryStats[0].category}</b>（{formatCount(categoryStats[0].current)} 封，占 {formatShare(categoryStats[0].current, current || 0)}）。</>}
        </Hero>}

        <p className={`sr-note ${stale ? 'is-stale' : ''}`}>
            {stale ? <AlertTriangle size={14} /> : <Clock3 size={14} />}
            <span>这是 {formatDateTime(report.snapshotMeta?.generatedAt || report.createdAt)} 保存的快照。
                {stale
                    ? ` 之后数据有变化：本期快照 ${report.staleness?.snapshotCurrentTotal ?? '-'} 封，现在 ${report.staleness?.liveCurrentTotal ?? '-'} 封；对比期快照 ${report.staleness?.snapshotPreviousTotal ?? '-'} 封，现在 ${report.staleness?.livePreviousTotal ?? '-'} 封。${report.staleness?.lastDataChangeAt ? `最后一次变化在 ${formatDateTime(report.staleness.lastDataChangeAt)}。` : ''}`
                    : ' 与当前实时统计一致。'}</span>
        </p>

        {categoryStats.length > 0 && <section className="dp-section sr-block">
            <SectionLabel title="问题类型" meta="按本期来信量排序，人数按发件人去重" />
            <CategoryStatsTable
                rows={categoryStats}
                total={{
                    current: current ?? 0,
                    previous: previous ?? 0,
                    changeRate,
                    overall: reportData?.overallDedupe,
                }}
                limit={10}
            />
        </section>}

        {analysisHtml && <section className="dp-section sr-block sr-report">
            <div className="analysis-markdown" dangerouslySetInnerHTML={{ __html: analysisHtml }} />
        </section>}

        <p className="sr-footer">
            生成于 {new Date(report.createdAt).toLocaleString('zh-CN')}
            {report.shareExpiresAt ? ` · 分享有效期至 ${formatDateTime(report.shareExpiresAt)}` : ''}
        </p>
    </article></div>;
}
