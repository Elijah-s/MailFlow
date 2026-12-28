import { Check, CheckCircle2, ChevronRight, FileText, LoaderCircle, Plus, TriangleAlert, X } from 'lucide-react';
import type { KnowledgeAdminController, KnowledgeAdminExchange } from '../hooks/useKnowledgeAdmin';
import type { KnowledgeAdminDraft, KnowledgePublishStage } from '../api/knowledgeAdmin';

interface KnowledgeAdminDraftCardProps { exchange: KnowledgeAdminExchange; controller: KnowledgeAdminController }
const STAGES: { stage: KnowledgePublishStage; label: string }[] = [
    { stage: 'uploading', label: '上传' }, { stage: 'parsing', label: '解析' }, { stage: 'verifying', label: '验证' }, { stage: 'finalizing', label: '完成' },
];

function PublishProgress({ draft }: { draft: KnowledgeAdminDraft }) {
    const active = draft.publishStage === 'completed' ? STAGES.length : STAGES.findIndex(item => item.stage === draft.publishStage);
    return <ol className="ka-progress" aria-label="入库进度">{STAGES.map((item, index) => <li key={item.stage}
        className={index < active ? 'is-done' : index === active ? draft.status === 'failed' ? 'is-failed' : 'is-current' : ''} aria-current={index === active ? 'step' : undefined}>
        {index < active ? <Check size={14} /> : index === active && draft.status === 'publishing' ? <LoaderCircle size={14} className="ka-spin" />
            : index === active && draft.status === 'failed' ? <X size={14} /> : <span className="ka-step-dot" />}
        {item.label}{index < STAGES.length - 1 && <ChevronRight className="ka-step-arrow" size={12} />}
    </li>)}</ol>;
}

export default function KnowledgeAdminDraftCard({ exchange, controller }: KnowledgeAdminDraftCardProps) {
    const { draft } = exchange;
    const canChoose = exchange.request.kind === 'instruction' && !exchange.request.body.fileName;
    const verified = draft?.verification?.filter(item => item.passed).length ?? 0;
    return <article className="ka-exchange">
        <div className="ka-question">{exchange.prompt}</div>
        {exchange.pending && <p className="ka-working" role="status"><LoaderCircle size={15} className="ka-spin" />{exchange.request.kind === 'topic' ? '正在参照现有文档起草新主题…' : '正在读取文档并生成修改建议…'}</p>}
        {exchange.error && <div className="ka-error" role="alert"><span>{exchange.error}</span>
            {exchange.errorCode === 'TARGET_NOT_FOUND' && exchange.request.kind === 'instruction'
                && <button type="button" className="ka-ghost" disabled={controller.busy} onClick={() => controller.toNewTopic(exchange)}><Plus size={13} />改为新建主题</button>}
            <button type="button" className="ka-ghost" disabled={controller.busy} onClick={() => controller.retry(exchange)}>重新生成</button></div>}
        {draft && <div className="ka-draft">
            <div className="ka-draft-title"><FileText size={16} /><span>{draft.fileName.replace(/\.md$/i, '')}</span>{draft.source === 'new_topic' && <span className="ka-pill is-new">新主题</span>}
                <span className="ka-pill">{draft.status === 'draft' ? '待确认' : draft.status === 'discarded' ? '已放弃' : draft.status === 'published' ? '已入库' : draft.status === 'failed' ? '未完成' : '入库中'}</span></div>
            <p className="ka-summary">{draft.summary}</p>
            {canChoose && draft.candidates.length > 1 && draft.status === 'draft' && <div className="ka-candidates" aria-label="候选文档">
                <small>也可能是</small>{draft.candidates.map(item => <button type="button" key={item.fileName} className="ka-chip"
                    aria-pressed={item.fileName === draft.fileName} disabled={controller.busy || item.fileName === draft.fileName}
                    onClick={() => controller.chooseCandidate(exchange, item.fileName)}>{item.fileName.replace(/\.md$/i, '')}</button>)}
            </div>}
            {draft.warnings.length > 0 && <ul className="ka-warnings" aria-label="需要核对">{draft.warnings.map((warning, index) => <li key={`${warning.code}-${index}`}>
                <TriangleAlert size={15} /><span>{warning.message}</span></li>)}</ul>}
            <div className={`ka-diff${draft.source === 'new_topic' ? ' is-new-topic' : ''}`} aria-label={draft.source === 'new_topic' ? '新主题内容' : '文档修改差异'}>{draft.diff.map((line, index) => line.type === 'skip'
                ? <div key={index} className="ka-diff-skip">… 省略 {line.count} 行</div>
                : <div key={index} className={`ka-diff-line is-${line.type}`}><span className="ka-diff-sign" aria-label={line.type === 'add' ? '新增' : line.type === 'remove' ? '删除' : undefined}>{line.type === 'add' ? '+' : line.type === 'remove' ? '−' : ' '}</span><span>{line.text || '\u00a0'}</span></div>)}</div>
            {(draft.status === 'publishing' || draft.status === 'published' || (draft.status === 'failed' && draft.publishStage)) && <PublishProgress draft={draft} />}
            {draft.status === 'published' && <p className="ka-success" role="status"><CheckCircle2 size={16} />已更新，验证通过 {verified}/{draft.verification?.length ?? 0}</p>}
            {draft.status === 'failed' && <p className="ka-error" role="alert"><TriangleAlert size={16} />{draft.error || '入库未完成，请重新生成草稿'}</p>}
            {draft.status === 'publishing' && controller.pollError && <div className="ka-error" role="alert"><span>进度读取失败：{controller.pollError}</span>
                <button type="button" className="ka-ghost" onClick={controller.retryPolling}>重新读取</button></div>}
            {(draft.status === 'draft' || draft.status === 'failed') && <div className="ka-draft-actions">
                {draft.status === 'draft' ? <button type="button" className="ka-primary" disabled={controller.busy} onClick={() => controller.publish(draft.id)}><Check size={14} />确认入库</button>
                    : <button type="button" className="ka-primary" disabled={controller.busy} onClick={() => controller.retry(exchange)}>重新生成</button>}
                <button type="button" className="ka-ghost" disabled={controller.busy} onClick={() => controller.discard(draft.id)}>放弃</button>
                {draft.status === 'draft' && <small>确认后才会更新知识库</small>}
            </div>}
        </div>}
    </article>;
}
