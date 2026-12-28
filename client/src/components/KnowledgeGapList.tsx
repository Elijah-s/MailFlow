import { useCallback, useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Lightbulb, LoaderCircle, RefreshCw } from 'lucide-react';
import type { KnowledgeAdminApi, KnowledgeGapGrouping, KnowledgeGapStatus, KnowledgeGapTopic } from '../api/knowledgeAdmin';
import type { KnowledgeBaseOption } from '../api/knowledgeQa';

interface KnowledgeGapListProps {
    api: KnowledgeAdminApi;
    onFill: (topic: KnowledgeGapTopic) => void;
}
const STATUS_TABS: { value: KnowledgeGapStatus; label: string }[] = [
    { value: 'open', label: '待补充' }, { value: 'resolved', label: '已解决' }, { value: 'ignored', label: '已忽略' },
];
const GROUPING_TEXT: Record<KnowledgeGapGrouping['status'], string> = {
    idle: '', running: '正在整理…', completed: '', deferred: 'AI 服务繁忙，稍后会继续整理', failed: '整理失败，请稍后重试',
};
const shortBaseName = (name: string) => name.replace(/\s*知识库\s*$/, '') || name;
const errorText = (error: unknown) => error instanceof Error && error.message ? error.message : '读取缺口清单失败，请重试';

function relativeDay(value: string) {
    const days = Math.floor((Date.now() - new Date(value).getTime()) / 86_400_000);
    if (days <= 0) return '今天';
    if (days === 1) return '昨天';
    return `${days} 天前`;
}

export default function KnowledgeGapList({ api, onFill }: KnowledgeGapListProps) {
    const [status, setStatus] = useState<KnowledgeGapStatus>('open');
    const [topics, setTopics] = useState<KnowledgeGapTopic[]>([]);
    const [grouping, setGrouping] = useState<KnowledgeGapGrouping | null>(null);
    const [bases, setBases] = useState<KnowledgeBaseOption[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [acting, setActing] = useState<string | null>(null);
    const [expanded, setExpanded] = useState<string | null>(null);
    const [version, setVersion] = useState(0);

    useEffect(() => {
        const request = new AbortController();
        queueMicrotask(() => { if (!request.signal.aborted) { setLoading(true); setError(null); } });
        Promise.all([api.gaps(status, request.signal), api.knowledgeBases(request.signal)]).then(([result, options]) => {
            if (request.signal.aborted) return;
            setTopics(result.topics); setGrouping(result.grouping); setBases(options);
        }).catch(failure => { if (!request.signal.aborted) setError(errorText(failure)); })
            .finally(() => { if (!request.signal.aborted) setLoading(false); });
        return () => request.abort();
    }, [api, status, version]);

    // The server reports progress only through the list; poll while a run is in flight.
    useEffect(() => {
        if (grouping?.status !== 'running') return;
        const timer = setTimeout(() => setVersion(value => value + 1), 3000);
        return () => clearTimeout(timer);
    }, [grouping]);

    const regroup = useCallback(() => {
        setError(null);
        api.regroupGaps().then(() => { setGrouping(previous => ({ ...(previous || { lastRunAt: null, error: null }), status: 'running' })); setVersion(value => value + 1); })
            .catch(failure => setError(errorText(failure)));
    }, [api]);

    const act = (topic: KnowledgeGapTopic, action: 'ignore' | 'resolve' | 'reopen') => {
        setActing(topic.id); setError(null);
        api.gapAction(topic.id, action).then(() => setVersion(value => value + 1))
            .catch(failure => setError(errorText(failure))).finally(() => setActing(null));
    };

    const baseName = (id: string) => shortBaseName(bases.find(base => base.id === id)?.name || '');
    const running = grouping?.status === 'running';
    const note = grouping ? GROUPING_TEXT[grouping.status] : '';
    return <div className="ka-gaps">
        <div className="ka-gaps-toolbar">
            <div className="ka-file-mode" role="group" aria-label="缺口状态">{STATUS_TABS.map(item => <button key={item.value} type="button"
                aria-pressed={status === item.value} onClick={() => setStatus(item.value)}>{item.label}</button>)}</div>
            <span className="ka-gaps-note">{note || (grouping?.lastRunAt ? `上次整理：${new Date(grouping.lastRunAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}` : '每晚 3 点自动整理')}</span>
            <button type="button" className="ka-ghost" disabled={running} onClick={regroup}>
                {running ? <LoaderCircle size={14} className="ka-spin" /> : <RefreshCw size={14} />}立即整理</button>
        </div>
        <p className="ka-gaps-intro">客服在知识库里没查到、查得不准或点了"没帮助"的问题，会按主题归类在这里。补充后，下次就能查到。</p>
        {error && <p className="ka-error" role="alert">{error}</p>}
        {loading && topics.length === 0 ? <p className="ka-working" role="status"><LoaderCircle size={14} className="ka-spin" />读取中…</p>
            : topics.length === 0 ? <div className="ka-gaps-empty"><Lightbulb size={20} /><p>{status === 'open' ? '暂时没有待补充的缺口' : status === 'resolved' ? '还没有已解决的缺口' : '没有已忽略的缺口'}</p></div>
                : <ul className="ka-gap-list" aria-label="缺口主题">{topics.map(topic => {
                    const open = expanded === topic.id;
                    return <li key={topic.id} className="ka-gap">
                        <div className="ka-gap-main">
                            <button type="button" className="ka-gap-title" aria-expanded={open} onClick={() => setExpanded(open ? null : topic.id)}>
                                {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}<span>{topic.title}</span></button>
                            <span className="ka-pill">{baseName(topic.knowledgeBaseId) || '未知业务线'}</span>
                            <span className="ka-gap-count">{topic.signalCount} 次</span>
                            <span className="ka-gap-time">{relativeDay(topic.lastSeenAt)}</span>
                            <span className="ka-gap-actions">
                                {topic.status === 'open' && <>
                                    <button type="button" className="ka-primary" disabled={acting === topic.id} onClick={() => onFill(topic)}>去补充</button>
                                    <button type="button" className="ka-ghost" disabled={acting === topic.id} onClick={() => act(topic, 'resolve')}>已解决</button>
                                    <button type="button" className="ka-ghost" disabled={acting === topic.id} onClick={() => act(topic, 'ignore')}>忽略</button></>}
                                {topic.status !== 'open' && <button type="button" className="ka-ghost" disabled={acting === topic.id} onClick={() => act(topic, 'reopen')}>
                                    {topic.status === 'ignored' ? '恢复' : '重新打开'}</button>}
                            </span>
                        </div>
                        {open && <ul className="ka-gap-samples" aria-label="客服问过的问题">{topic.sampleQuestions.map((question, index) => <li key={index}>{question}</li>)}
                            {topic.suggestedFileName && <li className="ka-gap-file">建议补充到：{topic.suggestedFileName.replace(/\.md$/i, '')}</li>}</ul>}
                    </li>;
                })}</ul>}
    </div>;
}
