import { useEffect, useMemo, useState } from 'react';
import { History, Library, LoaderCircle, LockKeyhole, PencilLine, RefreshCw } from 'lucide-react';
import { useAuthorization } from '../auth/authorization';
import { knowledgeAdminApi } from '../api/knowledgeAdmin';
import type { KnowledgeAdminApi, KnowledgeAdminDocument, KnowledgeGapTopic } from '../api/knowledgeAdmin';
import type { KnowledgeQaApi } from '../api/knowledgeQa';
import { useKnowledgeAdmin } from '../hooks/useKnowledgeAdmin';
import KnowledgeConfiguration from './KnowledgeConfiguration';
import KnowledgeAdminComposer from './KnowledgeAdminComposer';
import KnowledgeAdminDraftCard from './KnowledgeAdminDraftCard';
import KnowledgeAdminDocumentPanel from './KnowledgeAdminDocumentPanel';
import KnowledgeGapList from './KnowledgeGapList';
import type { KnowledgeDocumentTab } from './KnowledgeAdminDocumentPanel';
import './KnowledgeAdmin.css';

interface KnowledgeAdminProps { api?: KnowledgeAdminApi; configurationApi?: KnowledgeQaApi }
const STATUS = { ready: '', processing: '处理中', failed: '处理失败' };
const PRODUCT_PREFIX = /^(?:官网-)?(\d+)-(.+)$/i;
const shortBaseName = (name: string) => name.replace(/\s*知识库\s*$/, '') || name;

function displayName(fileName: string) {
    const name = fileName.replace(/\.md$/i, '');
    const match = name.match(PRODUCT_PREFIX);
    return { name, index: match ? match[1] : '', title: match ? match[2] : name };
}

/** A gap topic handed from the gap list to the update assistant. */
interface GapPrefill { nonce: number; topic: KnowledgeGapTopic }

function gapInstruction(topic: KnowledgeGapTopic) {
    const asked = topic.sampleQuestions.slice(0, 3).join('；');
    return topic.suggestedFileName
        ? `补充「${topic.title}」相关内容。客服常问：${asked}。补充的处理方法和话术：`
        : `新增主题「${topic.title}」。客服常问：${asked}。处理方法和参考话术：`;
}

