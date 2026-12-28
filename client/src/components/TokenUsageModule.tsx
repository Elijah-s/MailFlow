import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { DataPageTop, Hero, RankList, SectionLabel, StackBar } from './dataPage/DataPage';
import { chartTooltip, formatCount, formatShare } from './dataPage/format';

/** Compact token count: 1.2M, 34.5K. */
const fmt = (n: number): string => {
    const short = (value: number, unit: string) => `${value.toFixed(1).replace(/\.0$/, '')}${unit}`;
    if (n >= 1_000_000) return short(n / 1_000_000, 'M');
    if (n >= 1_000) return short(n / 1_000, 'K');
    return String(Math.round(n));
};

const LABELS: Record<string, string> = {
    translation: '翻译',
    translation_subject: '标题翻译',
    translation_body: '正文翻译',
    spam_filter: '垃圾分析',
    analytics: '周报分析',
    chat: '聊天',
    polish: '润色',
    thread_summary: '线程摘要',
    knowledge_answer: '知识库问答',
    knowledge_edit: '知识库更新',
    knowledge_gap: '知识库缺口整理',
    reply_suggestion: 'AI 建议回复',
};
const label = (feature: string) => LABELS[feature] || feature;

const TIME_OPTIONS = [
    { label: '24 小时', value: 1 },
    { label: '7 天', value: 7 },
    { label: '30 天', value: 30 },
    { label: '全部', value: 365 },
];

// Ink-and-accent palette: the largest feature takes the accent, the rest step through quiet hues.
const PALETTE = ['var(--accent)', 'oklch(70% 0.10 268)', 'oklch(68% 0.11 60)', 'oklch(62% 0.09 160)', 'oklch(66% 0.10 320)', 'oklch(72% 0.08 220)',
    'oklch(60% 0.06 30)', 'oklch(78% 0.06 100)', 'oklch(55% 0.03 268)', 'oklch(82% 0.02 68)'];

const stageNames: Record<string, string> = { issues: '提取问题', draft: '起草', classify: '分类', answer: '回答',
    body_chunk: '正文分块', plain: '文本翻译', paragraph: '逐段翻译', markers: '分段校准', grouping: '归类', edit: '编辑',
    shadow_translation: '评估前翻译', shadow_judge: '质量评估' };
const sourceNames: Record<string,string> = { actual: '提供商返回', estimated: '估算', unknown: '用量未知' };
interface TokenSummary {
    providers?: string[];
    byStage?: Array<{providerId:string | null; feature:string; stage:string | null; usageSource:string | null;
        callCount:number; totalTokens:number; durationMs:number | null; queueWaitMs:number | null; fallbackCount:number}>;
    totals: { totalTokens: number; promptTokens: number; completionTokens: number; callCount: number };
    byFeature: Array<{ feature: string; totalTokens: number; callCount: number }>;
    byModel: Array<{ model: string; providerId: string; feature: string; totalTokens: number; promptTokens: number; completionTokens: number; callCount: number }>;
    dailyTrend: Array<{ date: string; feature: string; totalTokens: number; callCount: number }>;
}

