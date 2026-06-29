import { useState, useEffect, useMemo, useCallback } from 'react';
import { Zap, TrendingUp, BarChart3, Database, RefreshCw } from 'lucide-react';
import {
    AreaChart, Area, XAxis, YAxis, Tooltip, ResponsiveContainer,
} from 'recharts';

/* ────────────────────── 常量 ────────────────────── */

// Token 数量格式化
const fmt = (n: number): string => {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
    return String(n);
};

// 功能场景中文映射
const LABELS: Record<string, string> = {
    translation: '翻译',
    translation_subject: '标题翻译',
    translation_body: '正文翻译',
    spam_filter: '垃圾分析',
    analytics: '周报分析',
    chat: '聊天',
    polish: '润色',
    thread_summary: '线程摘要',
};

// 时间筛选选项（24小时在前）
const TIME_OPTIONS = [
    { label: '24小时', value: 1 },
    { label: '7天', value: 7 },
    { label: '30天', value: 30 },
    { label: '全部', value: 365 },
];

/**
 * 从 CSS 变量读取主题感知的数据可视化颜色
 * 适配 Obsidian 黑金 / White 白金 双主题
 */
function getThemeColors(): Record<string, string> {
    const style = getComputedStyle(document.documentElement);
    const rgb = (v: string, fb: string) => {
        const val = style.getPropertyValue(v).trim();
        return val ? `rgb(${val})` : fb;
    };
    return {
        translation: rgb('--accent-blue-rgb', '#4facfe'),
        translation_subject: rgb('--accent-blue-rgb', '#4facfe'),
        translation_body: '#5bc0eb',
        spam_filter: rgb('--accent-orange-rgb', '#f39c12'),
        analytics: rgb('--accent-green-rgb', '#43e97b'),
        chat: rgb('--accent-gold', '#c5a059'),
        polish: rgb('--accent-purple-rgb', '#a18cd1'),
        thread_summary: '#f093fb',
    };
}

/* ────────────────────── 类型 ────────────────────── */

interface TokenSummary {
    totals: {
        totalTokens: number;
        promptTokens: number;
        completionTokens: number;
        callCount: number;
    };
    byFeature: Array<{
        feature: string;
        totalTokens: number;
        callCount: number;
    }>;
    byModel: Array<{
        model: string;
        providerId: string;
        feature: string;
        totalTokens: number;
        promptTokens: number;
        completionTokens: number;
        callCount: number;
    }>;
    dailyTrend: Array<{
        date: string;
        feature: string;
        totalTokens: number;
        callCount: number;
    }>;
}

interface TooltipPayloadEntry {
    dataKey?: string | number;
    value?: string | number;
}

interface CustomTooltipProps {
    active?: boolean;
    payload?: TooltipPayloadEntry[];
    label?: string | number;
    colors: Record<string, string>;
}

type TrendRow = {
    date: string;
    total: number;
} & Record<string, string | number>;

/* ────────────────────── 子组件 ────────────────────── */

// 自定义 Tooltip — 暗色玻璃风格
const CustomTooltip = ({ active, payload, label, colors }: CustomTooltipProps) => {
    if (!active || !payload?.length) return null;
    return (
        <div style={{
            background: 'var(--chart-tooltip-bg, rgba(23,23,23,0.95))',
            border: '1px solid var(--chart-tooltip-border, rgba(255,255,255,0.1))',
            borderRadius: '8px',
            padding: '10px 14px',
            boxShadow: 'var(--chart-tooltip-shadow, 0 8px 32px rgba(0,0,0,0.4))',
            fontSize: '12px',
        }}>
            <div style={{ color: 'var(--text-muted)', marginBottom: '6px' }}>{label}</div>
            {payload.map((entry) => {
                const dataKey = String(entry.dataKey || '');
                return (
                <div key={dataKey} style={{
                    display: 'flex', justifyContent: 'space-between', gap: '16px',
                    color: colors[dataKey] || 'var(--text-secondary)',
                    lineHeight: '20px',
                }}>
                    <span>{LABELS[dataKey] || dataKey}</span>
                    <span style={{ fontWeight: 600 }}>{fmt(Number(entry.value) || 0)}</span>
                </div>
                );
            })}
        </div>
    );
};

