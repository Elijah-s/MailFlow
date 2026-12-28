import { useRef, useState } from 'react';
import type { ClipboardEvent, FormEvent, KeyboardEvent } from 'react';
import { ArrowUp, FileText, Lightbulb, Paperclip, Plus, X } from 'lucide-react';

const MAX_SHOTS = 4;
const MAX_SHOT_BYTES = 5 * 1024 * 1024;
const SHOT_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const readDataUri = (blob: Blob) => new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result)); reader.onerror = () => reject(reader.error); reader.readAsDataURL(blob);
});
import type { KnowledgeAdminDocument, KnowledgeFileInput, KnowledgeInstructionInput, KnowledgeTopicInput } from '../api/knowledgeAdmin';

interface KnowledgeAdminComposerProps {
    knowledgeBaseId: string; target: KnowledgeAdminDocument | null; busy: boolean;
    instruction: string; onInstructionChange: (value: string) => void; onClearTarget: () => void;
    onCreate: (body: KnowledgeInstructionInput, gapTopicId?: string) => void; onCreateTopic: (body: KnowledgeTopicInput, gapTopicId?: string) => void; onUpload: (body: KnowledgeFileInput) => void;
    /** Prefill from the gap list: the mode to open in, a topic name, and the gap the next draft fills. */
    initialMode?: 'edit' | 'topic'; initialTopicName?: string; gapTopicId?: string; gapTitle?: string; onClearGap?: () => void;
}

