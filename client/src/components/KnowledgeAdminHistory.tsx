import { useEffect, useState } from 'react';
import { LoaderCircle, RotateCcw } from 'lucide-react';
import type { KnowledgeAdminApi, KnowledgeAdminDocument, KnowledgeAdminRevision, KnowledgeAdminStatus } from '../api/knowledgeAdmin';

interface KnowledgeAdminHistoryProps {
    api: KnowledgeAdminApi; knowledgeBaseId: string; document: KnowledgeAdminDocument; version: number; busy: boolean;
    onRollback: (id: string, fileName: string) => void;
}
const STATUS: Record<KnowledgeAdminStatus, string> = { draft: '待确认', publishing: '入库中', published: '已入库', failed: '未完成', discarded: '已放弃' };

export default function KnowledgeAdminHistory({ api, knowledgeBaseId, document, version, busy, onRollback }: KnowledgeAdminHistoryProps) {
    const [revisions, setRevisions] = useState<KnowledgeAdminRevision[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [refresh, setRefresh] = useState(0);
    useEffect(() => {
        const request = new AbortController();
        queueMicrotask(() => { if (!request.signal.aborted) { setLoading(true); setError(null); } });
        api.revisions(knowledgeBaseId, document.fileName, request.signal).then(items => {
            if (!request.signal.aborted) setRevisions(items);
        }).catch(failure => { if (!request.signal.aborted) setError(failure instanceof Error ? failure.message : '读取历史失败，请重试'); })
            .finally(() => { if (!request.signal.aborted) setLoading(false); });
        return () => request.abort();
    }, [api, knowledgeBaseId, document.fileName, version, refresh]);
    return <div className="ka-history-body">
        <p className="ka-muted ka-history-intro">恢复会先生成差异，确认后再入库。</p>
        {document.readOnly && <p className="ka-readonly-note">官网资料为只读，请通过重新抓取更新。</p>}
        {loading && <p className="ka-working" role="status"><LoaderCircle size={14} className="ka-spin" />读取历史中…</p>}
        {error && <div className="ka-error" role="alert">{error}<button type="button" className="ka-ghost" onClick={() => setRefresh(value => value + 1)}>重试</button></div>}
        {!loading && !error && (revisions.length ? <ol className="ka-revisions">{revisions.map(item => <li key={item.id}>
            <div className="ka-revision-meta"><span className="ka-pill">{STATUS[item.status]}</span><time dateTime={item.publishedAt || item.createdAt}>{new Date(item.publishedAt || item.createdAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}</time></div>
            <p>{item.summary || item.instruction}</p>
            <small>{item.publishedByName || item.createdByName || '管理员已移除'}</small>
            {item.canRollback && !document.readOnly && <button type="button" className="ka-ghost" disabled={busy} onClick={() => onRollback(item.id, document.fileName)}><RotateCcw size={13} />恢复此版本</button>}
        </li>)}</ol> : <p className="ka-muted">还没有通过更新助手修改过这篇文档。</p>)}
    </div>;
}
