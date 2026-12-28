import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Loader, RefreshCw, Settings } from 'lucide-react';
import { knowledgeQaApi } from '../api/knowledgeQa';
import type { KnowledgeBaseOption, KnowledgeMailboxConfig, KnowledgeQaApi } from '../api/knowledgeQa';
import { useAuthorization } from '../auth/authorization';
import './KnowledgeConfiguration.css';

interface KnowledgeConfigurationProps { api?: KnowledgeQaApi }
const MAX_KNOWLEDGE_BASES = 20;
const message = (error: unknown, fallback: string) => error instanceof Error && error.message ? error.message : fallback;

function MailboxRow({ mailbox, options, api }: { mailbox: KnowledgeMailboxConfig; options: KnowledgeBaseOption[]; api: KnowledgeQaApi }) {
    const [state, setState] = useState({ ids: mailbox.knowledgeBaseIds, enabled: mailbox.enabled });
    const savedRef = useRef(state);
    const busyRef = useRef(false);
    const [saving, setSaving] = useState(false);
    const [status, setStatus] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    useEffect(() => () => clearTimeout(timer.current), []);
    const { ids, enabled } = state;
    const known = new Set(options.map(option => option.id));
    const commit = async (next: { ids: string[]; enabled: boolean }) => {
        if (busyRef.current) return;
        busyRef.current = true; clearTimeout(timer.current);
        setState(next); setSaving(true); setStatus(null);
        try {
            await api.saveMailbox(mailbox.accountId, { knowledgeBaseIds: next.ids, enabled: next.enabled });
            savedRef.current = next; setStatus({ kind: 'ok', text: '已保存' });
            timer.current = setTimeout(() => setStatus(current => current?.kind === 'ok' ? null : current), 1500);
        } catch (error) { setState(savedRef.current); setStatus({ kind: 'error', text: message(error, '保存失败，请重试') }); }
        finally { busyRef.current = false; setSaving(false); }
    };
    const toggle = (id: string) => {
        const nextIds = ids.includes(id) ? ids.filter(value => value !== id) : [...ids, id];
        void commit({ ids: nextIds, enabled: enabled && nextIds.length > 0 });
    };
    const atMax = ids.length >= MAX_KNOWLEDGE_BASES;
    const noKb = ids.length === 0 && !enabled;
    return <li className="knowledge-config-row">
        <div className="knowledge-config-who">
            <div className="knowledge-config-code"><strong>{mailbox.externalCode || mailbox.name}</strong>
                <span className={`knowledge-config-pill${enabled ? ' is-on' : ''}`}><i />{enabled ? '已启用' : '未启用'}</span></div>
            <small>{mailbox.name}</small>
        </div>
        <div className="knowledge-config-chips">
            {options.map(option => { const on = ids.includes(option.id); return <button key={option.id} type="button" className="knowledge-config-chip" aria-pressed={on}
                disabled={saving || (!on && atMax)} onClick={() => toggle(option.id)}>{on && <Check size={14} />}{option.name}</button>; })}
            {ids.filter(id => !known.has(id)).map(id => <button key={id} type="button" className="knowledge-config-chip is-stale" aria-pressed="true"
                title="点击移除" disabled={saving} onClick={() => toggle(id)}>已不可用的知识库</button>)}
            {options.length === 0 && ids.length === 0 && <span className="knowledge-config-muted">还没有可选的知识库</span>}
        </div>
        <div className="knowledge-config-switch-wrap">
            {saving && <Loader size={12} className="knowledge-config-spin" aria-label="保存中" />}
            {!saving && status?.kind === 'ok' && <span role="status" className="knowledge-config-saved">{status.text}</span>}
            <span className="knowledge-config-switch-label">启用</span>
            <button type="button" role="switch" aria-checked={enabled} aria-label={`${mailbox.name} 启用`} className="knowledge-config-switch"
                disabled={saving || noKb} title={noKb ? '先选择知识库' : undefined} onClick={() => void commit({ ids, enabled: !enabled })}><i /></button>
        </div>
        {status?.kind === 'error' && <p role="alert" className="knowledge-config-row-error">{status.text}</p>}
    </li>;
}

export default function KnowledgeConfiguration({ api = knowledgeQaApi }: KnowledgeConfigurationProps) {
    const { hasPermission } = useAuthorization();
    const allowed = hasPermission('knowledge:config:manage');
    const [data, setData] = useState<{ mailboxes: KnowledgeMailboxConfig[]; options: KnowledgeBaseOption[] } | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [loading, setLoading] = useState(false);
    const load = useCallback(async (signal?: AbortSignal) => {
        setLoading(true); setError(null);
        try {
            const [mailboxes, options] = await Promise.all([api.mailboxes(signal), api.knowledgeBases(signal)]);
            if (!signal?.aborted) setData({ mailboxes, options });
        } catch (failure) { if (!signal?.aborted) setError(message(failure, '读取配置失败，请重试')); }
        finally { if (!signal?.aborted) setLoading(false); }
    }, [api]);
    useEffect(() => {
        if (!allowed) return;
        const request = new AbortController();
        queueMicrotask(() => { if (!request.signal.aborted) void load(request.signal); });
        return () => request.abort();
    }, [allowed, load]);

    if (!allowed) return <section className="knowledge-configuration" aria-label="知识库配置"><h2>知识库配置</h2><p role="alert" className="knowledge-config-muted">没有权限管理知识库配置。</p></section>;
    return <section className="knowledge-configuration" aria-label="知识库配置">
        <header className="knowledge-config-heading"><Settings size={18} /><h2>知识库配置</h2>
            <button type="button" className="knowledge-config-ghost" disabled={loading} onClick={() => void load()}><RefreshCw size={14} className={loading ? 'knowledge-config-spin' : undefined} />刷新</button></header>
        <p className="knowledge-config-intro">为每个邮箱选择要检索的知识库，回答只会从已选的知识库里查找。</p>
        <p className="knowledge-config-hint">在 WeKnora 共享知识空间里新建的知识库，点刷新后会出现在这里。</p>
        {error && <p className="knowledge-config-row-error" role="alert">{error}</p>}
        {loading && !data && <p role="status" className="knowledge-config-muted"><Loader size={14} className="knowledge-config-spin" />读取中…</p>}
        {data && (data.mailboxes.length === 0 ? <p role="status" className="knowledge-config-muted">还没有邮箱，请先在邮箱配置中添加。</p> :
            <ul className="knowledge-config-list">{data.mailboxes.map(mailbox => <MailboxRow key={mailbox.accountId} mailbox={mailbox} options={data.options} api={api} />)}</ul>)}
    </section>;
}