export default function KnowledgeAdminComposer({ knowledgeBaseId, target, busy, instruction, onInstructionChange, onClearTarget, onCreate, onCreateTopic, onUpload,
    initialMode = 'edit', initialTopicName = '', gapTopicId, gapTitle, onClearGap }: KnowledgeAdminComposerProps) {
    const [mode, setMode] = useState<'edit' | 'topic'>(initialMode);
    const [topicName, setTopicName] = useState(initialTopicName);
    const [shots, setShots] = useState<string[]>([]);
    const [file, setFile] = useState<File | null>(null);
    const [fileMode, setFileMode] = useState<'replace' | 'new'>('replace');
    const [newFileName, setNewFileName] = useState('');
    const [fileError, setFileError] = useState<string | null>(null);
    const fileInput = useRef<HTMLInputElement>(null);
    const composing = useRef(false);
    const topic = mode === 'topic' && !file;
    const readOnly = !topic && target?.readOnly === true;
    const disabled = busy || !knowledgeBaseId || readOnly;
    const ready = !disabled && (file ? fileMode === 'new' ? newFileName.trim().toLowerCase().endsWith('.md') : Boolean(target) : Boolean(instruction.trim()));
    const addShots = async (blobs: Blob[]) => {
        const images = blobs.filter(blob => SHOT_TYPES.includes(blob.type));
        if (!images.length) return;
        if (images.some(blob => blob.size > MAX_SHOT_BYTES)) { setFileError('单张截图不能超过 5 MB'); return; }
        if (shots.length + images.length > MAX_SHOTS) { setFileError(`每次最多附带 ${MAX_SHOTS} 张截图`); return; }
        try { const uris = await Promise.all(images.map(readDataUri)); setFileError(null); setShots(items => [...items, ...uris].slice(0, MAX_SHOTS)); }
        catch { setFileError('截图读取失败，请重试'); }
    };
    const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
        const blobs = [...event.clipboardData.items].filter(item => item.kind === 'file').map(item => item.getAsFile()).filter((blob): blob is File => Boolean(blob));
        if (!blobs.some(blob => SHOT_TYPES.includes(blob.type))) return;
        event.preventDefault();
        void addShots(blobs);
    };
    const submit = (event: FormEvent) => {
        event.preventDefault();
        if (!ready) return;
        if (file) {
            onUpload({ knowledgeBaseId, file, ...(fileMode === 'new' ? { newFileName: newFileName.trim() } : { fileName: target?.fileName }) });
            setFile(null); setNewFileName('');
        } else if (topic) {
            onCreateTopic({ knowledgeBaseId, instruction: instruction.trim(), ...(topicName.trim() ? { topicName: topicName.trim() } : {}), ...(shots.length ? { images: shots } : {}) }, gapTopicId);
            onInstructionChange(''); setTopicName(''); setShots([]); onClearGap?.();
        } else {
            onCreate({ knowledgeBaseId, instruction: instruction.trim(), ...(target ? { fileName: target.fileName } : {}), ...(shots.length ? { images: shots } : {}) }, gapTopicId);
            onInstructionChange(''); setShots([]); onClearGap?.();
        }
    };
    const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
        if (event.key === 'Enter' && !event.shiftKey && !composing.current && !event.nativeEvent.isComposing) submit(event);
    };
    return <div className="ka-composer-wrap">

        {readOnly && <p className="ka-readonly-note">官网资料为只读，请选择客服手册中的主题文档。</p>}
        {fileError && <p role="alert" className="ka-error">{fileError}</p>}
        {gapTitle && <div className="ka-gap-note"><Lightbulb size={13} /><span>正在补充缺口：{gapTitle}</span>
            <button type="button" className="ka-icon" aria-label="取消关联缺口" disabled={busy} onClick={onClearGap}><X size={12} /></button></div>}
        <form className="ka-composer" onSubmit={submit}>
            {!file && <div className="ka-composer-mode"><div className="ka-file-mode" role="group" aria-label="更新方式">
                <button type="button" aria-pressed={mode === 'edit'} disabled={busy} onClick={() => setMode('edit')}>修改现有文档</button>
                <button type="button" aria-pressed={mode === 'topic'} disabled={busy} onClick={() => setMode('topic')}><Plus size={12} />新建主题</button></div>
                {topic && <input className="ka-topic-name" aria-label="新主题名称" placeholder="主题名称（可选，留空由 AI 起名）" maxLength={30} value={topicName} disabled={busy || !knowledgeBaseId} onChange={event => setTopicName(event.target.value)} />}</div>}
            {!topic && target && <div className="ka-target"><span className="ka-pill"><FileText size={12} /><span>目标：{target.fileName.replace(/\.md$/i, '')}</span>{readOnly && <span>只读</span>}
                <button type="button" className="ka-icon" aria-label="取消目标文档" disabled={busy} onClick={onClearTarget}><X size={12} /></button></span></div>}
            {file && <div className="ka-attachment"><span className="ka-pill"><FileText size={13} />{file.name}<button type="button" className="ka-icon" aria-label="移除附件" disabled={busy} onClick={() => setFile(null)}><X size={13} /></button></span>
                <div className="ka-file-mode" aria-label="附件用途"><button type="button" aria-pressed={fileMode === 'replace'} disabled={busy} onClick={() => setFileMode('replace')}>替换当前目标</button>
                    <button type="button" aria-pressed={fileMode === 'new'} disabled={busy} onClick={() => setFileMode('new')}>新建主题</button></div>
                {fileMode === 'new' ? <input aria-label="新主题文件名" placeholder="例如：退款与挽留指南.md" maxLength={255} value={newFileName} disabled={busy} onChange={event => setNewFileName(event.target.value)} />
                    : !target && <small>请先从左侧选择要替换的文档。</small>}
            </div>}
            {!file && shots.length > 0 && <ul className="ka-shots" aria-label="已附带的截图">{shots.map((uri, index) => <li key={index}>
                <img src={uri} alt={`截图 ${index + 1}`} /><button type="button" className="ka-icon" aria-label={`移除截图 ${index + 1}`} disabled={busy}
                    onClick={() => setShots(items => items.filter((_, i) => i !== index))}><X size={12} /></button></li>)}</ul>}
            {!file && <textarea aria-label="知识库更新指令" placeholder={!knowledgeBaseId ? '先选择业务线知识库，再描述要修改的内容' : topic ? '描述新的问题类型和回复方式，例如：新增发票问题。客户问能否开发票时，回复：可以，请提供公司抬头和税号。' : '例如：年订阅退款挽留改成送 500 积分'} rows={3} maxLength={1000} value={instruction} disabled={disabled}
                onChange={event => onInstructionChange(event.target.value)} onKeyDown={onKey} onPaste={onPaste} onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }} />}
            <div className="ka-composer-toolbar"><input ref={fileInput} type="file" accept=".md,.docx,image/png,image/jpeg,image/webp,image/gif" multiple hidden onChange={event => {
                const picked = [...(event.target.files || [])]; event.target.value = '';
                if (picked.some(item => SHOT_TYPES.includes(item.type))) { void addShots(picked); return; }
                const attached = picked[0];
                if (!attached) return;
                if (!/\.(md|docx)$/i.test(attached.name)) { setFileError('请选择 Markdown、Word 文档（.md / .docx）或截图'); return; }
                if (attached.size > 20 * 1024 * 1024) { setFileError('附件不能超过 20 MB'); return; }
                setFileError(null); setFile(attached); setFileMode(target ? 'replace' : 'new');
                setNewFileName(attached.name.replace(/\.(md|docx)$/i, '.md'));
            }} />
                {!topic && <button type="button" className="ka-ghost" title="添加截图、Markdown 或 Word 文档；截图也可以直接粘贴" disabled={disabled} onClick={() => fileInput.current?.click()}><Paperclip size={16} />添加文档或截图</button>}
                <span className="ka-composer-hint">{file ? '上传后先预览差异' : shots.length ? 'AI 会看截图决定位置，也可在文字里指定' : topic ? 'AI 按统一格式起草，确认后才入库' : '可粘贴截图 · Enter 发送'}</span>
                <button type="submit" className="ka-send" aria-label={topic ? '生成新主题' : '生成修改建议'} disabled={!ready}><ArrowUp size={17} /></button>
            </div>
        </form>
    </div>;
}
