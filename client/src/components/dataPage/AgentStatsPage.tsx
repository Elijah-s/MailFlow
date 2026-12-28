import { useCallback, useEffect, useRef, useState } from 'react';
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { AtSign, ChevronLeft, ChevronRight, ExternalLink, Forward, Loader, PauseCircle, Reply, StickyNote, TimerReset, X } from 'lucide-react';
import DateRangePicker from '../DateRangePicker';
import AgentWorkloadExportButton from '../AgentWorkloadExportButton';
import { DataPageTop, Hero, KpiRow, RankList, SectionLabel, StackBar } from './DataPage';
import { getCachedCategories } from '../../api/categoriesCache';
import { todayBeijing } from '../../utils/beijingCalendar';
import { chartTooltip, formatCount, formatShare } from './format';
import './AgentStatsPage.css';

// Hidden from this page by owner request; the special support account (id 2) counts as 支持组.
const HIDDEN_STAFF_NAMES = ['何丹丹', '杨明', '王奎', '鞠静'];
const SPECIAL_REPLY_OWNED_USER_ID = 2;
const DETAIL_LIMIT = 15;
const PENDING_LIMIT = 50;

type Range = { startDate: string; endDate: string };
type DetailMetric = 'handled' | 'assignedCompleted' | 'actualHandled';
interface Agent {
    id: number;
    username: string;
    displayName: string;
    role: string;
    department?: string;
    groupKind?: string | null;
    assignedTicketCount: number;
    completedAssignedTicketCount?: number;
    pendingTicketCount?: number;
    actualHandledTicketCount?: number;
    handledTicketCount: number;
}
interface SummaryTotals {
    assigned: number;
    completedAssigned: number;
    pendingAssigned: number;
    customerServiceAssigned: number;
    customerServiceCompletedAssigned: number;
    supportAssigned: number;
    supportCompletedAssigned: number;
    supportActualHandled: number;
    uniqueHandled: number;
}
interface Category { name: string; displayName: string; color?: string | null }
interface PersonRef { id: number; username?: string; displayName?: string }
interface TicketRow {
    ticketId: number;
    emailId: number;
    latestAssignedAt?: string | null;
    handledAt?: string | null;
    assignedTo?: PersonRef | null;
    handledBy?: PersonRef | null;
    email: {
        id: number;
        subject: string;
        from: string;
        receivedAt: string;
        folder?: string;
        category?: string | null;
        handlingStatus?: string | null;
        isReplied?: boolean;
        isForwarded?: boolean;
        notes?: string | null;
    };
}
interface Pagination { page: number; limit: number; total: number; totalPages: number }
interface AgentDetail {
    metric?: DetailMetric;
    summary: {
        assignedTicketCount: number;
        completedAssignedTicketCount?: number;
        actualHandledTicketCount?: number;
        handledTicketCount: number;
        pendingTicketCount?: number;
    };
    categoryDistribution: Array<{ name: string; displayName: string; count: number }>;
    statusDistribution: Record<string, number>;
    tickets: TicketRow[];
    pendingTickets?: TicketRow[];
    pagination: Pagination;
    pendingPagination?: Pagination;
}

const STATUS: Record<string, { label: string; color: string }> = {
    replied_closed: { label: '回复-完结', color: 'var(--dp-c1)' },
    replied_followup: { label: '回复-跟进', color: 'var(--dp-c2)' },
    pending_verification: { label: '等待核实', color: 'var(--dp-c3)' },
    on_hold: { label: '挂起', color: 'var(--dp-c4)' },
};
const shortTime = (value?: string | null) => (
    value
        ? new Date(value).toLocaleString('zh-CN', {
            timeZone: 'Asia/Shanghai',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
        })
        : '—'
);
// Super admins handle mail as 支持组 even when no group is set in 人员管理 (e.g. 孙晗).
const isSupport = (agent: Agent) => (
    agent.groupKind === 'support'
    || agent.groupKind === 'superadmin'
    || agent.department === 'support'
    || agent.role === 'superadmin'
    || agent.id === SPECIAL_REPLY_OWNED_USER_ID
);
const isStaff = (agent: Agent) => agent.groupKind === 'customer_service' || agent.department === 'agent' || isSupport(agent);
const handledByReply = (email?: TicketRow['email']) => Boolean(email && (email.isReplied || ['replied_closed', 'replied_followup', 'on_hold'].includes(email.handlingStatus || '')));