export default function TokenUsageModule() {
    const [data, setData] = useState<TokenSummary | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [provider, setProvider] = useState('');
    const [days, setDays] = useState(1);
    const [loadedDays, setLoadedDays] = useState(1);
    const fetchSeqRef = useRef(0);

    const fetchData = useCallback(async () => {
        const fetchSeq = fetchSeqRef.current + 1;
        fetchSeqRef.current = fetchSeq;
        const requestedDays = days;
        setLoading(true);
        setError(null);
        try {
            const res = await fetch(`/api/token-usage/summary?days=${requestedDays}${provider ? '&providerId=' + encodeURIComponent(provider) : ''}`, { headers: { Authorization: `Bearer ${localStorage.getItem('token')}` } });
            if (!res.ok) throw new Error('获取数据失败');
            const json = await res.json();
            if (fetchSeq !== fetchSeqRef.current) return;
            setData(json);
            setLoadedDays(requestedDays);
        } catch (err: unknown) {
            if (fetchSeq !== fetchSeqRef.current) return;
            setError(err instanceof Error ? err.message : '获取数据失败');
        } finally {
            if (fetchSeq === fetchSeqRef.current) setLoading(false);
        }
    }, [days, provider]);

    useEffect(() => { void fetchData(); }, [fetchData]);

    const features = useMemo(() => [...(data?.byFeature || [])].sort((a, b) => b.totalTokens - a.totalTokens), [data]);
    const colorOf = useMemo(() => {
        const map = new Map(features.map((item, index) => [item.feature, PALETTE[index % PALETTE.length]]));
        return (feature: string) => map.get(feature) || PALETTE[PALETTE.length - 1];
    }, [features]);

    // One row per day (or hour for 24 小时), one stacked series per feature.
    const trend = useMemo(() => {
        const map = new Map<string, Record<string, number | string>>();
        for (const item of data?.dailyTrend || []) {
            const short = item.date.includes(' ') ? item.date.split(' ')[1] : item.date.substring(5);
            if (!map.has(item.date)) map.set(item.date, { date: short });
            const row = map.get(item.date)!;
            row[item.feature] = (Number(row[item.feature]) || 0) + (Number(item.totalTokens) || 0);
        }
        return [...map.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, row]) => row);
    }, [data]);

    const tools = <>
        <select aria-label="服务商" className="dp-tool" value={provider} onChange={e => setProvider(e.target.value)}>
            <option value="">全部服务商</option>
            {[...new Set([...(data?.providers || []), provider])].filter(Boolean).map(id => <option key={id} value={id}>{id}</option>)}
        </select>
        {TIME_OPTIONS.map(option => <button key={option.value} type="button" className="dp-tool" aria-pressed={loadedDays === option.value}
            disabled={loading && days === option.value} onClick={() => setDays(option.value)}>{option.label}</button>)}
        <button type="button" className="dp-tool" title="刷新" aria-label="刷新" disabled={loading} onClick={() => void fetchData()}>
            <RefreshCw size={13} className={loading ? 'spinning' : undefined} /></button>
    </>;
    const period = TIME_OPTIONS.find(option => option.value === loadedDays)?.label || `${loadedDays} 天`;

    if (loading && !data) return <div className="dp"><DataPageTop title="Token 消耗" tools={tools} /><p className="dp-empty">加载 Token 统计数据…</p></div>;
    if (error) return <div className="dp"><DataPageTop title="Token 消耗" tools={tools} /><p className="dp-empty">{error} <button type="button" className="dp-link" onClick={() => void fetchData()}>重试</button></p></div>;
    if (!data || data.totals.callCount === 0) {
        return <div className="dp"><DataPageTop title="Token 消耗" meta={period} tools={tools} /><p className="dp-empty">这段时间没有 Token 使用记录。系统会在每次 AI 调用后自动记录。</p></div>;
    }

    const { totals } = data;
    const effectiveDays = Math.max(1, loadedDays === 365 ? new Set(data.dailyTrend.map(item => item.date.slice(0, 10))).size : loadedDays);
    const top = features[0];
    const busiest = [...features].sort((a, b) => b.callCount - a.callCount)[0];
    const models = [...data.byModel].sort((a, b) => b.totalTokens - a.totalTokens);

    return <div className="dp fade-in">
        <DataPageTop title="Token 消耗" meta={loadedDays === 1 ? '最近 24 小时，按小时' : `最近 ${period}，按天`} tools={tools} />

        <Hero value={fmt(totals.totalTokens)} unit="Token">
            共调用 AI <b>{formatCount(totals.callCount)}</b> 次，平均每次 <b>{fmt(totals.totalTokens / Math.max(1, totals.callCount))}</b>
            {loadedDays > 1 && <>，日均 <b>{fmt(totals.totalTokens / effectiveDays)}</b></>}。
            {top && <>用得最多的是 <b>{label(top.feature)}</b>，占 <b>{formatShare(top.totalTokens, totals.totalTokens)}</b>；</>}
            {busiest && <>调用最频繁的是 <b>{label(busiest.feature)}</b>（{formatCount(busiest.callCount)} 次）。</>}
        </Hero>

        <section className="dp-section">
            <SectionLabel title="消耗趋势" meta={`${features.length} 个功能，按消耗量叠加`} />
            <div className="dp-chart">
                <ResponsiveContainer width="100%" height="100%">
                    <AreaChart data={trend} margin={{ top: 8, right: 4, left: -8, bottom: 0 }}>
                        <CartesianGrid vertical={false} stroke="var(--dp-line)" />
                        <XAxis dataKey="date" tickLine={false} axisLine={false} fontSize={12} stroke="var(--dp-muted)" minTickGap={20} />
                        <YAxis tickLine={false} axisLine={false} fontSize={12} stroke="var(--dp-muted)" tickFormatter={fmt} width={56} />
                        <Tooltip {...chartTooltip} formatter={(value, name) => [fmt(Number(value) || 0), label(String(name))]} />
                        {[...features].reverse().map(item => <Area key={item.feature} type="monotone" dataKey={item.feature} stackId="tokens"
                            stroke={colorOf(item.feature)} strokeWidth={1.2} fill={colorOf(item.feature)} fillOpacity={0.55} isAnimationActive={false} />)}
                    </AreaChart>
                </ResponsiveContainer>
            </div>
        </section>

        <div className="dp-cols is-even">
            <section className="dp-section">
                <SectionLabel title="哪些功能最耗 Token" meta={`共 ${fmt(totals.totalTokens)}`} />
                <ul className="dp-rank dp-rank-tokens">{features.map((item, index) => <li key={item.feature}>
                    <em>{String(index + 1).padStart(2, '0')}</em>
                    <span className="dp-rank-name">{label(item.feature)}</span>
                    <i style={{ width: `${item.totalTokens / Math.max(1, top?.totalTokens || 1) * 100}%`, background: colorOf(item.feature), opacity: 1 }} />
                    <b>{fmt(item.totalTokens)}</b>
                    <small>{formatShare(item.totalTokens, totals.totalTokens)}</small>
                </li>)}</ul>
            </section>
            <section className="dp-section">
                <SectionLabel title="调用次数" meta={`共 ${formatCount(totals.callCount)} 次`} />
                <RankList items={[...features].sort((a, b) => b.callCount - a.callCount).map(item => ({ key: item.feature, label: label(item.feature), value: item.callCount }))} total={totals.callCount} />
                <div style={{ marginTop: 32 }}><SectionLabel title="输入与输出" meta="输出通常更贵" /></div>
                <StackBar items={[
                    { key: 'prompt', label: '输入（发给 AI 的内容）', value: totals.promptTokens, color: 'var(--dp-c2)' },
                    { key: 'completion', label: '输出（AI 写出的内容）', value: totals.completionTokens, color: 'var(--dp-c1)' },
                ]} />
            </section>
        </div>

        <section className="dp-section" style={{ marginTop: 'clamp(28px, 4vh, 52px)' }}>
            {!!data.byStage?.length && <>
                <SectionLabel title="业务阶段" meta="总量包含估算，历史记录按原口径保留" />
                <div style={{ overflowX: 'auto', marginBottom: 30 }}><table className="dp-table">
                    <thead><tr>{['服务商','功能','阶段','用量来源','调用','备用','平均等待','平均耗时','Token'].map(name => <th key={name}>{name}</th>)}</tr></thead>
                    <tbody>{data.byStage.map((row,i) => <tr key={i}>
                        <td>{row.providerId || '未记录'}</td><td>{label(row.feature)}</td>
                        <td>{row.stage ? stageNames[row.stage] || label(row.stage) : '未细分'}</td>
                        <td>{sourceNames[row.usageSource || ''] || '未细分'}</td><td>{formatCount(row.callCount)}</td>
                        <td>{row.usageSource ? row.fallbackCount : '—'}</td>
                        <td>{row.queueWaitMs == null ? '—' : row.queueWaitMs + ' ms'}</td>
                        <td>{row.durationMs == null ? '—' : row.durationMs + ' ms'}</td>
                        <td>{row.usageSource === 'unknown' ? '—' : fmt(row.totalTokens)}</td>
                    </tr>)}</tbody>
                </table></div>
            </>}
            <SectionLabel title="模型明细" meta={`${models.length} 条`} />
            <div style={{ overflowX: 'auto' }}>
                <table className="dp-table">
                    <thead><tr><th>服务商</th><th>模型</th><th>功能</th><th className="is-num">调用</th><th className="is-num">Token</th><th>占总量</th><th className="is-num">输出占比</th></tr></thead>
                    <tbody>{models.map((row, index) => <tr key={`${row.providerId}-${row.model}-${row.feature}-${index}`}>
                        <td>{row.providerId || '未记录'}</td><td>{row.model || '未知模型'}</td>
                        <td><span className="dp-swatch" style={{ background: colorOf(row.feature) }} />{label(row.feature)}</td>
                        <td className="is-num">{formatCount(row.callCount)}</td>
                        <td className="is-num">{fmt(row.totalTokens)}</td>
                        <td><span className="dp-meter"><i style={{ width: `${row.totalTokens / Math.max(1, totals.totalTokens) * 100}%` }} /></span>{formatShare(row.totalTokens, totals.totalTokens, 1)}</td>
                        <td className="is-num">{formatShare(row.completionTokens, row.totalTokens)}</td>
                    </tr>)}</tbody>
                </table>
            </div>
        </section>
    </div>;
}
