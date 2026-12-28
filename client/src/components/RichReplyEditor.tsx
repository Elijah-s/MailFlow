import { useRef, useState, useEffect, cloneElement, isValidElement, type ReactNode } from 'react';
import { useEditor, EditorContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import TiptapImage from '@tiptap/extension-image';
import Placeholder from '@tiptap/extension-placeholder';
import { X, Send, Loader, MailPlus, Minus, Maximize2, BookOpen } from 'lucide-react';
import { OutboundSendApiError, type Email } from '../api/client';
import ReplyFaqSidebar from './ReplyFaqSidebar';
import ReplyAttachmentList, { type ReplyAttachment } from './ReplyAttachmentList';
import {
    MAX_ATTACHMENT_BYTES,
    MAX_INLINE_IMAGE_BYTES,
    maybeCompressPickedImage,
    wsUploadFile,
} from '../utils/uploadAttachmentWs';
import {
    bindScopedOutboundSendIntent,
    getScopedOutboundSendIntent,
    reserveScopedOutboundSendIntent,
    settleScopedOutboundSendIntent,
    type OutboundSendIntent,
    type OutboundSendLease,
} from '../utils/outboundSendIntent';
import { plainTextToHtml, toServerUploadPath } from './richReplyEditor/textHelpers';
import { useReplyEditorDrag } from './richReplyEditor/useReplyEditorDrag';
import { useReplySmartPolish } from './richReplyEditor/useReplySmartPolish';
import ReplyEditorToolbar from './richReplyEditor/ReplyEditorToolbar';
import ReplyPolishComparison from './richReplyEditor/ReplyPolishComparison';
import ReplyConfirmSendDialog from './richReplyEditor/ReplyConfirmSendDialog';
import './RichReplyEditor.css';

interface RichReplyEditorProps {
    email: Email;
    canUseAiAssist: boolean;
    canUseReplyFaq: boolean;
    canManageReplyFaq: boolean;
    onClose: () => void;
    onSent: () => void;
    knowledgePanel?: ReactNode;
    knowledgeEmailId?: string;
    canUseKnowledge?: boolean;
    onOpenKnowledge?: (email: Email) => void;
    onInsertHost?: (insert: ((text: string) => void) | null) => void;
    /** AI suggestion inserted into this draft; sent along so adoption can be measured. */
    replySuggestionId?: string;
}

export default function RichReplyEditor({
    email,
    canUseAiAssist,
    canUseReplyFaq,
    canManageReplyFaq,
    onClose,
    onSent,
    knowledgePanel,
    knowledgeEmailId,
    canUseKnowledge = false,
    onOpenKnowledge,
    onInsertHost,
    replySuggestionId,
}: RichReplyEditorProps) {
    // Capture the initial email on mount - don't update when email prop changes
    const initialEmailRef = useRef(email);
    const replyEmail = initialEmailRef.current;
    const sendIntentScope = `reply:${replyEmail.accountId}:${replyEmail.id}`;

    const [sending, setSending] = useState(false);
    const sendInFlightRef = useRef(false);
    const sendIntentRef = useRef<OutboundSendIntent | null>(getScopedOutboundSendIntent(sendIntentScope));
    const [error, setError] = useState<string | null>(null);
    const [attachments, setAttachments] = useState<ReplyAttachment[]>([]);
    const pendingUploadsRef = useRef<Set<Promise<void>>>(new Set());
    const attachmentUploadPoolRef = useRef<{ active: number; queue: Array<() => void> }>({ active: 0, queue: [] });
    const [pendingUploadsCount, setPendingUploadsCount] = useState(0);
    const [showBcc, setShowBcc] = useState(false);
    const [bcc, setBcc] = useState('');
    const [subject, setSubject] = useState(
        replyEmail.subject.startsWith('Re:') ? replyEmail.subject : `Re: ${replyEmail.subject}`
    );

    useEffect(() => {
        const preventUnconfirmedSendExit = (event: BeforeUnloadEvent) => {
            if (!sendInFlightRef.current && !sendIntentRef.current) return;
            event.preventDefault();
            event.returnValue = '';
        };
        window.addEventListener('beforeunload', preventUnconfirmedSendExit);
        return () => window.removeEventListener('beforeunload', preventUnconfirmedSendExit);
    }, []);

    // Confirm Send Dialog State
    const [showConfirmSend, setShowConfirmSend] = useState(false);

    // Minimize & Auxiliary Sidebar State
    const [isMinimized, setIsMinimized] = useState(false);
    const [auxTab, setAuxTab] = useState<'draft' | 'faq' | 'knowledge'>(canUseReplyFaq ? 'faq' : 'knowledge');

    const { isDragging, position, modalRef, handleDragStart } = useReplyEditorDrag(isMinimized);

    // Initialize Tiptap editor
    const editor = useEditor({
        extensions: [
            StarterKit.configure({
                link: {
                    openOnClick: false,
                },
            }),
            TiptapImage,
            Placeholder.configure({
                placeholder: '输入您的回复内容...',
            }),
        ],
        editorProps: {
            attributes: {
                class: 'rich-editor-content',
            },
        },
    });

    const {
        isPolishing,
        polishResult,
        polishedChinese,
        originalText,
        setOriginalText,
        detectedLanguage,
        targetLanguage,
        runSmartPolish,
        handleSmartPolish,
        applyPolish,
        cancelPolish,
    } = useReplySmartPolish({
        emailId: replyEmail.id,
        canUseAiAssist,
        editor,
        setError,
    });

    useEffect(() => {
        if (!editor || !onInsertHost) return;
        onInsertHost((text: string) => {
            if (editor.isDestroyed) return;
            editor.chain().focus().insertContent(plainTextToHtml(text)).run();
            setAuxTab('draft');
        });
        return () => onInsertHost(null);
    }, [editor, onInsertHost]);
    useEffect(() => {
        if (knowledgeEmailId) queueMicrotask(() => setAuxTab('knowledge'));
    }, [knowledgeEmailId]);

    const trackPendingUpload = (promise: Promise<void>) => {
        pendingUploadsRef.current.add(promise);
        setPendingUploadsCount(pendingUploadsRef.current.size);
        promise.finally(() => {
            pendingUploadsRef.current.delete(promise);
            setPendingUploadsCount(pendingUploadsRef.current.size);
        });
    };

    const waitForPendingUploads = async () => {
        const pending = Array.from(pendingUploadsRef.current);
        if (pending.length === 0) return;

        // Add 30s timeout to prevent indefinite blocking from orphaned promises
        const UPLOAD_WAIT_TIMEOUT_MS = 30_000;
        const timeout = new Promise<void>((_, reject) =>
            setTimeout(() => reject(new Error('等待上传超时')), UPLOAD_WAIT_TIMEOUT_MS)
        );

        try {
            await Promise.race([
                Promise.allSettled(pending),
                timeout,
            ]);
        } catch {
            // Timeout occurred - clear orphaned promises to unblock future sends
            console.warn('[RichReplyEditor] Upload wait timeout, clearing pending uploads');
            pendingUploadsRef.current.clear();
            setPendingUploadsCount(0);
        }
    };

    const ATTACHMENT_UPLOAD_CONCURRENCY = 3;
    const scheduleAttachmentUpload = (task: () => Promise<void>) => {
        return new Promise<void>((resolve, reject) => {
            const run = () => {
                attachmentUploadPoolRef.current.active += 1;
                task()
                    .then(resolve)
                    .catch(reject)
                    .finally(() => {
                        attachmentUploadPoolRef.current.active -= 1;
                        const next = attachmentUploadPoolRef.current.queue.shift();
                        if (next) next();
                    });
            };

            if (attachmentUploadPoolRef.current.active < ATTACHMENT_UPLOAD_CONCURRENCY) {
                run();
                return;
            }

            attachmentUploadPoolRef.current.queue.push(run);
        });
    };

    const makeLocalId = () => `${Date.now()}-${Math.random().toString(16).slice(2)}`;

    // Handle image paste
    const handlePaste = async (e: React.ClipboardEvent) => {
        const items = e.clipboardData?.items;
        if (!items) return;

        for (const item of Array.from(items)) {
            if (item.type.indexOf('image') !== -1) {
                e.preventDefault();
                const file = item.getAsFile();
                if (file) {
                    await uploadImage(file, { source: 'paste' });
                }
            }
        }
    };

    const uploadImage = async (file: File, options?: { source?: 'paste' | 'picker' }) => {
        const request = (async () => {
            setError(null);

            const source = options?.source || 'picker';
            const processed = source === 'picker'
                ? await maybeCompressPickedImage(file, { checkDimensions: true, allowLargerOutput: true })
                : file;

            // Check file size before upload (10MB limit, aligns with server)
            const maxSize = MAX_INLINE_IMAGE_BYTES;
            if (processed.size > maxSize) {
                const maxMb = Math.round(maxSize / 1024 / 1024);
                const currentMb = (processed.size / 1024 / 1024).toFixed(1);
                if (source === 'picker' && processed !== file) {
                    const originalMb = (file.size / 1024 / 1024).toFixed(1);
                    setError(`图片上传失败：压缩后仍超过限制（最大 ${maxMb}MB，原图 ${originalMb}MB，压缩后 ${currentMb}MB）`);
                } else {
                    setError(`图片上传失败：图片大小超过限制（最大 ${maxMb}MB，当前 ${currentMb}MB）`);
                }
                return;
            }

            const token = localStorage.getItem('token');
            if (!token) {
                setError('未授权，请先登录');
                return;
            }

            const uploadId = `img-${makeLocalId()}`;
            try {
                const uploaded = await wsUploadFile({
                    kind: 'image',
                    file: processed,
                    source,
                    uploadId,
                });

                const imageParams = new URLSearchParams({ disposition: 'inline' });
                if (uploaded.accessToken) imageParams.set('access_token', uploaded.accessToken);
                const imageUrl = `${uploaded.url}?${imageParams.toString()}`;
                editor?.chain().focus().setImage({ src: imageUrl }).run();
            } catch (err) {
                const message = err instanceof Error ? err.message : '网络错误';
                setError(`图片上传失败：${message}`);
            }
        })();

        trackPendingUpload(request);
        await request;
    };

    const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
        const input = e.currentTarget;
        const filesList = input.files;
        if (!filesList || filesList.length === 0) return;
        const selectedFiles: File[] = Array.from(filesList);

        setError(null);

        // Check file sizes before upload (25MB per file, 25MB per outgoing email)
        const maxSize = MAX_ATTACHMENT_BYTES;
        const oversizedFiles = selectedFiles.filter(f => f.size > maxSize);
        if (oversizedFiles.length > 0) {
            const names = oversizedFiles.map(f => `${f.name} (${(f.size / 1024 / 1024).toFixed(1)}MB)`).join('、');
            const maxMb = maxSize / (1024 * 1024);
            setError(`以下文件超过大小限制（最大 ${maxMb}MB）：${names}`);
            input.value = '';
            return;
        }

        // Failed uploads are never sent, so they do not count toward the per-email total.
        const existingBytes = attachments
            .filter(attachment => attachment.status !== 'failed')
            .reduce((sum, attachment) => sum + (attachment.size || 0), 0);
        const selectedBytes = selectedFiles.reduce((sum, file) => sum + file.size, 0);
        if (existingBytes + selectedBytes > maxSize) {
            const addedMb = (existingBytes / 1024 / 1024).toFixed(1);
            const maxMb = maxSize / (1024 * 1024);
            setError(`附件总大小不能超过 ${maxMb}MB（当前已添加 ${addedMb} MB）`);
            input.value = '';
            return;
        }

        const batchId = makeLocalId();
        const pendingItems: ReplyAttachment[] = selectedFiles.map((f) => ({
            id: `${batchId}-${makeLocalId()}`,
            filename: f.name,
            size: f.size,
            mimetype: f.type || undefined,
            status: 'uploading',
        }));
        setAttachments(prev => [...prev, ...pendingItems]);

        // Reset input early to allow selecting the same file again even if we await below.
        input.value = '';

        const markFailed = (id: string, message: string) => {
            setAttachments((prev) => prev.map((a) => {
                if (a.id !== id || a.status !== 'uploading') return a;
                return { ...a, status: 'failed', error: message };
            }));
        };

        const markReady = (id: string, info: { url: string; filename: string; size: number; mimetype?: string }) => {
            setAttachments((prev) => prev.map((a) => {
                if (a.id !== id || a.status !== 'uploading') return a;
                if (!info?.url) return { ...a, status: 'failed', error: '上传失败：响应缺少文件URL' };
                return {
                    ...a,
                    url: String(info.url),
                    filename: String(info.filename || a.filename),
                    size: Number(info.size || a.size),
                    mimetype: String(info.mimetype || a.mimetype || ''),
                    status: 'ready',
                    error: undefined,
                };
            }));
        };

        const uploadOne = async (file: File, id: string) => {
            try {
                const uploaded = await wsUploadFile({
                    kind: 'attachment',
                    file,
                    source: 'attachment',
                    uploadId: id,
                });
                markReady(id, uploaded);
            } catch (err) {
                console.error('Attachment upload failed:', err);
                const message = err instanceof Error ? err.message : '网络错误';
                markFailed(id, `附件上传失败：${message}`);
            }
        };

        for (let i = 0; i < selectedFiles.length; i += 1) {
            const file = selectedFiles[i];
            const item = pendingItems[i];
            const request = scheduleAttachmentUpload(() => uploadOne(file, item.id));
            trackPendingUpload(request);
        }
    };

    const removeAttachment = (id: string) => {
        setAttachments(current => current.filter(attachment => attachment.id !== id));
    };

    const readyAttachments = attachments.filter(attachment => attachment.status === 'ready' && attachment.url);
    const hasPendingAttachments = pendingUploadsCount > 0
        || attachments.some(attachment => attachment.status === 'uploading');
    const hasFailedAttachments = attachments.some(attachment => attachment.status === 'failed');

    // Show confirm dialog before sending
    const handleSendClick = () => {
        if (!editor) return;
        if (hasPendingAttachments || hasFailedAttachments) return;

        const htmlContent = editor.getHTML();
        if (!htmlContent || htmlContent === '<p></p>') {
            setError('请输入回复内容');
            return;
        }

        setShowConfirmSend(true);
    };

    // Actually send email after confirmation
    const confirmSend = async () => {
        if (!editor || sendInFlightRef.current) return;
        sendInFlightRef.current = true;
        const reservedIntent = reserveScopedOutboundSendIntent(
            sendIntentScope,
            sendIntentRef.current,
        );
        let activeIntent: OutboundSendLease | null = reservedIntent;
        let smtpStarted = false;
        sendIntentRef.current = reservedIntent;

        const htmlContent = editor.getHTML();

        try {
            setSending(true);
            setError(null);
            setShowConfirmSend(false);

            // Ensure all uploads are finished before sending (attachments + inline images).
            await waitForPendingUploads();

            if (attachments.some(attachment => attachment.status !== 'ready' || !attachment.url)) {
                settleScopedOutboundSendIntent(sendIntentScope, reservedIntent, 'cancelled');
                sendIntentRef.current = getScopedOutboundSendIntent(sendIntentScope);
                activeIntent = null;
                return;
            }

            // Parse BCC
            const bccList = bcc.split(/[,;]/).map(e => e.trim()).filter(e => e);

            const replyRequest = {
                content: htmlContent,
                isHtml: true,
                attachments: readyAttachments.map(att => ({
                    filename: att.filename,
                    path: toServerUploadPath(att.url || ''),
                    size: att.size,
                    contentType: att.mimetype,
                })),
                bcc: bccList,
                subject,
            };
            const intent = bindScopedOutboundSendIntent(
                sendIntentScope,
                reservedIntent,
                JSON.stringify(replyRequest),
            );
            if (!intent) {
                settleScopedOutboundSendIntent(sendIntentScope, reservedIntent, 'cancelled');
                activeIntent = null;
                sendIntentRef.current = getScopedOutboundSendIntent(sendIntentScope);
                setError('上次发送结果尚未确认，请恢复上次内容后重试，避免重复发送');
                return;
            }
            activeIntent = intent;
            sendIntentRef.current = intent;

            const { api } = await import('../api/client');
            smtpStarted = true;
            await api.replyToEmail(
                replyEmail.id,
                replyRequest.content,
                replyRequest.isHtml,
                replyRequest.attachments,
                replyRequest.bcc,
                replyRequest.subject,
                intent.idempotencyKey,
                replySuggestionId,
            );

            settleScopedOutboundSendIntent(sendIntentScope, intent, 'confirmed');
            sendIntentRef.current = getScopedOutboundSendIntent(sendIntentScope);
            onSent();
            onClose();
        } catch (err) {
            console.error('Failed to send reply:', err);
            const preserveIntent = smtpStarted
                && (!(err instanceof OutboundSendApiError) || err.preserveIntent);
            if (activeIntent) {
                settleScopedOutboundSendIntent(
                    sendIntentScope,
                    activeIntent,
                    preserveIntent ? 'unknown' : (smtpStarted ? 'confirmed' : 'cancelled'),
                );
            }
            sendIntentRef.current = getScopedOutboundSendIntent(sendIntentScope);
            setError(err instanceof Error ? err.message : '发送失败，请重试');
        } finally {
            sendInFlightRef.current = false;
            setSending(false);
        }
    };

    const cancelConfirmSend = () => {
        setShowConfirmSend(false);
    };

    const closeEditor = () => {
        if (sendInFlightRef.current || sendIntentRef.current) return;
        onClose();
    };

    const handleInsertFaq = (body: string) => {
        if (!editor) return;
        editor.chain().focus().insertContent(plainTextToHtml(body)).run();
    };

    const selectAux = (tab: 'faq' | 'knowledge') => {
        setAuxTab(tab);
        if (tab === 'knowledge' && !knowledgePanel) onOpenKnowledge?.(replyEmail);
    };
    const toggleAux = (tab: 'faq' | 'knowledge') => {
        if (auxTab === tab) setAuxTab('draft');
        else selectAux(tab);
    };

    const hasAuxiliary = canUseReplyFaq || canUseKnowledge || Boolean(knowledgePanel);
    const auxiliaryVisible = hasAuxiliary && !isPolishing && polishResult === null && !isMinimized;

    return (
        <div className={`reply-editor-overlay ${isMinimized ? 'minimized' : ''}`}>
            {/* Minimized State - Bottom Right Card */}
            <div
                className={`reply-editor-minimized ${isMinimized ? 'visible' : ''}`}
                onClick={() => setIsMinimized(false)}
            >
                <div className="minimized-icon">✉️</div>
                <div className="minimized-info">
                    <span className="minimized-title">回复邮件</span>
                    <span className="minimized-subject">{subject.substring(0, 30)}...</span>
                </div>
                <button className="btn-restore" onClick={(e) => { e.stopPropagation(); setIsMinimized(false); }} title="恢复">
                    <Maximize2 size={16} />
                </button>
            </div>

            {/* Normal Modal - Always rendered, visibility controlled by CSS */}
            <div
                className={`reply-editor-modal rich-editor ${isDragging ? 'dragging' : ''} ${isMinimized ? 'modal-minimized' : ''} ${auxiliaryVisible ? 'auxiliary-enabled' : ''} auxiliary-${auxTab}`}
                ref={modalRef}
                style={{
                    transform: `translate(${position.x}px, ${position.y}px)`,
                    cursor: isDragging ? 'grabbing' : 'auto',
                }}
                onClick={(e) => e.stopPropagation()}
                onPaste={handlePaste}
                onMouseDown={handleDragStart}
            >
                <div className="reply-editor-compose-pane">
                    {/* Header - Draggable */}
                    <div className="reply-editor-header" style={{ cursor: 'grab' }}>
                        <h3>回复邮件</h3>
                        <div className="header-actions">
                            <button className="btn-minimize" onClick={() => setIsMinimized(true)} title="最小化">
                                <Minus size={18} />
                            </button>
                            <button
                                className="btn-close"
                                onClick={closeEditor}
                                title="关闭"
                                disabled={sending || sendIntentRef.current !== null}
                            >
                                <X size={20} />
                            </button>
                        </div>
                    </div>

                    {/* Email Info (Hidden when polishing or comparing) */}
                    {!polishResult && !isPolishing && (
                        <div className="reply-editor-info">
                            <div className="info-row">
                                <span className="info-label">收件人:</span>
                                <span className="info-value">{replyEmail.from}</span>
                                <button
                                    className="btn-add-cc"
                                    title="添加密送"
                                    onClick={() => setShowBcc(!showBcc)}
                                >
                                    <MailPlus size={14} /> 密送
                                </button>
                            </div>

                            {showBcc && (
                                <div className="info-row">
                                    <span className="info-label">密送:</span>
                                    <input
                                        className="input-bcc"
                                        type="text"
                                        placeholder="如有多个地址用逗号分隔"
                                        value={bcc}
                                        onChange={(e) => setBcc(e.target.value)}
                                    />
                                </div>
                            )}

                            <div className="info-row">
                                <span className="info-label">主题:</span>
                                <input
                                    className="input-subject"
                                    type="text"
                                    value={subject}
                                    onChange={(e) => setSubject(e.target.value)}
                                    placeholder="输入邮件主题"
                                />
                            </div>
                        </div>
                    )}

                    {/* Toolbar (Hidden when polishing or comparing) */}
                    {!polishResult && !isPolishing && (
                        <ReplyEditorToolbar
                            editor={editor}
                            canUseAiAssist={canUseAiAssist}
                            isPolishing={isPolishing}
                            pendingUploadsCount={pendingUploadsCount}
                            canUseReplyFaq={canUseReplyFaq}
                            canUseKnowledge={canUseKnowledge}
                            auxTab={auxTab}
                            onPickImage={(file) => uploadImage(file, { source: 'picker' })}
                            onFileSelect={handleFileSelect}
                            onSmartPolish={handleSmartPolish}
                            onToggleAux={toggleAux}
                        />
                    )}

                    {/* Main Content Area: Editor OR Comparison */}
                    {(polishResult !== null || isPolishing) ? (
                        <ReplyPolishComparison
                            isPolishing={isPolishing}
                            polishResult={polishResult}
                            polishedChinese={polishedChinese}
                            originalText={originalText}
                            detectedLanguage={detectedLanguage}
                            targetLanguage={targetLanguage}
                            onOriginalTextChange={setOriginalText}
                            onRepolish={async () => {
                                setError(null);
                                await runSmartPolish(originalText);
                            }}
                            onCancel={cancelPolish}
                            onApply={applyPolish}
                        />
                    ) : (
                        <div className="reply-editor-main">
                            <div className="reply-editor-main-pane">
                                <div
                                    className="reply-editor-body"
                                    onClick={() => editor?.chain().focus().run()}
                                >
                                    <EditorContent editor={editor} />
                                </div>

                                {attachments.length > 0 && (
                                    <ReplyAttachmentList attachments={attachments} onRemove={removeAttachment} />
                                )}
                            </div>
                        </div>
                    )}

                    {/* Error Message */}
                    {error && <div className="reply-error" role="alert">{error}</div>}

                    {/* Actions (Hidden when comparing) */}
                    {!polishResult && (
                        <div className="reply-editor-actions">
                            <div className="action-buttons">
                                <button
                                    className="btn-cancel"
                                    onClick={closeEditor}
                                    disabled={sending || sendIntentRef.current !== null}
                                >
                                    取消
                                </button>
                                <button
                                    className="btn-send"
                                    onClick={handleSendClick}
                                    disabled={sending || hasPendingAttachments || hasFailedAttachments}
                                >
                                    {sending ? (
                                        <>
                                            <Loader size={16} className="spinning" />
                                            发送中...
                                        </>
                                    ) : (
                                        <>
                                            <Send size={16} />
                                            发送
                                        </>
                                    )}
                                </button>
                            </div>
                        </div>
                    )}

                    {/* Confirm Send Dialog */}
                    {showConfirmSend && (
                        <ReplyConfirmSendDialog
                            recipient={replyEmail.from}
                            subject={subject}
                            readyAttachmentCount={readyAttachments.length}
                            sending={sending}
                            onCancel={cancelConfirmSend}
                            onConfirm={confirmSend}
                        />
                    )}
                </div>

                {hasAuxiliary && <aside className="reply-auxiliary" hidden={!auxiliaryVisible || auxTab === 'draft'}>
                    <header className="reply-aux-header">
                        <div className="reply-aux-switch" role="tablist" aria-label="回复辅助区">
                            {canUseReplyFaq && <button type="button" role="tab" aria-selected={auxTab === 'faq'} onClick={() => selectAux('faq')}>FAQ</button>}
                            {canUseKnowledge && <button type="button" role="tab" aria-selected={auxTab === 'knowledge'} onClick={() => selectAux('knowledge')}>知识库</button>}
                        </div>
                        <button type="button" className="reply-aux-close" title="关闭侧栏" aria-label="关闭侧栏" onClick={() => setAuxTab('draft')}><X size={16} /></button>
                    </header>
                    {canUseReplyFaq && <div className="reply-aux-page" hidden={auxTab !== 'faq'}>
                        <ReplyFaqSidebar email={replyEmail} canManage={canManageReplyFaq} onInsert={handleInsertFaq} />
                    </div>}
                    <div className="reply-aux-page" hidden={auxTab !== 'knowledge'}>{isValidElement<{ embedded?: boolean }>(knowledgePanel) ? cloneElement(knowledgePanel, { embedded: true }) : <button type="button" onClick={() => onOpenKnowledge?.(replyEmail)}><BookOpen size={16} />打开知识库</button>}</div>
                </aside>}
            </div>
        </div>
    );
}