function UpdateAssistant({ api, prefill }: { api: KnowledgeAdminApi; prefill: GapPrefill | null }) {
    const admin = useKnowledgeAdmin({ api, enabled: true });
    const [target, setTarget] = useState<KnowledgeAdminDocument | null>(null);
    const [panel, setPanel] = useState<{ document: KnowledgeAdminDocument; tab: KnowledgeDocumentTab } | null>(null);
    const [instruction, setInstruction] = useState('');
    const [gap, setGap] = useState<GapPrefill | null>(null);
    const [appliedNonce, setAppliedNonce] = useState(0);
    // Apply a gap prefill once: switch business line, prefill the text, and target the suggested document when it exists.
    useEffect(() => {
        if (!prefill || prefill.nonce === appliedNonce || admin.busy) return;
        if (admin.knowledgeBaseId !== prefill.topic.knowledgeBaseId) { admin.selectKnowledgeBase(prefill.topic.knowledgeBaseId); return; }
        if (admin.loading) return;
        queueMicrotask(() => {
            setAppliedNonce(prefill.nonce); setGap(prefill); setInstruction(gapInstruction(prefill.topic)); setPanel(null);
            setTarget(admin.documents.find(item => item.fileName === prefill.topic.suggestedFileName && !item.readOnly) || null);
        });
    }, [prefill, appliedNonce, admin]);
    const bases = useMemo(
        () => [...admin.knowledgeBases].sort((a, b) => shortBaseName(a.name).localeCompare(shortBaseName(b.name), 'zh-CN')),
        [admin.knowledgeBases],
    );
    const firstBaseId = bases[0]?.id;
    const { knowledgeBaseId, selectKnowledgeBase } = admin;
    useEffect(() => { if (!knowledgeBaseId && firstBaseId) selectKnowledgeBase(firstBaseId); }, [knowledgeBaseId, firstBaseId, selectKnowledgeBase]);
    const { editableDocuments, readonlyDocuments } = useMemo(() => {
        const order = (fileName: string) => {
            const n = Number.parseInt(displayName(fileName).index, 10);
            return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
        };
        const sortByOrder = (a: KnowledgeAdminDocument, b: KnowledgeAdminDocument) =>
            order(a.fileName) - order(b.fileName) || a.fileName.localeCompare(b.fileName, 'zh-CN');
        return {
            editableDocuments: admin.documents.filter(item => !item.readOnly).sort(sortByOrder),
            readonlyDocuments: admin.documents.filter(item => item.readOnly).sort(sortByOrder),
        };
    }, [admin.documents]);
    const renderDocumentRows = (items: KnowledgeAdminDocument[]) => items.map(item => {
        const label = displayName(item.fileName);
        const selected = target?.fileName === item.fileName;
        return <li key={item.fileName} className={`ka-document${selected ? ' is-selected' : ''}${item.readOnly ? ' is-readonly' : ''}`}>
            <button type="button" className="ka-document-main" aria-label={`${label.name}${item.readOnly ? ' 只读' : STATUS[item.status] ? ` ${STATUS[item.status]}` : ''}`}
                aria-pressed={selected} disabled={admin.busy} onClick={() => { setTarget(item); setPanel({ document: item, tab: 'content' }); }}>
                {label.index && <span className="ka-document-index">{label.index}</span>}
                <span className="ka-document-name">{label.title}</span>
                {item.readOnly ? <LockKeyhole size={12} className="ka-document-state" /> : STATUS[item.status] && <small className={`ka-document-state is-${item.status}`}>{STATUS[item.status]}</small>}
            </button>
            <button type="button" className="ka-icon ka-document-history" aria-label={`查看 ${label.name} 更新历史`} title="更新历史"
                aria-pressed={panel?.document.fileName === item.fileName && panel.tab === 'history'} onClick={() => setPanel({ document: item, tab: 'history' })}><History size={14} /></button>
        </li>;
    });
    const empty = admin.exchanges.length === 0;
    const selectedBase = admin.knowledgeBases.find(base => base.id === admin.knowledgeBaseId);
    const baseName = selectedBase && shortBaseName(selectedBase.name);
    return <div className={`ka-workspace${panel ? ' has-history' : ''}`}>
        <aside className="ka-library" aria-label="主题文档">
            <div className="ka-library-heading"><span>业务线</span><button type="button" className="ka-icon" aria-label="刷新知识库" disabled={admin.loading || admin.busy} onClick={admin.refresh}><RefreshCw size={14} className={admin.loading ? 'ka-spin' : undefined} /></button></div>
            <div className="ka-bases" aria-label="选择知识库">{bases.map(base => <button key={base.id} type="button" title={base.name} aria-pressed={admin.knowledgeBaseId === base.id} disabled={admin.busy}
                onClick={() => { if (admin.knowledgeBaseId === base.id) return; admin.selectKnowledgeBase(base.id); setTarget(null); setPanel(null); setInstruction(''); }}>{shortBaseName(base.name)}</button>)}</div>
            {admin.error && <p role="alert" className="ka-error">{admin.error}</p>}
            {admin.loading && <p className="ka-working" role="status"><LoaderCircle size={14} className="ka-spin" />读取中…</p>}
            {!admin.loading && !admin.error && admin.knowledgeBases.length === 0 && <p className="ka-muted">还没有可用的知识库。</p>}
            {admin.knowledgeBaseId && <div className="ka-library-label"><span>主题文档</span><small>{editableDocuments.length}</small></div>}
            {!admin.knowledgeBaseId ? <p className="ka-muted">先选择一个业务线。</p> : !admin.loading && !admin.error && admin.documents.length === 0 ? <p className="ka-muted">还没有文档，可以添加文档新建主题。</p> : null}
            <ul className="ka-documents">{renderDocumentRows(editableDocuments)}</ul>
            {readonlyDocuments.length > 0 && <><div className="ka-library-label is-readonly"><span>官网资料 · 只读</span></div><ul className="ka-documents">{renderDocumentRows(readonlyDocuments)}</ul></>}
        </aside>
        <div className="ka-conversation">
            <div className={`ka-conversation-scroll${empty ? ' is-empty' : ''}`} aria-label="更新对话">
                {empty ? <div className="ka-empty"><div className="ka-empty-symbol"><PencilLine size={22} /></div>
                    <h2>{baseName ? `要更新 ${baseName} 的哪条资料？` : '先在左侧选择业务线'}</h2>
                    <p>点左侧文档可以查看内容；用一句话说明要改什么，或新建一个主题。<br />助手会先给出修改对比，你确认后才会入库。</p>
                    <div className="ka-examples"><button type="button" className="ka-chip" disabled={!admin.knowledgeBaseId} onClick={() => setInstruction('年订阅退款挽留改成送 500 积分')}>调整退款挽留规则</button>
                        <button type="button" className="ka-chip" disabled={!admin.knowledgeBaseId} onClick={() => setInstruction('把取消订阅的操作步骤写得更清楚，保留原有规则')}>完善操作步骤</button></div>
                </div> : admin.exchanges.map(exchange => <KnowledgeAdminDraftCard key={exchange.key} exchange={exchange} controller={admin} />)}
                {admin.actionError && <p className="ka-error" role="alert">{admin.actionError}</p>}
            </div>
            <KnowledgeAdminComposer key={`${admin.knowledgeBaseId}:${gap?.nonce ?? 0}`} knowledgeBaseId={admin.knowledgeBaseId} target={target} busy={admin.busy}
                instruction={instruction} onInstructionChange={setInstruction} onClearTarget={() => setTarget(null)} onCreate={admin.create} onCreateTopic={admin.createTopic} onUpload={admin.upload}
                initialMode={gap && !target ? 'topic' : 'edit'} initialTopicName={gap && !target ? gap.topic.title : ''}
                gapTopicId={gap?.topic.id} gapTitle={gap?.topic.title} onClearGap={() => setGap(null)} />
        </div>
        {panel && <KnowledgeAdminDocumentPanel key={`${admin.knowledgeBaseId}:${panel.document.fileName}`} api={api} knowledgeBaseId={admin.knowledgeBaseId} document={panel.document}
            tab={panel.tab} version={admin.revisionVersion} busy={admin.busy} onTab={tab => setPanel({ ...panel, tab })} onClose={() => setPanel(null)}
            onRollback={(id, fileName) => { admin.rollback(id, fileName); setPanel(null); }} />}
    </div>;
}

