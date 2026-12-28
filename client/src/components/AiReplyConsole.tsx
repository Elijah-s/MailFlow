import { useEffect, useMemo, useState } from 'react';
import { LoaderCircle, Sparkles } from 'lucide-react';
import { api as mainApi } from '../api/client';
import { replySuggestionsApi } from '../api/replySuggestions';
import type { ReplySuggestionMailboxSetting, ReplySuggestionOverviewGroup, ReplySuggestionsApi } from '../api/replySuggestions';
import './AiReplyConsole.css';

interface AiReplyConsoleProps { api?: ReplySuggestionsApi; loadCategories?: () => Promise<{ name: string; displayName: string }[]> }
type Tab = 'overview' | 'settings';
const errorText = (error: unknown) => error instanceof Error && error.message ? error.message : '读取失败，请重试';
const percent = (part: number, whole: number) => whole ? `${Math.round(part / whole * 100)}%` : '—';

function sumGroups(groups: ReplySuggestionOverviewGroup[]) {
    const total = { suggestions: 0, full: 0, decided: 0, unchanged: 0, edited: 0, ignored: 0, compared: 0, matched: 0, tokens: 0,
        judged: 0, sameYes: 0, sameYesPartial: 0, usable: 0, invented: 0 };
    for (const group of groups) {
        const o = group.outcomes;
        total.suggestions += group.suggestions; total.full += group.coverage.full; total.tokens += group.totalTokens;
        total.decided += o.unchanged + o.edited + o.rewritten + o.used + o.not_used + o.rejected;
        total.unchanged += o.unchanged; total.edited += o.edited + o.used; total.ignored += o.rewritten + o.not_used + o.rejected;
        total.compared += group.categoryCompared; total.matched += group.categoryMatched;
        total.judged += group.agreement.judged; total.sameYes += group.agreement.sameHandlingYes;
        total.sameYesPartial += group.agreement.sameHandlingYesPartial; total.usable += group.agreement.usable; total.invented += group.agreement.invented;
    }
    return total;
}

function Overview({ api, mailboxes, categoryLabel }: { api: ReplySuggestionsApi; mailboxes: ReplySuggestionMailboxSetting[]; categoryLabel: (name: string) => string }) {
    const [days, setDays] = useState<7 | 30>(7);
    const [groups, setGroups] = useState<ReplySuggestionOverviewGroup[] | null>(null);
    const [error, setError] = useState<string | null>(null);
    useEffect(() => {
        const request = new AbortController();
        queueMicrotask(() => { if (!request.signal.aborted) { setGroups(null); setError(null); } });
        api.overview(days, request.signal).then(value => { if (!request.signal.aborted) setGroups(value.groups); })
            .catch(failure => { if (!request.signal.aborted) setError(errorText(failure)); });
        return () => request.abort();
    }, [api, days]);
    const total = useMemo(() => sumGroups(groups || []), [groups]);
    const mailboxName = (id: number) => mailboxes.find(item => item.accountId === id)?.name || `邮箱 ${id}`;
    const rows = [...(groups || [])].sort((a, b) => a.accountId - b.accountId || b.suggestions - a.suggestions);
    return <div className="arc-section">
        <div className="arc-toolbar">
            <div className="arc-segment" role="group" aria-label="统计周期">{([7, 30] as const).map(value => <button key={value} type="button"
                aria-pressed={days === value} onClick={() => setDays(value)}>近 {value} 天</button>)}</div>
            <p className="arc-hint">"原样采用"指客服插入后几乎没改就发送；它是以后判断哪些问题可以自动回复的依据。影子评估比较 AI 草稿与客服实际处理是否一致。</p>
        </div>
        {error && <p className="arc-error" role="alert">{error}</p>}
        {!groups && !error && <p className="arc-muted" role="status"><LoaderCircle size={14} className="arc-spin" />读取中…</p>}
        {groups && <>
            <div className="arc-stats" aria-label="汇总">
                <div><small>建议回复</small><strong>{total.suggestions}</strong></div>
                <div><small>知识库完整覆盖</small><strong>{percent(total.full, total.suggestions)}</strong></div>
                <div><small>原样采用</small><strong>{percent(total.unchanged, total.decided)}</strong></div>
                <div><small>修改后采用</small><strong>{percent(total.edited, total.decided)}</strong></div>
                <div><small>分类判断准确</small><strong>{percent(total.matched, total.compared)}</strong></div>
            </div>
            {rows.length === 0 ? <p className="arc-muted">这段时间还没有建议回复。在"设置"里为邮箱开启后，新来信会自动生成。</p>
                : <table className="arc-table">
                    <thead><tr><th>邮箱</th><th>问题分类</th><th>建议数</th><th>完整覆盖</th><th>原样采用</th><th>修改后采用</th><th>未采用</th><th>分类准确</th>
                        <th>已评估</th><th>处理一致</th><th>一致或部分</th><th>可直接用</th><th>编造事实</th></tr></thead>
                    <tbody>{rows.map(group => {
                        const o = group.outcomes;
                        const a = group.agreement;
                        const decided = o.unchanged + o.edited + o.rewritten + o.used + o.not_used + o.rejected;
                        return <tr key={`${group.accountId}:${group.category}`}>
                            <td>{mailboxName(group.accountId)}</td><td>{categoryLabel(group.category)}</td><td>{group.suggestions}</td>
                            <td>{percent(group.coverage.full, group.suggestions)}</td><td>{percent(o.unchanged, decided)}</td>
                            <td>{percent(o.edited + o.used, decided)}</td><td>{percent(o.rewritten + o.not_used + o.rejected, decided)}</td>
                            <td>{percent(group.categoryMatched, group.categoryCompared)}</td>
                            <td>{a.judged}</td><td>{percent(a.sameHandlingYes, a.judged)}</td><td>{percent(a.sameHandlingYesPartial, a.judged)}</td>
                            <td>{percent(a.usable, a.judged)}</td><td>{percent(a.invented, a.judged)}</td>
                        </tr>;
                    })}</tbody>
                </table>}
        </>}
    </div>;
}