/* ────────────────────── 主组件 ────────────────────── */

export default function TokenUsageModule() {
    const [data, setData] = useState<TokenSummary | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [days, setDays] = useState(1);
    const [colors, setColors] = useState<Record<string, string>>(getThemeColors);

    // 监听主题切换
    useEffect(() => {
        const obs = new MutationObserver(() => setColors(getThemeColors()));
        obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
        return () => obs.disconnect();
    }, []);

    const fetchData = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            const token = localStorage.getItem('token');
            const res = await fetch(`/api/token-usage/summary?days=${days}`, {
                headers: { 'Authorization': `Bearer ${token}` },
            });
            if (!res.ok) throw new Error('获取数据失败');
            setData(await res.json());
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : '获取数据失败');
        } finally {
            setLoading(false);
        }
    }, [days]);

    useEffect(() => { fetchData(); }, [fetchData]);

    // 按日期聚合趋势数据
    const trendData = useMemo(() => {
        if (!data?.dailyTrend?.length) return [];
        const map = new Map<string, TrendRow>();
        for (const item of data.dailyTrend) {
            // 小时粒度: "2026-03-24 14:00" → "14:00"；日粒度: "2026-03-24" → "03-24"
            const dateShort = item.date.includes(' ')
                ? item.date.split(' ')[1]    // 小时粒度：取 "HH:00"
                : item.date.substring(5);     // 日粒度：取 "MM-DD"
            if (!map.has(item.date)) map.set(item.date, { date: dateShort, total: 0 });
            const row = map.get(item.date)!;
            row[item.feature] = Number(item.totalTokens) || 0;
            row.total += Number(item.totalTokens) || 0;
        }
        return Array.from(map.values());
    }, [data]);

    const features = useMemo(() => {
        if (!data?.byFeature?.length) return [];
        return data.byFeature.map(f => f.feature);
    }, [data]);

    // 场景分布数据（降序排列）
    const breakdownData = useMemo(() => {
        if (!data?.byFeature?.length) return [];
        return [...data.byFeature]
            .sort((a, b) => b.totalTokens - a.totalTokens)
            .map(f => ({
                name: LABELS[f.feature] || f.feature,
                tokens: f.totalTokens,
                feature: f.feature,
            }));
    }, [data]);

    /* ── 状态渲染 ── */

    if (loading) {
        return (
            <div className="module-loading">
                <RefreshCw className="spinning" size={20} />
                <span>加载 Token 统计数据...</span>
            </div>
        );
    }

    if (error) {
        return (
            <div className="module-error">
                <p>{error}</p>
                <button onClick={fetchData} className="retry-btn">重试</button>
            </div>
        );
    }

    if (!data || data.totals.callCount === 0) {
        return (
            <div className="analytics-module">
                <div className="analytics-header">
                    <h2><Zap size={18} /> Token 消耗</h2>
                </div>
                <div className="empty-state">
                    <Zap size={40} style={{ opacity: 0.2 }} />
                    <p>暂无 Token 使用记录</p>
                    <p style={{ fontSize: 'var(--font-sm)', color: 'var(--text-muted)' }}>
                        系统将在 AI 调用后自动记录消耗
                    </p>
                </div>
            </div>
        );
    }

    const effectiveDays = days === 365 ? Math.max(1, data.totals.callCount > 0 ? days : 1) : days;

    return (
        <div className="analytics-module">

            {/* ━━ 标题栏 ━━ */}
            <div className="analytics-header">
                <h2 style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <Zap size={18} style={{ color: 'var(--accent-gold)' }} />
                    Token 消耗
                </h2>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    {/* 分段筛选器 */}
                    <div className="token-time-selector">
                        {TIME_OPTIONS.map(opt => (
                            <button
                                key={opt.value}
                                className={`token-time-btn ${days === opt.value ? 'active' : ''}`}
                                onClick={() => setDays(opt.value)}
                            >
                                {opt.label}
                            </button>
                        ))}
                    </div>
                    <button
                        onClick={fetchData}
                        className="token-refresh-btn"
                        title="刷新"
                    >
                        <RefreshCw size={14} />
                    </button>
                </div>
            </div>

            {/* ━━ KPI 卡片 ━━ */}
            <section className="analytics-section" style={{ paddingTop: '4px' }}>
                <div className="kpi-grid-container" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
                    <div className="kpi-card-item data-card">
                        <div className="kpi-label">总消耗</div>
                        <div className="kpi-value-group">
                            <span className="kpi-value" style={{ color: 'var(--accent-gold)' }}>
                                {fmt(data.totals.totalTokens)}
                            </span>
                        </div>
                        <div className="kpi-secondary-row">
                            <span style={{ fontSize: 'var(--font-xs)', color: 'var(--text-muted)' }}>
                                输入 {fmt(data.totals.promptTokens)} · 输出 {fmt(data.totals.completionTokens)}
                            </span>
                        </div>
                    </div>
                    <div className="kpi-card-item data-card">
                        <div className="kpi-label">调用次数</div>
                        <div className="kpi-value-group">
                            <span className="kpi-value">{data.totals.callCount.toLocaleString()}</span>
                        </div>
                        <div className="kpi-secondary-row" style={{ display: 'flex', flexWrap: 'wrap', gap: '2px 8px' }}>
                            {data.byFeature
                                .slice()
                                .sort((a, b) => b.callCount - a.callCount)
                                .map(f => (
                                    <span key={f.feature} style={{
                                        fontSize: 'var(--font-xs)',
                                        color: colors[f.feature] || 'var(--text-muted)',
                                        whiteSpace: 'nowrap',
                                    }}>
                                        {LABELS[f.feature] || f.feature} {f.callCount}
                                    </span>
                                ))
                            }
                        </div>
                    </div>
                    <div className="kpi-card-item data-card">
                        <div className="kpi-label">日均消耗</div>
                        <div className="kpi-value-group">
                            <span className="kpi-value">{fmt(Math.round(data.totals.totalTokens / effectiveDays))}</span>
                        </div>
                        <div className="kpi-secondary-row">
                            <span style={{ fontSize: 'var(--font-xs)', color: 'var(--text-muted)' }}>
                                均 {fmt(Math.round(data.totals.totalTokens / Math.max(1, data.totals.callCount)))} / 次
                            </span>
                        </div>
                    </div>
                </div>
            </section>

            {/* ━━ 消耗趋势 ━━ */}
            <section className="analytics-section">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
                    <h3 className="section-title" style={{ margin: 0 }}>
                        <TrendingUp size={15} style={{ marginRight: '6px', color: 'var(--text-muted)' }} />
                        消耗趋势
                    </h3>
                    {/* 图例放右侧 */}
                    <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
                        {features.map(f => (
                            <div key={f} style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: 'var(--font-xs)', color: 'var(--text-muted)' }}>
                                <span style={{ width: '6px', height: '6px', borderRadius: '50%', background: colors[f] || '#888', flexShrink: 0 }} />
                                {LABELS[f] || f}
                            </div>
                        ))}
                    </div>
                </div>
                <div style={{ width: '100%', height: 240 }}>
                    <ResponsiveContainer>
                        <AreaChart data={trendData} margin={{ top: 5, right: 10, left: -10, bottom: 5 }}>
                            <defs>
                                {features.map(f => (
                                    <linearGradient key={f} id={`tg-${f}`} x1="0" y1="0" x2="0" y2="1">
                                        <stop offset="0%" stopColor={colors[f] || '#888'} stopOpacity={0.15} />
                                        <stop offset="100%" stopColor={colors[f] || '#888'} stopOpacity={0.02} />
                                    </linearGradient>
                                ))}
                            </defs>
                            {/* 无网格线 */}
                            <XAxis
                                dataKey="date"
                                tick={{ fontSize: 10, fill: 'var(--text-secondary)' }}
                                axisLine={false}
                                tickLine={false}
                            />
                            <YAxis
                                tick={{ fontSize: 10, fill: 'var(--text-secondary)' }}
                                tickFormatter={fmt}
                                axisLine={false}
                                tickLine={false}
                                width={40}
                            />
                            <Tooltip content={<CustomTooltip colors={colors} />} />
                            {features.map(f => (
                                <Area
                                    key={f}
                                    type="monotone"
                                    dataKey={f}
                                    stackId="1"
                                    stroke={colors[f] || '#888'}
                                    strokeWidth={1.5}
                                    fill={`url(#tg-${f})`}
                                />
                            ))}
                        </AreaChart>
                    </ResponsiveContainer>
                </div>
            </section>

            {/* ━━ 场景分布 ━━ */}
            <section className="analytics-section">
                <h3 className="section-title">
                    <BarChart3 size={15} style={{ marginRight: '6px', color: 'var(--text-muted)' }} />
                    场景分布
                </h3>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', padding: '4px 0' }}>
                    {breakdownData.map(item => {
                        const maxTokens = breakdownData[0]?.tokens || 1;
                        const pct = Math.max(3, (item.tokens / maxTokens) * 100);
                        return (
                            <div key={item.feature} style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                                <span style={{
                                    width: '64px', flexShrink: 0,
                                    fontSize: 'var(--font-sm)', color: 'var(--text-secondary)',
                                    textAlign: 'right',
                                }}>
                                    {item.name}
                                </span>
                                <div style={{
                                    flex: 1, height: '4px', borderRadius: '2px',
                                    background: 'var(--border-subtle)',
                                    overflow: 'hidden',
                                }}>
                                    <div style={{
                                        width: `${pct}%`, height: '100%',
                                        borderRadius: '2px',
                                        background: colors[item.feature] || '#888',
                                        transition: 'width 0.6s ease-out',
                                    }} />
                                </div>
                                <span style={{
                                    width: '48px', flexShrink: 0, textAlign: 'right',
                                    fontSize: 'var(--font-sm)', color: 'var(--text-secondary)',
                                }}>
                                    {fmt(item.tokens)}
                                </span>
                            </div>
                        );
                    })}
                </div>
            </section>

            {/* ━━ 模型明细 ━━ */}
            <section className="analytics-section">
                <h3 className="section-title">
                    <Database size={15} style={{ marginRight: '6px', color: 'var(--text-muted)' }} />
                    模型明细
                </h3>
                <div className="modern-table-wrapper">
                    <table className="modern-table">
                        <thead>
                            <tr>
                                <th>模型</th>
                                <th>场景</th>
                                <th className="text-right">次数</th>
                                <th className="text-right">输入</th>
                                <th className="text-right">输出</th>
                                <th className="text-right">总计</th>
                                <th className="text-right">占比</th>
                            </tr>
                        </thead>
                        <tbody>
                            {data.byModel.map((row, idx) => {
                                const pct = data.totals.totalTokens > 0
                                    ? Math.round((row.totalTokens / data.totals.totalTokens) * 100) : 0;
                                const color = colors[row.feature] || '#888';
                                return (
                                    <tr key={idx}>
                                        <td>
                                            <span style={{ fontWeight: 600, color: 'var(--text-primary)' }}>{row.model || '未知'}</span>
                                        </td>
                                        <td>
                                            <span style={{
                                                fontSize: 'var(--font-xs)',
                                                padding: '2px 8px',
                                                borderRadius: '9999px',
                                                background: `${color}18`,
                                                color: color,
                                                whiteSpace: 'nowrap',
                                            }}>
                                                {LABELS[row.feature] || row.feature}
                                            </span>
                                        </td>
                                        <td className="text-right">{row.callCount.toLocaleString()}</td>
                                        <td className="text-right">{fmt(row.promptTokens)}</td>
                                        <td className="text-right">{fmt(row.completionTokens)}</td>
                                        <td className="text-right" style={{ fontWeight: 600 }}>{fmt(row.totalTokens)}</td>
                                        <td className="text-right">
                                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '6px' }}>
                                                <div style={{
                                                    width: '36px', height: '3px', borderRadius: '1.5px',
                                                    background: 'var(--border-subtle)',
                                                    overflow: 'hidden',
                                                }}>
                                                    <div style={{
                                                        width: `${pct}%`, height: '100%',
                                                        background: color,
                                                        borderRadius: '1.5px',
                                                        transition: 'width 0.4s ease-out',
                                                    }} />
                                                </div>
                                                <span style={{
                                                    fontSize: 'var(--font-xs)',
                                                    color: 'var(--text-muted)',
                                                    minWidth: '28px',
                                                    textAlign: 'right',
                                                }}>
                                                    {pct}%
                                                </span>
                                            </div>
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
            </section>
        </div>
    );
}
