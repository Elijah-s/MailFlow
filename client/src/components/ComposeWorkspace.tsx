import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useEditor, EditorContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Image from '@tiptap/extension-image';
import Placeholder from '@tiptap/extension-placeholder';
import {
    AlertCircle,
    Bold,
    Check,
    ChevronDown,
    Image as ImageIcon,
    Italic,
    List,
    ListOrdered,
    Loader2,
    Mail,
    Minus,
    Paperclip,
    RotateCcw,
    Send,
    Sparkles,
    Trash2,
    X,
} from 'lucide-react';
import { api, OutboundSendApiError } from '../api/client';
import type { Email, MailAccount } from '../api/client';
import { getAccountTabLabel } from '../utils/accountDisplay';
import {
    bindScopedOutboundSendIntent,
    reserveScopedOutboundSendIntent,
    settleScopedOutboundSendIntent,
    type OutboundSendIntent,
} from '../utils/outboundSendIntent';
import {
    MAX_ATTACHMENT_BYTES,
    MAX_ATTACHMENT_COUNT,
    MAX_INLINE_IMAGE_BYTES,
    MAX_TOTAL_ATTACHMENT_BYTES,
    maybeCompressPickedImage,
    toServerUploadPath,
    wsUploadFile,
} from '../utils/uploadAttachmentWs';
import { RecipientChipsInput, type RecipientChipsInputHandle } from './RecipientChipsInput';
import { isValidRecipientEmail } from '../utils/recipientEmail';
import ReplyAttachmentList, { type ReplyAttachment } from './ReplyAttachmentList';
import { parseSmartPolishStreamPreview } from '../utils/polishText';
import './ComposeWorkspace.css';

const MAX_COMPOSE_RECIPIENTS = 20;
const MAX_SUBJECT_LENGTH = 255;

const TARGET_LANGUAGES = [
    { value: 'English', label: '英文' },
    { value: 'Chinese', label: '中文' },
    { value: 'Japanese', label: '日文' },
    { value: 'Korean', label: '韩文' },
    { value: 'German', label: '德文' },
    { value: 'French', label: '法文' },
    { value: 'Spanish', label: '西班牙文' },
    { value: 'Russian', label: '俄语' },
] as const;

interface ComposePolishStreamState {
    active: boolean;
    loading: boolean;
    draft: string;
    polished: string;
    chineseReview: string;
    targetLanguage: string;
    error: string | null;
}

interface ComposeDraftSummary {
    subject: string;
    recipientCount: number;
    hasContent: boolean;
}

interface ComposeWorkspaceProps {
    accounts: MailAccount[];
    defaultAccountId?: number | null;
    canUseAiAssist: boolean;
    visible: boolean;
    onMinimize: () => void;
    onClose: () => void;
    onSent: (sentEmail: Email | null) => void;
    onSummaryChange?: (summary: ComposeDraftSummary) => void;
}