export default function KnowledgeAdmin({ api = knowledgeAdminApi, configurationApi }: KnowledgeAdminProps) {
    const { user, status, hasPermission } = useAuthorization();
    const [tab, setTab] = useState<'assistant' | 'gaps' | 'binding'>('assistant');
    const [prefill, setPrefill] = useState<GapPrefill | null>(null);
    const allowed = status === 'ready' && user?.authorization.isRoot === true && hasPermission('knowledge:config:manage');
    if (!allowed) return <section className="knowledge-admin" aria-label="知识库管理"><p role="alert" className="ka-access-denied">没有权限管理知识库。</p></section>;
    return <section className="knowledge-admin" aria-label="知识库管理">
        <header className="ka-page-header"><h1><Library size={21} />知识库</h1><div className="ka-tabs" role="tablist" aria-label="知识库功能">
            <button type="button" role="tab" id="ka-assistant-tab" aria-controls="ka-assistant-panel" aria-selected={tab === 'assistant'} onClick={() => setTab('assistant')}>更新助手</button>
            <button type="button" role="tab" id="ka-gaps-tab" aria-controls="ka-gaps-panel" aria-selected={tab === 'gaps'} onClick={() => setTab('gaps')}>缺口清单</button>
            <button type="button" role="tab" id="ka-binding-tab" aria-controls="ka-binding-panel" aria-selected={tab === 'binding'} onClick={() => setTab('binding')}>邮箱绑定</button></div></header>
        <div className="ka-tab-panel" id="ka-assistant-panel" role="tabpanel" aria-labelledby="ka-assistant-tab" hidden={tab !== 'assistant'}><UpdateAssistant api={api} prefill={prefill} /></div>
        {tab === 'gaps' && <div className="ka-binding-panel" id="ka-gaps-panel" role="tabpanel" aria-labelledby="ka-gaps-tab">
            <KnowledgeGapList api={api} onFill={topic => { setPrefill(previous => ({ nonce: (previous?.nonce ?? 0) + 1, topic })); setTab('assistant'); }} /></div>}
        {tab === 'binding' && <div className="ka-binding-panel" id="ka-binding-panel" role="tabpanel" aria-labelledby="ka-binding-tab"><KnowledgeConfiguration api={configurationApi} /></div>}
    </section>;
}
