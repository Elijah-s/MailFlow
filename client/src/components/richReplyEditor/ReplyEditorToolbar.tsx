import type { ChangeEvent, KeyboardEvent } from 'react';
import type { Editor } from '@tiptap/react';
import { Bold, Italic, List, ListOrdered, Image as ImageIcon, Paperclip, Loader, Sparkles, FileText, BookOpen } from 'lucide-react';

interface ReplyEditorToolbarProps {
    editor: Editor | null;
    canUseAiAssist: boolean;
    isPolishing: boolean;
    pendingUploadsCount: number;
    canUseReplyFaq: boolean;
    canUseKnowledge: boolean;
    auxTab: 'draft' | 'faq' | 'knowledge';
    onPickImage: (file: File) => Promise<void>;
    onFileSelect: (e: ChangeEvent<HTMLInputElement>) => void;
    onSmartPolish: () => Promise<void>;
    onToggleAux: (tab: 'faq' | 'knowledge') => void;
}

function openFilePickerFromKeyboard(event: KeyboardEvent<HTMLLabelElement>) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    event.currentTarget.querySelector<HTMLInputElement>('input[type="file"]')?.click();
}

export default function ReplyEditorToolbar({
    editor,
    canUseAiAssist,
    isPolishing,
    pendingUploadsCount,
    canUseReplyFaq,
    canUseKnowledge,
    auxTab,
    onPickImage,
    onFileSelect,
    onSmartPolish,
    onToggleAux,
}: ReplyEditorToolbarProps) {
    return (
        <div className="editor-toolbar">
            <button
                onClick={() => editor?.chain().focus().toggleBold().run()}
                className={editor?.isActive('bold') ? 'active' : ''}
                title="粗体"
            >
                <Bold size={16} />
            </button>
            <button
                onClick={() => editor?.chain().focus().toggleItalic().run()}
                className={editor?.isActive('italic') ? 'active' : ''}
                title="斜体"
            >
                <Italic size={16} />
            </button>
            <div className="toolbar-divider" />
            <button
                onClick={() => editor?.chain().focus().toggleBulletList().run()}
                className={editor?.isActive('bulletList') ? 'active' : ''}
                title="无序列表"
            >
                <List size={16} />
            </button>
            <button
                onClick={() => editor?.chain().focus().toggleOrderedList().run()}
                className={editor?.isActive('orderedList') ? 'active' : ''}
                title="有序列表"
            >
                <ListOrdered size={16} />
            </button>
            <div className="toolbar-divider" />
            <label
                className="toolbar-btn"
                title="插入图片"
                role="button"
                tabIndex={0}
                onKeyDown={openFilePickerFromKeyboard}
            >
                <ImageIcon size={16} />
                <input
                    type="file"
                    accept="image/*"
                    style={{ display: 'none' }}
                    onChange={async (e) => {
                        const file = e.target.files?.[0];
                        e.currentTarget.value = '';
                        if (file) await onPickImage(file);
                    }}
                />
            </label>
            <label
                className="toolbar-btn"
                title="添加附件"
                role="button"
                tabIndex={0}
                onKeyDown={openFilePickerFromKeyboard}
            >
                <Paperclip size={16} />
                <input
                    type="file"
                    multiple
                    style={{ display: 'none' }}
                    onChange={onFileSelect}
                />
            </label>

            {canUseAiAssist && (
                <>
                    <div className="toolbar-divider" />
                    <button
                        className="btn-ai-polish"
                        onClick={onSmartPolish}
                        title="AI 智能润色"
                        disabled={isPolishing}
                    >
                        {isPolishing ? <Loader size={16} className="spinning" /> : <Sparkles size={16} />}
                        <span>{isPolishing ? '润色中' : '润色'}</span>
                    </button>
                </>
            )}

            {pendingUploadsCount > 0 && <span className="uploading-indicator">上传中...</span>}

            {(canUseReplyFaq || canUseKnowledge) && (
                <div className="toolbar-aux-toggles" role="group" aria-label="回复辅助区">
                    {canUseReplyFaq && (
                        <button type="button" className="toolbar-aux-toggle" aria-pressed={auxTab === 'faq'} title="FAQ" onClick={() => onToggleAux('faq')}>
                            <FileText size={14} /><span>FAQ</span>
                        </button>
                    )}
                    {canUseKnowledge && (
                        <button type="button" className="toolbar-aux-toggle" aria-pressed={auxTab === 'knowledge'} title="知识库" onClick={() => onToggleAux('knowledge')}>
                            <BookOpen size={14} /><span>知识库</span>
                        </button>
                    )}
                </div>
            )}
        </div>
    );
}