function escapeHtmlText(text: string): string {
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function plainTextToHtml(text: string): string {
    return text
        .split(/\n{2,}/)
        .map(paragraph => `<p>${escapeHtmlText(paragraph).replace(/\n/g, '<br>')}</p>`)
        .join('');
}

const ComposeWorkspace: React.FC<ComposeWorkspaceProps> = ({
    accounts,
    defaultAccountId = null,
    canUseAiAssist,
    visible,
    onMinimize,
    onClose,
    onSent,
    onSummaryChange,
}) => {
    const activeAccounts = useMemo(
        () => accounts.filter(acc => acc.isActive !== false),
        [accounts],
    );

    const resolveInitialAccountId = useCallback((): number | null => {
        if (defaultAccountId && activeAccounts.some(a => a.id === defaultAccountId)) {
            return defaultAccountId;
        }
        return activeAccounts[0]?.id ?? null;
    }, [activeAccounts, defaultAccountId]);

    const [accountId, setAccountId] = useState<number | null>(resolveInitialAccountId);
    const [toList, setToList] = useState<string[]>([]);
    const [ccList, setCcList] = useState<string[]>([]);
    const [bccList, setBccList] = useState<string[]>([]);
    const [showCc, setShowCc] = useState(false);
    const [showBcc, setShowBcc] = useState(false);
    const [subject, setSubject] = useState('');
    const [attachments, setAttachments] = useState<ReplyAttachment[]>([]);
    const [targetLanguage, setTargetLanguage] = useState<string>('English');
    const [sending, setSending] = useState(false);
    const [confirmingSend, setConfirmingSend] = useState(false);
    const [confirmingDiscard, setConfirmingDiscard] = useState(false);
    const [errorBanner, setErrorBanner] = useState<string | null>(null);
    const [isDragOver, setIsDragOver] = useState(false);
    const [uploadingInlineCount, setUploadingInlineCount] = useState(0);
    const [editorTick, setEditorTick] = useState(0);

    const [polishState, setPolishState] = useState<ComposePolishStreamState>({
        active: false,
        loading: false,
        draft: '',
        polished: '',
        chineseReview: '',
        targetLanguage: 'English',
        error: null,
    });

    const draftSessionIdRef = useRef<string>(`compose-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    const pendingIntentRef = useRef<OutboundSendIntent | null>(null);
    const toInputRef = useRef<RecipientChipsInputHandle>(null);
    const ccInputRef = useRef<RecipientChipsInputHandle>(null);
    const bccInputRef = useRef<RecipientChipsInputHandle>(null);
    const imageInputRef = useRef<HTMLInputElement>(null);
    const attachmentInputRef = useRef<HTMLInputElement>(null);
    const polishAbortRef = useRef<AbortController | null>(null);
    const uploadSeqRef = useRef(0);
    const dragDepthRef = useRef(0);

    // Keep accountId valid if accounts load asynchronously
    useEffect(() => {
        if (!accountId && activeAccounts.length > 0) {
            setAccountId(resolveInitialAccountId());
        } else if (accountId && activeAccounts.length > 0 && !activeAccounts.some(a => a.id === accountId)) {
            setAccountId(activeAccounts[0].id);
        }
    }, [accountId, activeAccounts, resolveInitialAccountId]);

    const selectedAccount = useMemo(
        () => activeAccounts.find(a => a.id === accountId) || null,
        [activeAccounts, accountId],
    );

    const editor = useEditor({
        extensions: [
            StarterKit.configure({
                link: { openOnClick: false },
            }),
            Image.configure({
                inline: true,
                allowBase64: false,
            }),
            Placeholder.configure({
                placeholder: '输入邮件正文… 支持粘贴截图、拖放附件，或先写中文再用右上角 AI 智能润色',
            }),
        ],
        content: '',
        onUpdate: () => {
            setEditorTick(t => t + 1);
            setErrorBanner(null);
        },
    });

    const plainBodyText = useMemo(() => {
        void editorTick;
        return editor ? editor.getText().trim() : '';
    }, [editor, editorTick]);

    const hasInlineImages = useMemo(() => {
        void editorTick;
        return editor ? /<img\b/i.test(editor.getHTML()) : false;
    }, [editor, editorTick]);

    const totalRecipients = toList.length + ccList.length + bccList.length;
    const hasUploadingAttachment = useMemo(
        () => attachments.some(att => att.status === 'uploading'),
        [attachments],
    );
    const hasFailedAttachment = useMemo(
        () => attachments.some(att => att.status === 'failed' || Boolean(att.error)),
        [attachments],
    );
    const hasUploadingMedia = hasUploadingAttachment || uploadingInlineCount > 0;

    const isDirty = Boolean(
        toList.length > 0
        || ccList.length > 0
        || bccList.length > 0
        || subject.trim()
        || plainBodyText
        || hasInlineImages
        || attachments.length > 0,
    );

    useEffect(() => {
        onSummaryChange?.({
            subject: subject.trim(),
            recipientCount: totalRecipients,
            hasContent: isDirty,
        });
    }, [subject, totalRecipients, isDirty, onSummaryChange]);

    // Warn before closing tab if draft is dirty or sending
    useEffect(() => {
        const handleBeforeUnload = (e: BeforeUnloadEvent) => {
            if (isDirty || sending) {
                e.preventDefault();
                e.returnValue = '';
            }
        };
        window.addEventListener('beforeunload', handleBeforeUnload);
        return () => window.removeEventListener('beforeunload', handleBeforeUnload);
    }, [isDirty, sending]);

    useEffect(() => () => {
        polishAbortRef.current?.abort();
    }, []);

    const uploadInlineImage = useCallback(async (rawFile: File, source: 'paste' | 'picker') => {
        if (!editor) return;
        setErrorBanner(null);
        const file = source === 'picker' ? await maybeCompressPickedImage(rawFile) : rawFile;
        if (file.size > MAX_INLINE_IMAGE_BYTES) {
            setErrorBanner(`图片「${file.name}」超过 10MB 限制，请压缩后重试`);
            return;
        }
        const uploadId = `img-${Date.now()}-${++uploadSeqRef.current}`;
        setUploadingInlineCount(c => c + 1);
        try {
            const uploaded = await wsUploadFile({ kind: 'image', file, source, uploadId });
            const src = uploaded.accessToken
                ? `${uploaded.url}?disposition=inline&access_token=${encodeURIComponent(uploaded.accessToken)}`
                : uploaded.url;
            editor.chain().focus().setImage({ src, alt: uploaded.filename }).run();
        } catch (err) {
            setErrorBanner(err instanceof Error ? err.message : '图片上传失败');
        } finally {
            setUploadingInlineCount(c => Math.max(0, c - 1));
        }
    }, [editor]);

    const handleAttachFiles = useCallback((files: FileList | File[]) => {
        setErrorBanner(null);
        const incoming = Array.from(files);
        if (incoming.length === 0) return;

        const existingValid = attachments.filter(att => !att.error);
        let runningCount = existingValid.length;
        let runningTotalBytes = existingValid.reduce((sum, att) => sum + (att.size || 0), 0);

        const toUpload: Array<{ id: string; file: File }> = [];
        for (const file of incoming) {
            if (runningCount >= MAX_ATTACHMENT_COUNT) {
                setErrorBanner(`单封邮件最多添加 ${MAX_ATTACHMENT_COUNT} 个附件`);
                break;
            }
            if (file.size > MAX_ATTACHMENT_BYTES) {
                setErrorBanner(`附件「${file.name}」超过单个 25MB 上限`);
                continue;
            }
            if (runningTotalBytes + file.size > MAX_TOTAL_ATTACHMENT_BYTES) {
                setErrorBanner('所有附件总大小不能超过 25MB');
                break;
            }
            runningCount += 1;
            runningTotalBytes += file.size;
            const id = `att-${Date.now()}-${++uploadSeqRef.current}`;
            toUpload.push({ id, file });
        }

        if (toUpload.length === 0) return;

        setAttachments(prev => [
            ...prev,
            ...toUpload.map(({ id, file }) => ({
                id,
                filename: file.name,
                url: '',
                size: file.size,
                mimetype: file.type || 'application/octet-stream',
                status: 'uploading' as const,
            })),
        ]);

        for (const { id, file } of toUpload) {
            void wsUploadFile({ kind: 'attachment', file, source: 'attachment', uploadId: id })
                .then(uploaded => {
                    setAttachments(prev => prev.map(item =>
                        item.id === id
                            ? {
                                ...item,
                                filename: uploaded.filename,
                                url: uploaded.url,
                                size: uploaded.size,
                                mimetype: uploaded.mimetype || item.mimetype,
                                status: 'ready' as const,
                                error: undefined,
                            }
                            : item,
                    ));
                })
                .catch(err => {
                    const msg = err instanceof Error ? err.message : '上传失败';
                    setAttachments(prev => prev.map(item =>
                        item.id === id ? { ...item, status: 'failed' as const, error: msg } : item,
                    ));
                });
        }
    }, [attachments]);

    const removeAttachment = useCallback((id: string) => {
        setAttachments(prev => prev.filter(item => item.id !== id));
    }, []);

    const handleEditorPaste = useCallback((e: React.ClipboardEvent) => {
        const items = e.clipboardData?.items;
        if (!items) return;
        for (const item of Array.from(items)) {
            if (item.type.startsWith('image/')) {
                const file = item.getAsFile();
                if (file) {
                    e.preventDefault();
                    void uploadInlineImage(file, 'paste');
                    return;
                }
            }
        }
    }, [uploadInlineImage]);

    const handleDragEnter = useCallback((e: React.DragEvent) => {
        e.preventDefault();
        if (sending || polishState.active) return;
        dragDepthRef.current += 1;
        setIsDragOver(true);
    }, [sending, polishState.active]);

    const handleDragOver = useCallback((e: React.DragEvent) => {
        e.preventDefault();
    }, []);

    const handleDragLeave = useCallback((e: React.DragEvent) => {
        e.preventDefault();
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setIsDragOver(false);
    }, []);

    const handleDrop = useCallback((e: React.DragEvent) => {
        e.preventDefault();
        dragDepthRef.current = 0;
        setIsDragOver(false);
        if (sending || polishState.active) return;
        if (e.dataTransfer?.files?.length) {
            handleAttachFiles(e.dataTransfer.files);
        }
    }, [handleAttachFiles, sending, polishState.active]);

    // AI Smart Polish for Compose
    const runComposePolish = useCallback(async (overrideDraft?: string) => {
        if (!canUseAiAssist || !selectedAccount) return;
        const sourceText = (overrideDraft ?? plainBodyText).trim();
        if (!sourceText) {
            setErrorBanner('请先在正文区输入想表达的内容，再使用智能润色');
            return;
        }
        setErrorBanner(null);
        polishAbortRef.current?.abort();
        const controller = new AbortController();
        polishAbortRef.current = controller;

        setPolishState({
            active: true,
            loading: true,
            draft: sourceText,
            polished: '',
            chineseReview: '',
            targetLanguage,
            error: null,
        });

        let accumulated = '';
        try {
            const finalResult = await api.composePolishTextStream(
                {
                    accountId: selectedAccount.id,
                    text: sourceText,
                    targetLanguage,
                    recipientEmail: toList[0] || '',
                    subject: subject.trim(),
                },
                (chunk) => {
                    accumulated += chunk;
                    const parsed = parseSmartPolishStreamPreview(accumulated, {
                        stripLeadingSubject: true,
                        streaming: true,
                    });
                    setPolishState(prev => ({
                        ...prev,
                        polished: parsed.reply,
                        chineseReview: parsed.zhReview,
                    }));
                },
                () => {
                    accumulated = '';
                    setPolishState(prev => ({ ...prev, polished: '', chineseReview: '' }));
                },
                controller.signal,
            );
            setPolishState(prev => ({
                ...prev,
                loading: false,
                polished: finalResult.polished,
                chineseReview: typeof finalResult.polishedChinese === 'string' ? finalResult.polishedChinese : '',
                targetLanguage: finalResult.targetLanguage || targetLanguage,
                error: null,
            }));
        } catch (err) {
            if (controller.signal.aborted) return;
            const message = err instanceof Error ? err.message : '智能润色失败，请稍后重试';
            setPolishState(prev => ({
                ...prev,
                loading: false,
                polished: '',
                chineseReview: '',
                error: message,
            }));
        }
    }, [canUseAiAssist, selectedAccount, plainBodyText, targetLanguage, toList, subject]);

    const applyPolishedText = useCallback(() => {
        if (!editor || polishState.loading || polishState.error || !polishState.polished.trim()) return;
        editor.commands.setContent(plainTextToHtml(polishState.polished.trim()));
        setPolishState(prev => ({ ...prev, active: false, loading: false, error: null }));
        setEditorTick(t => t + 1);
    }, [editor, polishState.loading, polishState.error, polishState.polished]);

    const cancelPolish = useCallback(() => {
        polishAbortRef.current?.abort();
        setPolishState(prev => ({ ...prev, active: false, loading: false, error: null }));
    }, []);

    // Validation before opening confirm bar
    const validateBeforeSend = useCallback((overrides?: { to?: string[]; cc?: string[]; bcc?: string[] }): string | null => {
        const effTo = overrides?.to ?? toList;
        const effCc = overrides?.cc ?? ccList;
        const effBcc = overrides?.bcc ?? bccList;
        const effAll = [...effTo, ...effCc, ...effBcc];
        const effInvalid = effAll.filter(addr => !isValidRecipientEmail(addr));
        if (!selectedAccount) return '请先选择可用的发件邮箱';
        if (effTo.length === 0) return '请至少填写一个收件人邮箱';
        if (effInvalid.length > 0) return `存在格式错误的邮箱地址：${effInvalid[0]}`;
        if (effAll.length > MAX_COMPOSE_RECIPIENTS) return `收件人总数（含抄送、密送）不能超过 ${MAX_COMPOSE_RECIPIENTS} 个`;
        if (!subject.trim()) return '请填写邮件主题';
        if (subject.trim().length > MAX_SUBJECT_LENGTH) return `邮件主题不能超过 ${MAX_SUBJECT_LENGTH} 个字符`;
        const livePlainText = editor ? editor.getText().trim() : plainBodyText;
        const liveHasImages = editor ? /<img\b/i.test(editor.getHTML()) : hasInlineImages;
        if (!livePlainText && !liveHasImages) return '请填写邮件正文内容';
        if (hasUploadingMedia) return '图片或附件正在上传中，请稍候片刻再发送';
        if (hasFailedAttachment) return '存在上传失败的附件，请先移除或重新上传';
        return null;
    }, [
        selectedAccount,
        toList,
        ccList,
        bccList,
        subject,
        editor,
        plainBodyText,
        hasInlineImages,
        hasUploadingMedia,
        hasFailedAttachment,
    ]);

    const handleRequestSend = useCallback(() => {
        const flushedTo = toInputRef.current ? toInputRef.current.flush() : toList;
        const flushedCc = ccInputRef.current ? ccInputRef.current.flush() : ccList;
        const flushedBcc = bccInputRef.current ? bccInputRef.current.flush() : bccList;
        const validationError = validateBeforeSend({ to: flushedTo, cc: flushedCc, bcc: flushedBcc });
        if (validationError) {
            setErrorBanner(validationError);
            return;
        }
        setErrorBanner(null);
        setConfirmingDiscard(false);
        setConfirmingSend(true);
    }, [validateBeforeSend, toList, ccList, bccList]);

    const executeSend = useCallback(async () => {
        if (sending || !selectedAccount || !editor) return;
        const validationError = validateBeforeSend();
        if (validationError) {
            setConfirmingSend(false);
            setErrorBanner(validationError);
            return;
        }

        setSending(true);
        setErrorBanner(null);

        const htmlContent = editor.getHTML();
        const readyAttachments = attachments
            .filter(att => att.status === 'ready' && !att.error && att.url)
            .map(att => ({
                filename: att.filename,
                path: toServerUploadPath(att.url || ''),
                size: att.size,
                contentType: att.mimetype,
            }));

        const payload = {
            accountId: selectedAccount.id,
            to: toList,
            cc: ccList,
            bcc: bccList,
            subject: subject.trim(),
            content: htmlContent,
            isHtml: true,
            attachments: readyAttachments,
        };

        let scopeKey = `compose:${draftSessionIdRef.current}`;
        const fingerprint = JSON.stringify(payload);
        let lease = reserveScopedOutboundSendIntent(scopeKey, pendingIntentRef.current);
        let bound = bindScopedOutboundSendIntent(scopeKey, lease, fingerprint);
        if (!bound) {
            settleScopedOutboundSendIntent(scopeKey, lease, 'cancelled');
            draftSessionIdRef.current = `compose-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            pendingIntentRef.current = null;
            scopeKey = `compose:${draftSessionIdRef.current}`;
            lease = reserveScopedOutboundSendIntent(scopeKey, null);
            bound = bindScopedOutboundSendIntent(scopeKey, lease, fingerprint);
        }
        if (!bound) {
            setSending(false);
            setErrorBanner('无法初始化发送任务，请稍后重试');
            return;
        }
        pendingIntentRef.current = {
            idempotencyKey: bound.idempotencyKey,
            payloadSnapshot: fingerprint,
        };

        let settlement: 'cancelled' | 'unknown' | 'confirmed' = 'cancelled';
        try {
            const response = await api.composeEmail(payload, bound.idempotencyKey);
            settlement = 'confirmed';
            pendingIntentRef.current = null;
            setConfirmingSend(false);
            onSent(response.sentEmail || null);
        } catch (err) {
            if (err instanceof OutboundSendApiError) {
                settlement = err.preserveIntent ? 'unknown' : 'cancelled';
                if (!err.preserveIntent) pendingIntentRef.current = null;
                setErrorBanner(err.message);
            } else {
                settlement = 'unknown';
                setErrorBanner(err instanceof Error ? err.message : '发送邮件失败，请稍后重试');
            }
            setConfirmingSend(false);
        } finally {
            settleScopedOutboundSendIntent(scopeKey, bound, settlement);
            setSending(false);
        }
    }, [sending, selectedAccount, editor, validateBeforeSend, attachments, toList, ccList, bccList, subject, onSent]);

    const handleDiscardClick = useCallback(() => {
        if (!isDirty) {
            onClose();
            return;
        }
        setConfirmingSend(false);
        setConfirmingDiscard(true);
    }, [isDirty, onClose]);

    const handleWorkspaceKeyDown = useCallback((e: React.KeyboardEvent) => {
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !sending && !polishState.active) {
            e.preventDefault();
            if (confirmingSend) {
                void executeSend();
            } else {
                handleRequestSend();
            }
        }
    }, [sending, polishState.active, confirmingSend, executeSend, handleRequestSend]);

    const signatureHint = selectedAccount?.effectiveAiReplySignatureName
        || selectedAccount?.aiReplySignatureName
        || selectedAccount?.defaultAiReplySignatureName
        || '';

    return (
        <section
            className={`compose-workspace ${visible ? '' : 'is-hidden'} ${isDragOver ? 'is-drag-over' : ''}`}
            aria-label="新建邮件"
            aria-hidden={!visible}
            onKeyDown={handleWorkspaceKeyDown}
            onDragEnter={handleDragEnter}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
        >
            {/* Top flat editorial header */}
            <header className="compose-header">
                <div className="compose-header-left">
                    <Mail size={16} className="compose-header-icon" />
                    <h2 className="compose-title">新建邮件</h2>
                    {isDirty && <span className="compose-draft-tag">草稿未发送</span>}
                </div>
                <div className="compose-header-actions">
                    <button
                        type="button"
                        className="compose-ghost-btn"
                        onClick={onMinimize}
                        disabled={sending}
                        title="收起草稿去查看其他邮件，内容和附件都会保留"
                    >
                        <Minus size={14} />
                        <span>收起草稿</span>
                    </button>
                    <button
                        type="button"
                        className="compose-ghost-btn is-danger"
                        onClick={handleDiscardClick}
                        disabled={sending}
                    >
                        <Trash2 size={14} />
                        <span>放弃</span>
                    </button>
                </div>
            </header>

            {/* Discard confirmation bar */}
            {confirmingDiscard && (
                <div className="compose-inline-confirm is-warn" role="alert">
                    <span>当前邮件草稿尚未发送，确定放弃并清空内容吗？</span>
                    <div className="compose-inline-confirm-actions">
                        <button type="button" className="compose-btn-secondary" onClick={() => setConfirmingDiscard(false)}>
                            继续编辑
                        </button>
                        <button type="button" className="compose-btn-danger" onClick={onClose}>
                            确认放弃
                        </button>
                    </div>
                </div>
            )}

            {/* Error banner */}
            {errorBanner && (
                <div className="compose-error-banner" role="alert">
                    <AlertCircle size={15} />
                    <span>{errorBanner}</span>
                    <button
                        type="button"
                        className="compose-banner-close"
                        aria-label="关闭错误提示"
                        onClick={() => setErrorBanner(null)}
                    >
                        <X size={14} />
                    </button>
                </div>
            )}

            {activeAccounts.length === 0 && (
                <div className="compose-error-banner" role="alert">
                    <AlertCircle size={15} />
                    <span>当前没有已启用的系统发件邮箱，请先在邮箱管理中启用至少一个邮箱后再发送。</span>
                </div>
            )}

            {/* Flat hairline envelope fields */}
            <div className="compose-envelope">
                {/* Sender mailbox */}
                <div className="compose-field-row">
                    <label className="compose-field-label" htmlFor="compose-account-select">发件邮箱</label>
                    <div className="compose-account-row">
                        <div className="compose-select-wrap">
                            <select
                                id="compose-account-select"
                                className="compose-account-select"
                                value={accountId ?? ''}
                                onChange={(e) => {
                                    polishAbortRef.current?.abort();
                                    setAccountId(e.target.value ? Number(e.target.value) : null);
                                }}
                                disabled={sending || polishState.loading || activeAccounts.length === 0}
                            >
                                {activeAccounts.map(acc => (
                                    <option key={acc.id} value={acc.id}>
                                        {getAccountTabLabel(acc)} · {acc.email}
                                    </option>
                                ))}
                            </select>
                            <ChevronDown size={14} className="compose-select-chevron" aria-hidden="true" />
                        </div>
                        {signatureHint && (
                            <span className="compose-signature-hint" title="使用 AI 智能润色时会自动附带该发件邮箱的署名">
                                润色署名：{signatureHint}
                            </span>
                        )}
                    </div>
                </div>

                {/* To */}
                <div className="compose-field-row">
                    <label className="compose-field-label" htmlFor="compose-to-input">收件人</label>
                    <div className="compose-recipient-field-body">
                        <RecipientChipsInput
                            ref={toInputRef}
                            id="compose-to-input"
                            label="收件人"
                            recipients={toList}
                            onChange={(next) => { setToList(next); setErrorBanner(null); }}
                            placeholder="输入收件人邮箱，按回车或逗号分隔（支持批量粘贴）"
                            disabled={sending}
                            autoFocus={visible}
                        />
                        <div className="compose-recipient-controls">
                            <span
                                className={`compose-recipient-counter ${totalRecipients > MAX_COMPOSE_RECIPIENTS ? 'is-over' : ''}`}
                                title={`单封邮件最多 ${MAX_COMPOSE_RECIPIENTS} 个收件人（含抄送与密送）`}
                            >
                                {totalRecipients}/{MAX_COMPOSE_RECIPIENTS}
                            </span>
                            {!showCc && (
                                <button type="button" className="compose-link-btn" onClick={() => setShowCc(true)}>
                                    抄送
                                </button>
                            )}
                            {!showBcc && (
                                <button type="button" className="compose-link-btn" onClick={() => setShowBcc(true)}>
                                    密送
                                </button>
                            )}
                        </div>
                    </div>
                </div>

                {/* Cc */}
                {(showCc || ccList.length > 0) && (
                    <div className="compose-field-row">
                        <label className="compose-field-label" htmlFor="compose-cc-input">抄送</label>
                        <div className="compose-recipient-field-body">
                            <RecipientChipsInput
                                ref={ccInputRef}
                                id="compose-cc-input"
                                label="抄送"
                                recipients={ccList}
                                onChange={(next) => { setCcList(next); setErrorBanner(null); }}
                                placeholder="输入抄送邮箱（选填）"
                                disabled={sending}
                            />
                            {ccList.length === 0 && (
                                <button
                                    type="button"
                                    className="compose-link-btn"
                                    aria-label="收起抄送"
                                    onClick={() => setShowCc(false)}
                                >
                                    <X size={13} />
                                </button>
                            )}
                        </div>
                    </div>
                )}

                {/* Bcc */}
                {(showBcc || bccList.length > 0) && (
                    <div className="compose-field-row">
                        <label className="compose-field-label" htmlFor="compose-bcc-input">密送</label>
                        <div className="compose-recipient-field-body">
                            <RecipientChipsInput
                                ref={bccInputRef}
                                id="compose-bcc-input"
                                label="密送"
                                recipients={bccList}
                                onChange={(next) => { setBccList(next); setErrorBanner(null); }}
                                placeholder="输入密送邮箱（选填）"
                                disabled={sending}
                            />
                            {bccList.length === 0 && (
                                <button
                                    type="button"
                                    className="compose-link-btn"
                                    aria-label="收起密送"
                                    onClick={() => setShowBcc(false)}
                                >
                                    <X size={13} />
                                </button>
                            )}
                        </div>
                    </div>
                )}

                {/* Subject */}
                <div className="compose-field-row">
                    <label className="compose-field-label" htmlFor="compose-subject-input">主题</label>
                    <div className="compose-subject-wrap">
                        <input
                            id="compose-subject-input"
                            type="text"
                            className="compose-subject-input"
                            value={subject}
                            maxLength={MAX_SUBJECT_LENGTH}
                            onChange={(e) => {
                                setSubject(e.target.value.replace(/[\r\n]+/g, ' '));
                                setErrorBanner(null);
                            }}
                            placeholder="填写清晰的邮件主题"
                            disabled={sending}
                        />
                        {subject.length >= 200 && (
                            <span className="compose-subject-count">
                                {subject.length}/{MAX_SUBJECT_LENGTH}
                            </span>
                        )}
                    </div>
                </div>
            </div>

            {/* Formatting & AI Smart Polish toolbar */}
            <div className="compose-toolbar">
                <div className="compose-toolbar-group">
                    <button
                        type="button"
                        className={`compose-tool-btn ${editor?.isActive('bold') ? 'is-active' : ''}`}
                        onClick={() => editor?.chain().focus().toggleBold().run()}
                        disabled={sending || polishState.active}
                        title="加粗"
                        aria-label="加粗"
                    >
                        <Bold size={15} />
                    </button>
                    <button
                        type="button"
                        className={`compose-tool-btn ${editor?.isActive('italic') ? 'is-active' : ''}`}
                        onClick={() => editor?.chain().focus().toggleItalic().run()}
                        disabled={sending || polishState.active}
                        title="斜体"
                        aria-label="斜体"
                    >
                        <Italic size={15} />
                    </button>
                    <button
                        type="button"
                        className={`compose-tool-btn ${editor?.isActive('bulletList') ? 'is-active' : ''}`}
                        onClick={() => editor?.chain().focus().toggleBulletList().run()}
                        disabled={sending || polishState.active}
                        title="无序列表"
                        aria-label="无序列表"
                    >
                        <List size={15} />
                    </button>
                    <button
                        type="button"
                        className={`compose-tool-btn ${editor?.isActive('orderedList') ? 'is-active' : ''}`}
                        onClick={() => editor?.chain().focus().toggleOrderedList().run()}
                        disabled={sending || polishState.active}
                        title="有序列表"
                        aria-label="有序列表"
                    >
                        <ListOrdered size={15} />
                    </button>
                    <span className="compose-toolbar-divider" />
                    <button
                        type="button"
                        className="compose-tool-btn"
                        onClick={() => imageInputRef.current?.click()}
                        disabled={sending || polishState.active}
                        title="插入正文图片（单张最大 10MB，也可直接 Ctrl+V 粘贴）"
                    >
                        <ImageIcon size={15} />
                        <span>插图</span>
                    </button>
                    <button
                        type="button"
                        className="compose-tool-btn"
                        onClick={() => attachmentInputRef.current?.click()}
                        disabled={sending || polishState.active}
                        title="添加附件（单个及合计最大 25MB，最多 10 个）"
                    >
                        <Paperclip size={15} />
                        <span>附件</span>
                    </button>
                    <input
                        ref={imageInputRef}
                        type="file"
                        accept="image/*"
                        hidden
                        onChange={(e) => {
                            const file = e.target.files?.[0];
                            if (file) void uploadInlineImage(file, 'picker');
                            e.target.value = '';
                        }}
                    />
                    <input
                        ref={attachmentInputRef}
                        type="file"
                        multiple
                        hidden
                        onChange={(e) => {
                            if (e.target.files?.length) handleAttachFiles(e.target.files);
                            e.target.value = '';
                        }}
                    />
                </div>

                {canUseAiAssist && (
                    <div className="compose-toolbar-group compose-polish-controls">
                        <label className="compose-lang-label" htmlFor="compose-target-lang">润色语种</label>
                        <div className="compose-select-wrap">
                            <select
                                id="compose-target-lang"
                                className="compose-lang-select"
                                value={targetLanguage}
                                onChange={(e) => setTargetLanguage(e.target.value)}
                                disabled={sending || polishState.loading}
                            >
                                {TARGET_LANGUAGES.map(lang => (
                                    <option key={lang.value} value={lang.value}>{lang.label}</option>
                                ))}
                            </select>
                            <ChevronDown size={13} className="compose-select-chevron" aria-hidden="true" />
                        </div>
                        <button
                            type="button"
                            className="compose-polish-btn"
                            onClick={() => void runComposePolish(polishState.active ? polishState.draft : undefined)}
                            disabled={sending || polishState.loading || !selectedAccount}
                        >
                            {polishState.loading ? <Loader2 size={14} className="compose-spin" /> : <Sparkles size={14} />}
                            <span>{polishState.loading ? '润色中…' : 'AI 智能润色'}</span>
                        </button>
                    </div>
                )}
            </div>

            {/* Body area: either normal TipTap editor OR 3-column AI polish comparison */}
            {polishState.active ? (
                <div className="compose-polish-panel">
                    <div className="compose-polish-head">
                        <span className="compose-polish-head-title">
                            <Sparkles size={14} />
                            AI 写信润色对照（目标语种：{TARGET_LANGUAGES.find(l => l.value === polishState.targetLanguage)?.label || polishState.targetLanguage}）
                        </span>
                        <div className="compose-polish-head-actions">
                            <button
                                type="button"
                                className="compose-btn-secondary"
                                onClick={() => void runComposePolish(polishState.draft)}
                                disabled={polishState.loading}
                            >
                                <RotateCcw size={13} />
                                <span>重新润色</span>
                            </button>
                            <button
                                type="button"
                                className="compose-btn-secondary"
                                onClick={cancelPolish}
                            >
                                <X size={13} />
                                <span>退出对照</span>
                            </button>
                            <button
                                type="button"
                                className="compose-btn-primary"
                                onClick={applyPolishedText}
                                disabled={polishState.loading || Boolean(polishState.error) || !polishState.polished.trim()}
                            >
                                <Check size={14} />
                                <span>采用润色结果</span>
                            </button>
                        </div>
                    </div>

                    {polishState.error && (
                        <div className="compose-error-banner" role="alert">
                            <AlertCircle size={14} />
                            <span>{polishState.error}</span>
                        </div>
                    )}

                    <div className="compose-polish-grid">
                        <div className="compose-polish-col">
                            <div className="compose-polish-col-label">原始草稿（可直接修改再润色）</div>
                            <textarea
                                className="compose-polish-textarea"
                                value={polishState.draft}
                                onChange={(e) => setPolishState(prev => ({ ...prev, draft: e.target.value }))}
                                disabled={polishState.loading}
                            />
                        </div>
                        <div className="compose-polish-col">
                            <div className="compose-polish-col-label">
                                润色结果（可微调后再采用）
                                {polishState.loading && <Loader2 size={12} className="compose-spin" />}
                            </div>
                            <textarea
                                className="compose-polish-textarea"
                                value={polishState.polished}
                                onChange={(e) => setPolishState(prev => ({ ...prev, polished: e.target.value }))}
                                disabled={polishState.loading}
                                placeholder={polishState.loading ? '正在生成润色内容…' : ''}
                            />
                        </div>
                        <div className="compose-polish-col">
                            <div className="compose-polish-col-label">中文回译对照（供内部核对语义）</div>
                            <div className="compose-polish-review">
                                {polishState.chineseReview || (polishState.loading ? '正在生成中文对照…' : '无中文回译内容')}
                            </div>
                        </div>
                    </div>
                </div>
            ) : (
                <div className="compose-editor-scroll" onPaste={handleEditorPaste}>
                    <EditorContent editor={editor} className="compose-tiptap-content" />
                    {isDragOver && (
                        <div className="compose-drop-overlay">
                            <Paperclip size={20} />
                            <span>松开鼠标即可添加为附件（单封上限 25MB）</span>
                        </div>
                    )}
                </div>
            )}

            {/* Attachments list */}
            {attachments.length > 0 && (
                <div className="compose-attachments-bar">
                    <ReplyAttachmentList
                        attachments={attachments}
                        onRemove={removeAttachment}
                    />
                </div>
            )}

            {/* Pre-send confirmation panel */}
            {confirmingSend && selectedAccount && (
                <div className="compose-send-confirm" role="dialog" aria-label="发送前核对">
                    <div className="compose-send-confirm-summary">
                        <div className="compose-send-confirm-title">确认对外发送这封新邮件？</div>
                        <div className="compose-send-confirm-meta">
                            <span><strong>发件箱：</strong>{getAccountTabLabel(selectedAccount)} ({selectedAccount.email})</span>
                            <span>
                                <strong>收件人：</strong>
                                {toList.slice(0, 3).join(', ')}
                                {toList.length > 3 ? ` 等 ${toList.length} 人` : ''}
                                {ccList.length > 0 ? ` · 抄送 ${ccList.length} 人` : ''}
                                {bccList.length > 0 ? ` · 密送 ${bccList.length} 人` : ''}
                            </span>
                            <span><strong>主题：</strong>{subject.trim()}</span>
                            {attachments.length > 0 && (
                                <span><strong>附件：</strong>{attachments.length} 个</span>
                            )}
                        </div>
                    </div>
                    <div className="compose-send-confirm-actions">
                        <button
                            type="button"
                            className="compose-btn-secondary"
                            onClick={() => setConfirmingSend(false)}
                            disabled={sending}
                        >
                            返回修改
                        </button>
                        <button
                            type="button"
                            className="compose-btn-primary"
                            onClick={() => void executeSend()}
                            disabled={sending}
                        >
                            {sending ? <Loader2 size={14} className="compose-spin" /> : <Send size={14} />}
                            <span>{sending ? '正在发送…' : '确认发送'}</span>
                        </button>
                    </div>
                </div>
            )}

            {/* Footer bar */}
            <footer className="compose-footer">
                <div className="compose-footer-left">
                    <span className="compose-shortcut-hint">
                        快捷键 Ctrl/⌘ + Enter 发送 · 支持直接粘贴截图与拖放附件
                    </span>
                </div>
                <div className="compose-footer-right">
                    <button
                        type="button"
                        className="compose-btn-primary"
                        onClick={handleRequestSend}
                        disabled={sending || hasUploadingMedia || activeAccounts.length === 0 || polishState.active}
                    >
                        {sending ? <Loader2 size={14} className="compose-spin" /> : <Send size={14} />}
                        <span>{sending ? '发送中…' : hasUploadingMedia ? '等待上传完成…' : '发送邮件'}</span>
                    </button>
                </div>
            </footer>
        </section>
    );
};

export default ComposeWorkspace;