function params(range: Range, accountId: number | null, extra: Record<string, string> = {}) {
    const query = new URLSearchParams();
    if (range.startDate && range.endDate) { query.set('startDate', range.startDate); query.set('endDate', range.endDate); } else query.set('period', '30d');
    if (accountId !== null) query.set('accountId', String(accountId));
    for (const [key, value] of Object.entries(extra)) query.set(key, value);
    return query.toString();
}
async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
    const response = await fetch(path, {
        headers: { Authorization: `Bearer ${localStorage.getItem('token')}` },
        ...(signal ? { signal } : {}),
    });
    if (!response.ok) throw new Error('获取数据失败');
    return await response.json() as T;
}

function Pager({ page, totalPages, busy, onPage }: { page: number; totalPages: number; busy: boolean; onPage: (page: number) => void }) {
    if (totalPages <= 1) return null;
    return <div className="as-pager">
        <button type="button" className="dp-tool" disabled={page <= 1 || busy} onClick={() => onPage(page - 1)} aria-label="上一页"><ChevronLeft size={14} /></button>
        <span className="dp-num">{page} / {totalPages}</span>
        <button type="button" className="dp-tool" disabled={page >= totalPages || busy} onClick={() => onPage(page + 1)} aria-label="下一页"><ChevronRight size={14} /></button>
    </div>;
}

function personLabel(person?: PersonRef | null) {
    if (!person) return '';
    return person.displayName || person.username || `#${person.id}`;
}

function TicketTable({ rows, categoryLabel, pending }: { rows: TicketRow[]; categoryLabel: (name?: string | null) => string; pending?: boolean }) {
    if (!rows.length) return <p className="dp-empty">{pending ? '没有待处理工单' : '没有明细'}</p>;
    return <div className="as-table-wrap"><table className="dp-table as-tickets">
        <thead><tr><th>邮件</th><th>问题类型</th><th>状态</th><th>收件</th><th>{pending ? '指派' : '处理'}</th><th /></tr></thead>
        <tbody>{rows.map(row => {
            const email = row.email;
            const status = STATUS[email?.handlingStatus || ''];
            const assigneeText = personLabel(row.assignedTo);
            const handlerText = personLabel(row.handledBy);
            return <tr key={row.ticketId}>
                <td className="as-mail">
                    <strong>{email?.subject || '(无主题)'}</strong>
                    <span><AtSign size={11} />{email?.from || '—'}{email?.folder ? ` · ${email.folder}` : ''}</span>
                    <span className="as-flags">
                        {email?.isForwarded && <em><Forward size={11} />已转发</em>}
                        {!email?.isForwarded && ['replied_closed', 'replied_followup'].includes(email?.handlingStatus || '') && <em><Reply size={11} />已回复</em>}
                        {!email?.isForwarded && !email?.handlingStatus && handledByReply(email) && <em><Reply size={11} />已处理</em>}
                        {!email?.isForwarded && email?.handlingStatus === 'pending_verification' && <em><TimerReset size={11} />等待核实</em>}
                        {!email?.isForwarded && email?.handlingStatus === 'on_hold' && <em><PauseCircle size={11} />挂起</em>}
                        {email?.notes && <em title={email.notes}><StickyNote size={11} />已备注</em>}
                        {assigneeText && <em>负责人 {assigneeText}</em>}
                        {!pending && handlerText && <em>处理人 {handlerText}</em>}
                    </span>
                </td>
                <td>{categoryLabel(email?.category)}</td>
                <td>{status ? <><span className="dp-swatch" style={{ background: status.color }} />{status.label}</> : <span className="as-muted">{pending ? '待处理' : '未设置'}</span>}</td>
                <td className="dp-num">{shortTime(email?.receivedAt)}</td>
                <td className="dp-num">{shortTime(pending ? row.latestAssignedAt : row.handledAt || row.latestAssignedAt)}</td>
                <td><button type="button" className="dp-link" disabled={!email?.id} onClick={() => email?.id && window.open(`/?emailId=${email.id}`, '_blank', 'noopener,noreferrer')}>查看<ExternalLink size={11} /></button></td>
            </tr>;
        })}</tbody>
    </table></div>;
}