function Settings({ api, enabled, modelConfigured, mailboxes, onChange }: { api: ReplySuggestionsApi; enabled: boolean; modelConfigured: boolean; mailboxes: ReplySuggestionMailboxSetting[];
    onChange: (next: ReplySuggestionMailboxSetting) => void }) {
    const [saving, setSaving] = useState<number | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [caps, setCaps] = useState<Record<number, string>>({});
    const save = (item: ReplySuggestionMailboxSetting, patch: Partial<ReplySuggestionMailboxSetting>) => {
        const next = { ...item, ...patch };
        setSaving(item.accountId); setError(null);
        api.updateSettings({ accountId: next.accountId, suggestionsEnabled: next.suggestionsEnabled, dailyCap: next.dailyCap })
            .then(saved => onChange({ ...next, ...saved })).catch(failure => setError(errorText(failure))).finally(() => setSaving(null));
    };
    return <div className="arc-section">
        {!modelConfigured && <p className="arc-banner" role="status">还没有为 AI 建议回复选择模型。请先到 AI 控制中心 → AI 建议回复 选择服务商和模型，否则开启邮箱后也不会生成建议。</p>}
        {!enabled && <p className="arc-banner" role="status">建议回复的总开关还没打开（需要在服务器上开启），这里的设置会先保存，打开后生效。</p>}
        <p className="arc-hint">开启后，这个邮箱的新来信会在后台自动准备一条建议回复，客服确认后才会发送，系统不会自己发信。</p>
        {error && <p className="arc-error" role="alert">{error}</p>}
        <ul className="arc-mailboxes">{mailboxes.map(item => <li key={item.accountId}>
            <span className="arc-mailbox">{item.name}</span>
            <label className="arc-cap">每日上限
                <input type="number" min={1} max={10000} aria-label={`${item.name} 每日上限`} disabled={saving === item.accountId}
                    value={caps[item.accountId] ?? String(item.dailyCap)} onChange={event => setCaps(value => ({ ...value, [item.accountId]: event.target.value }))}
                    onBlur={() => {
                        const value = Number.parseInt(caps[item.accountId] ?? '', 10);
                        if (Number.isInteger(value) && value >= 1 && value <= 10000 && value !== item.dailyCap) save(item, { dailyCap: value });
                        else setCaps(current => { const copy = { ...current }; delete copy[item.accountId]; return copy; });
                    }} /> 封</label>
            <button type="button" role="switch" className="arc-switch" aria-checked={item.suggestionsEnabled} aria-label={`${item.name} 建议回复`}
                disabled={saving === item.accountId} onClick={() => save(item, { suggestionsEnabled: !item.suggestionsEnabled })}><i /></button>
        </li>)}</ul>
    </div>;
}

// Module-level default: an inline arrow would be a new function every render and re-run the load effect forever.
const loadMainCategories = () => mainApi.getCategories();

export default function AiReplyConsole({ api = replySuggestionsApi, loadCategories = loadMainCategories }: AiReplyConsoleProps) {
    const [tab, setTab] = useState<Tab>('overview');
    const [settings, setSettings] = useState<{ enabled: boolean; modelConfigured?: boolean; mailboxes: ReplySuggestionMailboxSetting[] } | null>(null);
    const [categories, setCategories] = useState<{ name: string; displayName: string }[]>([]);
    const [error, setError] = useState<string | null>(null);
    useEffect(() => {
        const request = new AbortController();
        api.settings(request.signal).then(value => { if (!request.signal.aborted) setSettings(value); })
            .catch(failure => { if (!request.signal.aborted) setError(errorText(failure)); });
        loadCategories().then(value => { if (!request.signal.aborted) setCategories(value); }).catch(() => { /* fall back to raw names */ });
        return () => request.abort();
    }, [api, loadCategories]);
    const categoryLabel = (name: string) => categories.find(item => item.name === name)?.displayName || name;
    return <section className="ai-reply-console" aria-label="AI 回复">
        <header className="arc-header"><h1><Sparkles size={20} />AI 回复</h1>
            <div className="arc-tabs" role="tablist" aria-label="AI 回复功能">
                <button type="button" role="tab" aria-selected={tab === 'overview'} onClick={() => setTab('overview')}>概览</button>
                <button type="button" role="tab" aria-selected={tab === 'settings'} onClick={() => setTab('settings')}>设置</button></div></header>
        {error && <p className="arc-error" role="alert">{error}</p>}
        {settings && (tab === 'overview' ? <Overview api={api} mailboxes={settings.mailboxes} categoryLabel={categoryLabel} />
            : <Settings api={api} enabled={settings.enabled} modelConfigured={settings.modelConfigured !== false} mailboxes={settings.mailboxes}
                onChange={next => setSettings(current => current && { ...current, mailboxes: current.mailboxes.map(item => item.accountId === next.accountId ? next : item) })} />)}
    </section>;
}
