import { useCallback, useEffect, useMemo, useState } from 'react';
import { Area, AreaChart, Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { ArrowRight, Info, Loader, X } from 'lucide-react';
import DateRangePicker from '../DateRangePicker';
import { DataPageTop, Funnel, Hero, RankList, SectionLabel, StackBar } from './DataPage';
import { chartTooltip, change, formatCount } from './format';

interface OverviewData {
    summary: { totalReceived: number; totalSent: number; todayNew: number; pending: number };
    trend: { labels: string[]; received: number[] };
    categoryDistribution: Array<{ name: string; displayName: string; count: number; color: string }>;
    statusDistribution: Record<string, number>;
    hourlyActivity: number[];
    responseEfficiency: { '1h': number; '4h': number; '24h': number; more: number };
}
interface ConversationsData {
    summary: { uniqueUsers: number; sessions: number; handledSessions: number; completedSessions: number; uncompletedSessions: number; coverageRate: number; completionRate: number };
    meta?: { sessionGapHours?: number; asOf?: string };
}
interface IncompleteSession {
    sender: string; accountId: number | null; sessionIndex: number; sessionEnd: string; emailCount: number;
    handlingStatus: string | null; latestEmailId: number | null; latestSubject: string; latestPreview: string;
}
type Range = { startDate: string; endDate: string };

const DAY = 86_400_000;
const ymd = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
const parseDay = (value: string) => new Date(`${value}T00:00:00`);
const shortDay = (value: string) => { const d = parseDay(value); return `${d.getMonth() + 1}/${d.getDate()}`; };
const percent = (value: number) => (Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : '—');

/** The applied range, or the backend default (the last 30 days plus today). */
function effectiveRange(range: Range): Range {
    if (range.startDate && range.endDate) return range;
    const today = new Date();
    return { startDate: ymd(new Date(today.getTime() - 30 * DAY)), endDate: ymd(today) };
}
/** The period of equal length right before the given one. */
function previousRange(range: Range): Range {
    const { startDate, endDate } = effectiveRange(range);
    const start = parseDay(startDate);
    const days = Math.round((parseDay(endDate).getTime() - start.getTime()) / DAY) + 1;
    return { startDate: ymd(new Date(start.getTime() - days * DAY)), endDate: ymd(new Date(start.getTime() - DAY)) };
}
/** Daily series over the whole range; the backend omits days without mail. */
function dailySeries(range: Range, labels: string[] = [], values: number[] = []) {
    const byDay = new Map(labels.map((label, index) => [String(label).slice(0, 10), Number(values[index]) || 0]));
    const { startDate, endDate } = effectiveRange(range);
    const out: { day: string; value: number }[] = [];
    for (let t = parseDay(startDate).getTime(); t <= parseDay(endDate).getTime(); t += DAY) {
        const day = ymd(new Date(t));
        out.push({ day, value: byDay.get(day) ?? 0 });
    }
    return out;
}

const STATUS = [
    { key: 'replied_closed', label: '回复-完结', color: 'var(--dp-c1)' },
    { key: 'replied_followup', label: '回复-跟进', color: 'var(--dp-c2)' },
    { key: 'pending_verification', label: '等待核实', color: 'var(--dp-c3)' },
    { key: 'on_hold', label: '挂起', color: 'var(--dp-c4)' },
];
const SPEED = [
    { key: '1h', label: '1 小时内', color: 'var(--dp-c1)' },
    { key: '4h', label: '1–4 小时', color: 'var(--dp-c2)' },
    { key: '24h', label: '4–24 小时', color: 'var(--dp-c3)' },
    { key: 'more', label: '超过 24 小时', color: 'var(--dp-c4)' },
] as const;

async function getJson<T>(path: string, params: URLSearchParams): Promise<T | null> {
    const response = await fetch(`${path}?${params.toString()}`, { headers: { Authorization: `Bearer ${localStorage.getItem('token')}` } });
    return response.ok ? await response.json() as T : null;
}

export default function OverviewPage({ accountId }: { accountId: number | null }) {
    const [range, setRange] = useState<Range>({ startDate: '', endDate: '' });
    const [compare, setCompare] = useState(true);
    const [customCompare, setCustomCompare] = useState<Range>({ startDate: '', endDate: '' });
    const [data, setData] = useState<OverviewData | null>(null);
    const [previous, setPrevious] = useState<OverviewData | null>(null);
    const [sessions, setSessions] = useState<ConversationsData | null>(null);
    const [loading, setLoading] = useState(true);
    const [drawer, setDrawer] = useState<{ page: number; total: number; rows: IncompleteSession[]; loading: boolean } | null>(null);

    const compareRange = customCompare.startDate && customCompare.endDate ? customCompare : previousRange(range);
    const query = useCallback((target: Range) => {
        const params = new URLSearchParams();
        if (target.startDate && target.endDate) { params.set('startDate', target.startDate); params.set('endDate', target.endDate); } else params.set('period', '30d');
        if (accountId !== null) params.set('accountId', String(accountId));
        return params;
    }, [accountId]);

    useEffect(() => {
        if (accountId === null) return;
        let cancelled = false;
        queueMicrotask(() => { if (!cancelled) setLoading(true); });
        Promise.all([
            getJson<OverviewData>('/api/statistics/overview', query(range)),
            getJson<ConversationsData>('/api/statistics/conversations', query(range)),
            compare ? getJson<OverviewData>('/api/statistics/overview', query(compareRange)) : Promise.resolve(null),
        ]).then(([overview, conversations, before]) => {
            if (cancelled) return;
            setData(overview); setSessions(conversations); setPrevious(before);
        }).catch(error => console.error('Failed to fetch overview stats', error))
            .finally(() => { if (!cancelled) setLoading(false); });
        return () => { cancelled = true; };
        // compareRange is derived from range and customCompare.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [accountId, query, range.startDate, range.endDate, compare, customCompare.startDate, customCompare.endDate]);

    const openIncomplete = useCallback(async (page: number) => {
        setDrawer(current => ({ page, total: current?.total ?? 0, rows: current?.rows ?? [], loading: true }));
        try {
            const params = query(range);
            params.set('page', String(page)); params.set('limit', '50');
            const json = await getJson<{ sessions: IncompleteSession[]; total: number; page: number }>('/api/statistics/conversations/incomplete', params);
            setDrawer({ page: Number(json?.page) || page, total: Number(json?.total) || 0, rows: Array.isArray(json?.sessions) ? json.sessions : [], loading: false });
        } catch (error) {
            console.error('Failed to load incomplete sessions', error);
            setDrawer(current => current && { ...current, loading: false });
        }
    }, [query, range]);

    const series = useMemo(() => {
        const current = dailySeries(range, data?.trend?.labels, data?.trend?.received);
        const before = previous ? dailySeries(compareRange, previous.trend?.labels, previous.trend?.received) : [];
        return current.map((point, index) => ({ name: shortDay(point.day), received: point.value, previous: before[index]?.value }));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [data, previous, range.startDate, range.endDate, customCompare.startDate, customCompare.endDate]);

    if (loading && !data) {
        return <div className="dp"><p className="dp-empty"><Loader size={16} className="spin" /> 加载数据中…</p></div>;
    }

    const summary = data?.summary;
    const conv = sessions?.summary;
    const shown = effectiveRange(range);
    const receivedChange = change(summary?.totalReceived ?? 0, previous?.summary.totalReceived);
    const categories = (data?.categoryDistribution || []).map(item => ({ key: item.name || item.displayName, label: item.displayName || item.name || '未设置', value: Number(item.count) || 0, color: undefined }))
        .sort((a, b) => b.value - a.value);
    const categoryTotal = categories.reduce((sum, item) => sum + item.value, 0);
    const status = STATUS.map(item => ({ ...item, value: Number(data?.statusDistribution?.[item.key]) || 0 }));
    const speed = SPEED.map(item => ({ ...item, value: Number(data?.responseEfficiency?.[item.key]) || 0 }));
    const speedTotal = speed.reduce((sum, item) => sum + item.value, 0);
    const hours = (data?.hourlyActivity || []).map((value, hour) => ({ hour: `${hour}`, value: Number(value) || 0 }));
    const busiest = hours.reduce((best, item) => (item.value > best.value ? item : best), { hour: '', value: -1 });

    return <div className="dp fade-in">
        <DataPageTop
            title="数据总览"
            meta={`${shortDay(shown.startDate)} – ${shortDay(shown.endDate)}${sessions?.meta?.asOf ? ` · 截至 ${new Date(sessions.meta.asOf).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}` : ''}`}
            tools={<>
                <span className="dp-tool-label">统计期</span>
                <DateRangePicker startDate={range.startDate} endDate={range.endDate} align="right" variant="compact" maxDate={ymd(new Date())}
                    onChange={(startDate, endDate) => setRange(startDate && endDate && startDate > endDate ? { startDate: endDate, endDate: startDate } : { startDate, endDate })} />
                <button type="button" className="dp-tool" aria-pressed={compare} onClick={() => setCompare(value => !value)}>对比上一周期</button>
                {compare && <span className="dp-tool-label">对比期{customCompare.startDate ? '' : '（默认上一周期）'}</span>}
                {compare && <DateRangePicker startDate={customCompare.startDate} endDate={customCompare.endDate} align="right" variant="compact" maxDate={ymd(new Date())}
                    onChange={(startDate, endDate) => setCustomCompare({ startDate, endDate })} />}
            </>}
        />

        <Hero value={summary ? formatCount(summary.totalReceived) : '—'} unit="封来信">
            {receivedChange !== null && <>比{customCompare.startDate ? '对比期' : '上一周期'}{receivedChange >= 0 ? '多' : '少'} <b className={receivedChange >= 0 ? 'is-up' : 'is-down'}>{Math.abs(receivedChange * 100).toFixed(1)}%</b>。</>}
            回复 <b>{formatCount(summary?.totalSent ?? 0)}</b> 封，今天新进 <b>{formatCount(summary?.todayNew ?? 0)}</b> 封。
            {conv && <><b>{formatCount(conv.uniqueUsers)}</b> 位用户发起了 <b>{formatCount(conv.sessions)}</b> 个会话，完成率 <b>{percent(conv.completionRate)}</b>
                {conv.uncompletedSessions > 0 ? <>，还有 <b className="is-warn">{formatCount(conv.uncompletedSessions)}</b> 个没有完成。</> : '。'}</>}
        </Hero>

        <section className="dp-section">
            <SectionLabel title="每日来信" meta={compare && previous ? '实线本期 · 虚线对比期' : `合计 ${formatCount(series.reduce((sum, point) => sum + point.received, 0))}`} />
            <div className="dp-chart">
                <ResponsiveContainer width="100%" height="100%">
                    <AreaChart data={series} margin={{ top: 8, right: 4, left: -16, bottom: 0 }}>
                        <defs><linearGradient id="dpOverviewReceived" x1="0" y1="0" x2="0" y2="1">
                            <stop offset="0%" stopColor="var(--dp-accent)" stopOpacity={0.14} /><stop offset="100%" stopColor="var(--dp-accent)" stopOpacity={0} />
                        </linearGradient></defs>
                        <CartesianGrid vertical={false} stroke="var(--dp-line)" />
                        <XAxis dataKey="name" tickLine={false} axisLine={false} fontSize={12} stroke="var(--dp-muted)" minTickGap={24} />
                        <YAxis tickLine={false} axisLine={false} fontSize={12} stroke="var(--dp-muted)" allowDecimals={false} />
                        <Tooltip {...chartTooltip} formatter={(value, name) => [value ?? 0, name === 'previous' ? '对比期' : '本期']} />
                        {compare && previous && <Area type="monotone" dataKey="previous" stroke="var(--dp-muted)" strokeDasharray="3 4" fill="none" isAnimationActive={false} />}
                        <Area type="monotone" dataKey="received" stroke="var(--dp-accent)" strokeWidth={2.2} fill="url(#dpOverviewReceived)" animationDuration={500} />
                    </AreaChart>
                </ResponsiveContainer>
            </div>
        </section>

        <div className="dp-cols is-wide-3">
            <section className="dp-section">
                <SectionLabel title="客户在问什么" meta={`${categories.length} 类`} />
                {categories.length ? <RankList items={categories} total={categoryTotal} /> : <p className="dp-empty">这段时间没有问题类型数据</p>}
            </section>

            <section className="dp-section">
                <SectionLabel title="会话处理" meta={`${sessions?.meta?.sessionGapHours ?? 24} 小时内连续来信算一个会话`} />
                {conv ? <Funnel base={conv.sessions} steps={[
                    { key: 'sessions', label: '会话', value: conv.sessions },
                    { key: 'handled', label: '已处理', value: conv.handledSessions, action: <small>{percent(conv.coverageRate)}</small> },
                    { key: 'completed', label: '已完成', value: conv.completedSessions, action: <small>{percent(conv.completionRate)}</small> },
                    { key: 'open', label: '未完成', value: conv.uncompletedSessions, warn: true,
                        action: <button type="button" className="dp-link" onClick={() => void openIncomplete(1)}>查看列表<ArrowRight size={12} /></button> },
                ]} /> : <p className="dp-empty">暂无会话数据</p>}

                <div style={{ marginTop: 32 }}><SectionLabel title="处理状态" meta={`${formatCount(status.reduce((sum, item) => sum + item.value, 0))} 封`} /></div>
                {status.some(item => item.value) ? <StackBar items={status} /> : <p className="dp-empty">这段时间没有设置过处理状态的邮件</p>}
            </section>

            <section className="dp-section dp-split">
                <div>
                <SectionLabel title="几点来信最多" meta={busiest.value > 0 ? `高峰 ${busiest.hour}:00` : undefined} />
                <div style={{ height: 160 }}>
                    <ResponsiveContainer width="100%" height="100%">
                        <BarChart data={hours} margin={{ top: 4, right: 0, left: -24, bottom: 0 }}>
                            <XAxis dataKey="hour" tickLine={false} axisLine={false} fontSize={11} stroke="var(--dp-muted)" interval={2} />
                            <YAxis hide />
                            <Tooltip {...chartTooltip} cursor={{ fill: 'var(--dp-line)' }} labelFormatter={hour => `${hour}:00 – ${hour}:59`} formatter={value => [value ?? 0, '来信']} />
                            <Bar dataKey="value" fill="var(--dp-accent)" fillOpacity={0.75} radius={[2, 2, 0, 0]} isAnimationActive={false} />
                        </BarChart>
                    </ResponsiveContainer>
                </div>
                </div>
                <div>
                <SectionLabel title="工单处理时效" meta={`${formatCount(speedTotal)} 个已解决`} />
                {speedTotal ? <StackBar items={speed} /> : <p className="dp-empty">这段时间没有已解决的工单</p>}
                </div>
            </section>
        </div>

        {drawer && <div className="conversation-drawer-overlay" onClick={() => setDrawer(null)}>
            <div className="conversation-drawer" onClick={event => event.stopPropagation()}>
                <div className="conversation-drawer-header">
                    <div className="title">未完成会话列表<span className="count-chip">{formatCount(drawer.total)} 个</span>
                        <span title="本区间内发起、截至当前仍未回复完成或结案完成的会话，按最近来信时间倒序。"><Info size={14} /></span></div>
                    <button className="close-btn" type="button" aria-label="关闭" onClick={() => setDrawer(null)}><X size={18} /></button>
                </div>
                <div className="conversation-drawer-body">
                    {drawer.loading ? <div className="loading-state"><Loader size={20} className="spin" /><span>加载中...</span></div> : <>
                        <div className="conversation-drawer-list">
                            {drawer.rows.map(row => <div key={`${row.accountId ?? 'all'}-${row.sender}-${row.sessionIndex}`} className="conversation-row">
                                <div className="row-main">
                                    <div className="sender">{row.sender}</div>
                                    <div className="meta">
                                        <span className="pill">封数 {row.emailCount}</span>
                                        {row.handlingStatus && <span className="pill">状态 {row.handlingStatus}</span>}
                                        <span className="pill">最近 {new Date(row.sessionEnd).toLocaleString('zh-CN')}</span>
                                    </div>
                                    <div className="subject">{row.latestSubject || '（无主题）'}</div>
                                    {row.latestPreview && <div className="preview">{row.latestPreview}</div>}
                                </div>
                                <div className="row-actions">
                                    <button type="button" className="btn-secondary" disabled={!row.latestEmailId} onClick={() => {
                                        if (!row.latestEmailId) return;
                                        const params = new URLSearchParams({ emailId: String(row.latestEmailId) });
                                        if (row.accountId !== null) params.set('accountId', String(row.accountId));
                                        window.location.href = `/?${params.toString()}`;
                                    }}>打开邮件</button>
                                </div>
                            </div>)}
                            {!drawer.rows.length && <div className="empty-state compact"><span>当前筛选区间内暂无未完成会话</span></div>}
                        </div>
                        {drawer.total > 50 && <div className="conversation-drawer-footer">
                            <button type="button" className="btn-secondary" disabled={drawer.page <= 1} onClick={() => void openIncomplete(Math.max(1, drawer.page - 1))}>上一页</button>
                            <div className="page-indicator">第 {drawer.page} 页</div>
                            <button type="button" className="btn-secondary" disabled={drawer.page * 50 >= drawer.total} onClick={() => void openIncomplete(drawer.page + 1)}>下一页</button>
                        </div>}
                    </>}
                </div>
            </div>
        </div>}
    </div>;
}