export default function AgentStatsPage({ accountId, canExport }: { accountId: number | null; canExport: boolean }) {
    const [range, setRange] = useState<Range>({ startDate: '', endDate: '' });
    const [agents, setAgents] = useState<Agent[]>([]);
    const [totals, setTotals] = useState<SummaryTotals | null>(null);
    const [trend, setTrend] = useState<Array<{ date: string; assigned: number; handled: number; completedAssigned?: number }>>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [categories, setCategories] = useState<Category[]>([]);
    const [selected, setSelected] = useState<{ id: number; name: string; support: boolean } | null>(null);
    const [detailMetric, setDetailMetric] = useState<DetailMetric>('handled');
    const [detail, setDetail] = useState<AgentDetail | null>(null);
    const [detailLoadedContext, setDetailLoadedContext] = useState<{ agentId: number; metric: DetailMetric } | null>(null);
    const [detailState, setDetailState] = useState<{ loading: boolean; error: string | null; page: number; pendingPage: number }>({ loading: false, error: null, page: 1, pendingPage: 1 });
    const detailRequestIdRef = useRef(0);
    const detailAbortRef = useRef<AbortController | null>(null);

    useEffect(() => {
        let cancelled = false;
        getCachedCategories()
            .then(data => { if (!cancelled) setCategories(data); })
            .catch(err => { if (!cancelled) console.error('Failed to fetch categories', err); });
        return () => { cancelled = true; };
    }, []);
    const categoryLabel = useCallback((name?: string | null) => categories.find(item => item.name === name)?.displayName || name || '未分类', [categories]);

    const loadAgents = useCallback(async (target: Range) => {
        setLoading(true); setError(null);
        try {
            const json = await getJson<{
                agents?: Agent[];
                totals?: SummaryTotals;
                dailyTrend?: Array<{ date: string; assigned: number; handled: number; completedAssigned?: number }>;
            }>(`/api/statistics/agents/summary?${params(target, accountId)}`);
            setAgents(json.agents || []);
            setTotals(json.totals || null);
            setTrend(json.dailyTrend || []);
        } catch (failure) { setError(failure instanceof Error ? failure.message : '获取客服数据失败'); } finally { setLoading(false); }
    }, [accountId]);

    const cancelPendingDetail = useCallback(() => {
        detailRequestIdRef.current += 1;
        detailAbortRef.current?.abort();
        detailAbortRef.current = null;
    }, []);

    useEffect(() => () => {
        cancelPendingDetail();
    }, [cancelPendingDetail]);

    const loadDetail = useCallback(async (agentId: number, page: number, pendingPage: number, target: Range, metric: DetailMetric = 'handled') => {
        detailAbortRef.current?.abort();
        const controller = new AbortController();
        detailAbortRef.current = controller;
        const requestId = ++detailRequestIdRef.current;

        setDetailState({ loading: true, error: null, page, pendingPage });
        try {
            const extra: Record<string, string> = {
                page: String(page),
                limit: String(DETAIL_LIMIT),
                pendingPage: String(pendingPage),
                pendingLimit: String(PENDING_LIMIT),
            };
            if (metric !== 'handled') extra.metric = metric;
            const nextDetail = await getJson<AgentDetail>(
                `/api/statistics/agents/${agentId}/detail?${params(target, accountId, extra)}`,
                controller.signal,
            );
            if (requestId !== detailRequestIdRef.current || controller.signal.aborted) return;
            setDetail(nextDetail);
            setDetailLoadedContext({ agentId, metric });
            setDetailState(state => ({ ...state, loading: false, error: null }));
        } catch (failure) {
            if (requestId !== detailRequestIdRef.current || controller.signal.aborted) return;
            setDetailState(state => ({
                ...state,
                loading: false,
                error: failure instanceof Error ? failure.message : '获取客服详情失败',
            }));
        }
    }, [accountId]);

    useEffect(() => {
        if (accountId === null) return;
        cancelPendingDetail();
        setSelected(null);
        setDetail(null);
        setDetailLoadedContext(null);
        queueMicrotask(() => { void loadAgents(range); });
        // Range changes reload explicitly in changeRange.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [accountId]);

    const changeRange = (startDate: string, endDate: string) => {
        const next = startDate && endDate && startDate > endDate ? { startDate: endDate, endDate: startDate } : { startDate, endDate };
        setRange(next);
        void loadAgents(next);
        if (selected) void loadDetail(selected.id, 1, 1, next, detailMetric);
    };
    const openAgent = (agent: Agent) => {
        cancelPendingDetail();
        setSelected({ id: agent.id, name: agent.displayName || agent.username, support: isSupport(agent) });
        setDetailMetric('handled');
        setDetail(null);
        setDetailLoadedContext(null);
        void loadDetail(agent.id, 1, 1, range, 'handled');
    };
    const switchDetailMetric = (nextMetric: DetailMetric) => {
        if (!selected || nextMetric === detailMetric) return;
        setDetailMetric(nextMetric);
        void loadDetail(selected.id, 1, detailState.pendingPage, range, nextMetric);
    };
    const closeAgent = useCallback(() => {
        cancelPendingDetail();
        setSelected(null);
        setDetail(null);
        setDetailLoadedContext(null);
    }, [cancelPendingDetail]);

    useEffect(() => {
        if (!selected) return;
        const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') closeAgent(); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [selected, closeAgent]);

    const agentGroup = agents.filter(agent => !isSupport(agent) && isStaff(agent));
    const fallbackAgentAssigned = agentGroup.reduce((sum, agent) => sum + (Number(agent.assignedTicketCount) || 0), 0);
    const fallbackAgentCompleted = agentGroup.reduce((sum, agent) => sum + (Number(agent.completedAssignedTicketCount ?? agent.handledTicketCount) || 0), 0);
    const fallbackSupportAssigned = agents.filter(isSupport).reduce((sum, agent) => sum + (Number(agent.assignedTicketCount) || 0), 0);
    const fallbackSupportCompleted = agents.filter(isSupport).reduce((sum, agent) => sum + (Number(agent.completedAssignedTicketCount) || 0), 0);
    const fallbackSupportActualHandled = agents.filter(isSupport).reduce((sum, agent) => sum + (Number(agent.actualHandledTicketCount ?? agent.handledTicketCount) || 0), 0);

    const assignedTotal = totals ? totals.assigned : (fallbackAgentAssigned + fallbackSupportAssigned);
    const csAssigned = totals ? totals.customerServiceAssigned : fallbackAgentAssigned;
    const csCompleted = totals ? totals.customerServiceCompletedAssigned : fallbackAgentCompleted;
    const supportAssigned = totals ? totals.supportAssigned : fallbackSupportAssigned;
    const supportCompleted = totals ? totals.supportCompletedAssigned : fallbackSupportCompleted;
    const supportActualHandled = totals ? totals.supportActualHandled : fallbackSupportActualHandled;
    const uniqueHandledTotal = totals ? totals.uniqueHandled : (fallbackAgentCompleted + fallbackSupportActualHandled);

    const active = agents.filter(agent => isStaff(agent) && (
        (Number(agent.actualHandledTicketCount ?? agent.handledTicketCount) || 0) > 0
        || (Number(agent.completedAssignedTicketCount) || 0) > 0
    )).length;

    const roster = agents
        .filter(agent => isStaff(agent) && !HIDDEN_STAFF_NAMES.includes(agent.displayName))
        .sort((a, b) => Number(isSupport(a)) - Number(isSupport(b)) || (Number(b.handledTicketCount) || 0) - (Number(a.handledTicketCount) || 0));
    const maxLoad = Math.max(1, ...roster.map(agent => Math.max(
        Number(agent.assignedTicketCount) || 0,
        Number(agent.handledTicketCount) || 0,
        Number(agent.actualHandledTicketCount) || 0,
    )));

    const tools = <>
        <AgentWorkloadExportButton accountId={accountId} startDate={range.startDate} endDate={range.endDate} canExport={canExport} />
        <DateRangePicker startDate={range.startDate} endDate={range.endDate} onChange={changeRange} maxDate={todayBeijing()} align="right" variant="compact" />
    </>;

    const detailCompletedAssigned = Number(detail?.summary.completedAssignedTicketCount ?? detail?.summary.handledTicketCount) || 0;
    const detailActualHandled = Number(detail?.summary.actualHandledTicketCount ?? detail?.summary.handledTicketCount) || 0;
    const detailAssigned = Number(detail?.summary.assignedTicketCount) || 0;
    const detailPending = Number(detail?.summary.pendingTicketCount) || 0;
    const showDetailMetricToggle = Boolean(detail && selected);
    const showingCurrentMetricTickets = Boolean(
        detail
        && selected
        && !detailState.error
        && detailLoadedContext?.agentId === selected.id
        && detailLoadedContext?.metric === detailMetric
    );
    const secondaryMetric: DetailMetric = selected?.support ? 'assignedCompleted' : 'actualHandled';
    const detailListTitle = detailMetric === 'assignedCompleted'
        ? '指派已完成工单'
        : (detailMetric === 'actualHandled' || selected?.support ? '本人实际处理工单' : '指派已完成工单');

    return <div className="dp fade-in">
        <DataPageTop title="客服数据" meta={range.startDate ? `${range.startDate} – ${range.endDate}` : '近 30 天'} tools={tools} />
        {error && <p className="dp-empty">{error} <button type="button" className="dp-link" onClick={() => void loadAgents(range)}>重试</button></p>}
        {loading && !agents.length && !error && <p className="dp-empty"><Loader size={14} className="spin" /> 加载客服数据中…</p>}

        {(agents.length > 0 || !loading) && !error && <>
            <Hero value={formatCount(uniqueHandledTotal)} unit="个工单已处理（去重）">
                周期内指派 <b>{formatCount(assignedTotal)}</b> 个。客服组指派 <b>{formatCount(csAssigned)}</b> 个、完成 <b>{formatCount(csCompleted)}</b> 个（完成率 <b>{csAssigned ? formatShare(csCompleted, csAssigned) : '—'}</b>）；
                {supportAssigned > 0 && <>支持组指派 <b>{formatCount(supportAssigned)}</b> 个、完成 <b>{formatCount(supportCompleted)}</b> 个（完成率 <b>{formatShare(supportCompleted, supportAssigned)}</b>）；</>}
                支持组本人处理 <b>{formatCount(supportActualHandled)}</b> 个。<b>{active}</b> 位同事有处理记录。
            </Hero>

            <section className="dp-section">
                <SectionLabel title="每日指派与处理" meta="实线为每日去重处理 · 虚线为每日指派" />
                <div className="dp-chart">
                    <ResponsiveContainer width="100%" height="100%">
                        <LineChart data={trend} margin={{ top: 8, right: 4, left: -16, bottom: 0 }}>
                            <CartesianGrid vertical={false} stroke="var(--dp-line)" />
                            <XAxis dataKey="date" tickFormatter={value => String(value).slice(5)} tickLine={false} axisLine={false} fontSize={12} stroke="var(--dp-muted)" minTickGap={24} />
                            <YAxis tickLine={false} axisLine={false} fontSize={12} stroke="var(--dp-muted)" allowDecimals={false} />
                            <Tooltip {...chartTooltip} formatter={(value, name) => [value ?? 0, name === 'assigned' ? '指派' : '去重处理']} />
                            <Line type="monotone" dataKey="assigned" stroke="var(--dp-muted)" strokeDasharray="3 4" strokeWidth={1.5} dot={false} isAnimationActive={false} />
                            <Line type="monotone" dataKey="handled" stroke="var(--dp-accent)" strokeWidth={2.2} dot={false} isAnimationActive={false} />
                        </LineChart>
                    </ResponsiveContainer>
                </div>
            </section>

            <section className="dp-section as-roster">
                <SectionLabel title="每位同事" meta={`${roster.length} 人 · 灰框为指派，蓝条为已处理（客服计指派完成、支持组计本人处理）· 点击一行看明细`} />
                <div className="as-table-wrap"><table className="dp-table">
                    <thead><tr><th>同事</th><th>小组</th><th className="is-num">指派</th><th className="is-num">已处理</th><th className="as-bar-col">工作量</th><th className="is-num">指派完成率</th></tr></thead>
                    <tbody>{roster.map(agent => {
                        const support = isSupport(agent);
                        const assigned = Number(agent.assignedTicketCount) || 0;
                        const completedAssigned = Number(agent.completedAssignedTicketCount ?? (support ? 0 : agent.handledTicketCount)) || 0;
                        const handledDisplay = Number(support ? (agent.actualHandledTicketCount ?? agent.handledTicketCount) : completedAssigned) || 0;
                        return <tr key={agent.id} className="as-row" tabIndex={0} onClick={() => openAgent(agent)} onKeyDown={event => { if (event.key === 'Enter') openAgent(agent); }}>
                            <td><strong>{agent.displayName || agent.username}</strong></td>
                            <td className="as-muted">{support ? '支持组' : '客服'}</td>
                            <td className="is-num">{formatCount(assigned)}</td>
                            <td className="is-num"><strong>{formatCount(handledDisplay)}</strong></td>
                            <td className="as-bar-col"><span className="as-bars">
                                {(!support || assigned > 0) && <i className="is-assigned" style={{ width: `${assigned / maxLoad * 100}%` }} />}
                                <i className="is-handled" style={{ width: `${handledDisplay / maxLoad * 100}%` }} />
                            </span></td>
                            <td className="is-num">
                                {assigned > 0
                                    ? formatShare(completedAssigned, assigned)
                                    : <span className="as-muted">{support ? '—' : '—'}</span>}
                            </td>
                        </tr>;
                    })}</tbody>
                </table></div>
                {!roster.length && <p className="dp-empty">这段时间没有客服数据</p>}
            </section>
        </>}

        {selected && <div className="as-sheet-backdrop" onClick={closeAgent} role="presentation">
            <aside className="as-sheet dp" onClick={event => event.stopPropagation()} aria-label={`${selected.name} 的明细`}>
                <DataPageTop title={selected.name} meta={range.startDate ? `${range.startDate} – ${range.endDate}` : '近 30 天'}
                    tools={<button type="button" className="dp-tool" aria-label="关闭" onClick={closeAgent}><X size={14} /></button>} />
                {detailState.error && <p className="dp-empty">{detailState.error} <button type="button" className="dp-link" onClick={() => void loadDetail(selected.id, detailState.page, detailState.pendingPage, range, detailMetric)}>重试</button></p>}
                {!detail && detailState.loading && <p className="dp-empty"><Loader size={14} className="spin" /> 加载中…</p>}
                {detail && <>
                    <div className="as-sheet-kpis"><KpiRow items={[
                        { key: 'assigned', label: '周期内指派', value: formatCount(detailAssigned) },
                        { key: 'completedAssigned', label: '指派已完成', value: formatCount(detailCompletedAssigned) },
                        { key: 'actualHandled', label: '本人实际处理', value: formatCount(detailActualHandled) },
                        { key: 'pending', label: '周期内指派待处理', value: <span className={detailPending ? 'as-warn' : undefined}>{formatCount(detailPending)}</span> },
                    ]} /></div>
                    <div className="dp-cols is-even as-sheet-cols">
                        <section className="dp-section"><SectionLabel title="问题类型" />
                            {detail.categoryDistribution?.length ? <RankList limit={8} items={detail.categoryDistribution.map(item => ({ key: item.name || item.displayName, label: item.displayName || categoryLabel(item.name), value: Number(item.count) || 0 })).sort((a, b) => b.value - a.value)} />
                                : <p className="dp-empty">暂无数据</p>}</section>
                        <section className="dp-section"><SectionLabel title="处理状态" />
                            {Object.values(detail.statusDistribution || {}).some(value => Number(value) > 0)
                                ? <StackBar items={Object.entries(STATUS).map(([key, item]) => ({ key, label: item.label, color: item.color, value: Number(detail.statusDistribution?.[key]) || 0 }))} />
                                : <p className="dp-empty">暂无已设置处理状态的数据</p>}</section>
                    </div>
                    {detailPending > 0 && <section className="dp-section as-sheet-block">
                        <SectionLabel title="周期内指派待处理工单" meta={`${formatCount(detailPending)} 个`} />
                        <TicketTable rows={detail.pendingTickets || []} categoryLabel={categoryLabel} pending />
                        <Pager page={detailState.pendingPage} totalPages={detail.pendingPagination?.totalPages || 1} busy={detailState.loading}
                            onPage={next => void loadDetail(selected.id, detailState.page, next, range, detailMetric)} />
                    </section>}
                    <section className="dp-section as-sheet-block">
                        <div className="as-sheet-list-header">
                            <SectionLabel
                                title={detailListTitle}
                                meta={showingCurrentMetricTickets ? `${formatCount(Number(detail.pagination?.total) || 0)} 个` : undefined}
                            />
                            {showDetailMetricToggle && (
                                <div className="as-metric-tabs" role="tablist" aria-label="明细口径切换">
                                    <button
                                        type="button"
                                        role="tab"
                                        aria-selected={detailMetric === 'handled'}
                                        className={`as-metric-tab${detailMetric === 'handled' ? ' is-active' : ''}`}
                                        onClick={() => switchDetailMetric('handled')}
                                    >
                                        {selected.support ? '本人实际处理' : '指派已完成'}（{formatCount(selected.support ? detailActualHandled : detailCompletedAssigned)}）
                                    </button>
                                    <button
                                        type="button"
                                        role="tab"
                                        aria-selected={detailMetric === secondaryMetric}
                                        className={`as-metric-tab${detailMetric === secondaryMetric ? ' is-active' : ''}`}
                                        onClick={() => switchDetailMetric(secondaryMetric)}
                                    >
                                        {selected.support ? '指派已完成' : '本人实际处理'}（{formatCount(selected.support ? detailCompletedAssigned : detailActualHandled)}）
                                    </button>
                                </div>
                            )}
                        </div>
                        {showingCurrentMetricTickets ? (
                            <>
                                <TicketTable rows={detail.tickets || []} categoryLabel={categoryLabel} />
                                <Pager page={detailState.page} totalPages={detail.pagination?.totalPages || 1} busy={detailState.loading}
                                    onPage={next => void loadDetail(selected.id, next, detailState.pendingPage, range, detailMetric)} />
                            </>
                        ) : detailState.loading ? (
                            <p className="dp-empty"><Loader size={14} className="spin" /> 加载中…</p>
                        ) : null}
                    </section>
                </>}
            </aside>
        </div>}
    </div>;
}
