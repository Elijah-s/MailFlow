import { useEffect, useMemo, useState } from 'react';
import { marked } from 'marked';
import { LoaderCircle, LockKeyhole, X } from 'lucide-react';
import type { KnowledgeAdminApi, KnowledgeAdminDocument, KnowledgeDocumentContent } from '../api/knowledgeAdmin';
import { sanitizeKnowledgeDocHtml } from '../utils/sanitizeHtml';
import KnowledgeAdminHistory from './KnowledgeAdminHistory';

export type KnowledgeDocumentTab = 'content' | 'history';
interface KnowledgeAdminDocumentPanelProps {
    api: KnowledgeAdminApi; knowledgeBaseId: string; document: KnowledgeAdminDocument; tab: KnowledgeDocumentTab; version: number; busy: boolean;
    onTab: (tab: KnowledgeDocumentTab) => void; onClose: () => void; onRollback: (id: string, fileName: string) => void;
}

// Knowledge documents are written by admins and the AI; still sanitize, and allow only inline data images.
function renderDocument(markdown: string) {
    const html = marked.parse(markdown, { async: false, gfm: true, breaks: true }) as string;
    return sanitizeKnowledgeDocHtml(html);
}

export default function KnowledgeAdminDocumentPanel({ api, knowledgeBaseId, document, tab, version, busy, onTab, onClose, onRollback }: KnowledgeAdminDocumentPanelProps) {
    const [content, setContent] = useState<KnowledgeDocumentContent | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [refresh, setRefresh] = useState(0);
    useEffect(() => {
        if (tab !== 'content') return;
        const request = new AbortController();
        queueMicrotask(() => { if (!request.signal.aborted) { setLoading(true); setError(null); } });
        api.documentContent(knowledgeBaseId, document.fileName, request.signal).then(value => { if (!request.signal.aborted) setContent(value); })
            .catch(failure => { if (!request.signal.aborted) setError(failure instanceof Error ? failure.message : '读取文档失败，请重试'); })
            .finally(() => { if (!request.signal.aborted) setLoading(false); });
        return () => request.abort();
    }, [api, knowledgeBaseId, document.fileName, tab, version, refresh]);
    const html = useMemo(() => content ? renderDocument(content.markdown) : '', [content]);
    return <aside className="ka-history" aria-label="文档详情" onKeyDown={event => { if (event.key === 'Escape') onClose(); }}>
        <header><h3>{document.readOnly && <LockKeyhole size={14} />}{document.fileName.replace(/\.md$/i, '')}</h3>
            <button type="button" className="ka-icon" aria-label="关闭文档详情" onClick={onClose}><X size={18} /></button></header>
        <div className="ka-tabs ka-panel-tabs" role="tablist" aria-label="文档详情">
            <button type="button" role="tab" aria-selected={tab === 'content'} onClick={() => onTab('content')}>内容</button>
            <button type="button" role="tab" aria-selected={tab === 'history'} onClick={() => onTab('history')}>更新历史</button></div>
        {tab === 'history' ? <KnowledgeAdminHistory api={api} knowledgeBaseId={knowledgeBaseId} document={document} version={version} busy={busy} onRollback={onRollback} />
            : <div className="ka-doc-body">
                {loading && <p className="ka-working" role="status"><LoaderCircle size={14} className="ka-spin" />读取文档中…</p>}
                {error && <div className="ka-error" role="alert"><span>{error}</span><button type="button" className="ka-ghost" onClick={() => setRefresh(value => value + 1)}>重试</button></div>}
                {!loading && !error && content && <article className="ka-doc-content" aria-label="文档内容" dangerouslySetInnerHTML={{ __html: html }} />}
            </div>}
    </aside>;
}
