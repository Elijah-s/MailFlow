import React, { useState, useEffect } from 'react';
import { Loader2, Calendar, BarChart3, FileText, Activity, CheckCircle2, XCircle, Ban, Scale } from 'lucide-react';
import DOMPurify from 'dompurify';
import { marked } from 'marked';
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
        kpi?: { totalEmails: number; change: string; avgDaily: number; peakDay: string };
        currentTotal?: number;
        previousTotal?: number;
        changeRate?: string;
    } | null;
    analysis: string;
    model: string;
    createdAt: string;
    updatedAt: string;
}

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

export default function ShareReportPage() {
    const [report, setReport] = useState<ReportData | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [theme] = useState<'light'>('light'); // 分享页面固定使用白金主题

    // 从URL获取token
    const getTokenFromUrl = () => {
        const path = window.location.pathname;
        const match = path.match(/\/share\/([a-zA-Z0-9]+)/);
        return match ? match[1] : null;
    };

    // 分享页面固定使用 light 主题，不允许切换

    // 初始化主题
    useEffect(() => {
        document.documentElement.setAttribute('data-theme', theme);
    }, [theme]);

    // 获取报告数据
    useEffect(() => {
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

                const res = await fetch(`/api/analytics/share/${shareToken}`, { headers });
                if (!res.ok) {
                    if (res.status === 401) {
                        setError('登录已过期，请重新登录后再打开此链接');
                    } else if (res.status === 403) {
                        setError('当前账号没有权限查看此报告');
                    } else if (res.status === 404) {
                        setError('报告不存在或链接已失效');
                    } else {
                        setError('获取报告失败');
                    }
                    setLoading(false);
                    return;
                }
                const data = await res.json();
                setReport(data);
            } catch (err) {
                console.error('Fetch report error:', err);
                setError('网络错误，请稍后重试');
            } finally {
                setLoading(false);
            }
        };

        fetchReport();
    }, []);

    // 格式化日期
    const formatDate = (dateStr: string) => {
        const date = new Date(dateStr);
        return date.toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
    };

    if (loading) {
        return (
            <div className="share-page">
                <div className="share-loading">
                    <Loader2 size={32} className="spinning" />
                    <span>加载中...</span>
                </div>
            </div>
        );
    }

    if (error) {
        return (
            <div className="share-page">
                <div className="share-error">
                    <FileText size={48} />
                    <h2>无法访问报告</h2>
                    <p>{error}</p>
                </div>
            </div>
        );
    }

    if (!report) {
        return null;
    }

    // 从cAPI返回数据中提取KPI和分类统计
    const reportData = report.reportData;
    const categoryStats = reportData?.categoryStats || [];
    type CategoryStat = NonNullable<NonNullable<ReportData['reportData']>['categoryStats']>[number];
    const shouldShowDedupeStats = (dedupeStats?: CategoryStat['dedupeStats']) =>
        !!dedupeStats && ((dedupeStats.currentRepeatSenderCount || 0) > 0 || (dedupeStats.currentExtraRepeatEmails || 0) > 0);

    return (
        <div className="share-page">
            {/* Header */}
            <header className="share-header">
                <div className="header-brand">
                    <BarChart3 size={24} />
                    <span>数据分析报告</span>
                </div>
            </header>

            {/* Main Content */}
            <main className="share-content">
                {/* Report Meta */}
                <div className="report-meta">
                    <h1>{report.accountLabel} 周度问题分析报告</h1>
                    <div className="meta-info">
                        <span className="meta-item">
                            <Calendar size={14} />
                            {formatDate(report.dateRangeStart)} ~ {formatDate(report.dateRangeEnd)}
                        </span>
                    </div>
                </div>

                <section className={`share-snapshot-banner ${report.staleness?.isStale ? 'stale' : 'fresh'}`}>
                    <div className="share-snapshot-banner-title">
                        这是生成于 {formatDateTime(report.snapshotMeta?.generatedAt || report.createdAt)} 的历史快照
                    </div>
                    <div className="share-snapshot-banner-text">
                        {report.staleness?.isStale ? (
                            <>
                                当前周期快照 {report.staleness.snapshotCurrentTotal ?? '-'} 封，实时 {report.staleness.liveCurrentTotal ?? '-'} 封；
                                对比周期快照 {report.staleness.snapshotPreviousTotal ?? '-'} 封，实时 {report.staleness.livePreviousTotal ?? '-'} 封。
                                {report.staleness.lastDataChangeAt ? ` 最后一次相关数据变更时间 ${formatDateTime(report.staleness.lastDataChangeAt)}。` : ''}
                            </>
                        ) : (
                            <>当前实时统计与该历史快照一致。</>
                        )}
                    </div>
                </section>


                {/* Section 2: Category Stats */}
                {categoryStats.length > 0 && (
                    <section className="report-section">
                        <h2>问题类型统计</h2>
                        <div className="category-table-wrapper">
                            <table className="category-table">
                                <thead>
                                    <tr>
                                        <th style={{ width: '40%' }}>问题类型</th>
                                        <th style={{ width: '20%' }}>本周</th>
                                        <th style={{ width: '20%' }}>上周</th>
                                        <th style={{ width: '20%' }}>变化</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {categoryStats.slice(0, 10).map((cat, idx) => {
                                        const changeStr = cat.changeRate || cat.change || '0%';
                                        // 变化率数据可能带箭头前缀（↑/↓/→），用箭头或数值判断涨跌
                                        const changeClass = changeStr.includes('↑') ? 'up'
                                            : changeStr.includes('↓') ? 'down'
                                                : parseFloat(changeStr.replace(/[^-0-9.]/g, '')) > 0 ? 'up'
                                                    : parseFloat(changeStr.replace(/[^-0-9.]/g, '')) < 0 ? 'down' : '';
                                        return (
                                            <React.Fragment key={idx}>
                                                <tr>
                                                    <td>{cat.displayName || cat.category}</td>
                                                    <td className="number">{cat.current}</td>
                                                    <td className="number">{cat.previous}</td>
                                                    <td className={`change ${changeClass}`}>
                                                        {cat.changeRate || cat.change || '0%'}
                                                    </td>
                                                </tr>
                                                {shouldShowDedupeStats(cat.dedupeStats) && (() => {
                                                    const dedupe = cat.dedupeStats!;
                                                    return (
                                                    <tr className="retention-stats-row dedupe-stats-row">
                                                        <td colSpan={4}>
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
                                                {cat.retentionStats && (
                                                    <tr className="retention-stats-row">
                                                        <td colSpan={4}>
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
                                </tbody>
                            </table>
                        </div>
                    </section>
                )}

                {/* Section 3 & 4: AI Analysis */}
                {report.analysis && (() => {
                    // 过滤掉开头的说明文字（"基于您提供的..."这行）
                    let cleanedAnalysis = report.analysis;
                    const introPattern = /^基于您提供的[^\n]*\n+/;
                    cleanedAnalysis = cleanedAnalysis.replace(introPattern, '');
                    return (
                        <section className="report-section analysis-section">
                            <div
                                className="analysis-content"
                                dangerouslySetInnerHTML={{ __html: renderMarkdown(cleanedAnalysis) }}
                            />
                        </section>
                    );
                })()}
            </main>

            {/* Footer */}
            <footer className="share-footer">
                <span>生成时间: {new Date(report.createdAt).toLocaleString('zh-CN')}</span>
                {report.model && <span>模型: {report.model}</span>}
            </footer>
        </div>
    );
}
