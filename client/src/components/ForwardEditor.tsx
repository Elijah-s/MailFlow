import { useState, useEffect, useMemo, useRef } from 'react';
import { useEditor, EditorContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Image from '@tiptap/extension-image';
import Placeholder from '@tiptap/extension-placeholder';
import { X, Send, Loader, RefreshCw, AlertCircle } from 'lucide-react';
import { OutboundSendApiError, api, type Email } from '../api/client';
import {
    beginScopedOutboundSendIntent,
    getScopedOutboundSendIntent,
    settleScopedOutboundSendIntent,
    type OutboundSendIntent,
    type OutboundSendLease,
} from '../utils/outboundSendIntent';
import { generateForwardedContent, unwrapProxiedRemoteImages } from '../utils/forwardContent';
import { hasMailInlineImages, startInlineImageTokenRefresh } from '../utils/inlineImageUrl';
import './RichReplyEditor.css'; // 重用回复编辑器的样式

interface ForwardEditorProps {
    email: Email;
    remoteImageToken?: string | null;
    inlineImageToken?: string | null;
    onClose: () => void;
    onSent: () => void;
}

export default function ForwardEditor({
    email,
    remoteImageToken = null,
    inlineImageToken = null,
    onClose,
    onSent,
}: ForwardEditorProps) {
    const sendIntentScope = `forward:${email.accountId}:${email.id}`;
    const [sending, setSending] = useState(false);
    const sendInFlightRef = useRef(false);
    const sendIntentRef = useRef<OutboundSendIntent | null>(getScopedOutboundSendIntent(sendIntentScope));
    const [error, setError] = useState<string | null>(null);
    const [toEmail, setToEmail] = useState('');
    const [showConfirmSend, setShowConfirmSend] = useState(false);
    const needsInlinePreviewToken = useMemo(() => hasMailInlineImages(email.htmlBody), [email.htmlBody]);
    const [localInlineTokenState, setLocalInlineTokenState] = useState<{ emailId: number; token: string } | null>(null);
    const [inlinePreviewError, setInlinePreviewError] = useState(false);
    const [inlineImageLoadError, setInlineImageLoadError] = useState(false);
    const [inlinePreviewAttempt, setInlinePreviewAttempt] = useState(0);
    const previewBodyRef = useRef<HTMLDivElement>(null);
    const failedPreviewSrcsRef = useRef<Set<string>>(new Set());
    const prevEmailIdRef = useRef<number>(email.id);

    const localInlineToken = localInlineTokenState?.emailId === email.id ? localInlineTokenState.token : null;
    const activeInlineToken = localInlineToken || (inlinePreviewAttempt === 0 ? inlineImageToken : null);
    const inlineImagesPending = needsInlinePreviewToken && !activeInlineToken && !inlinePreviewError;
    const hasInlinePreviewFailure = inlinePreviewError || inlineImageLoadError;

    // P2-4: Reset stale token / image-error state cleanly only when target email actually changes
    useEffect(() => {
        if (prevEmailIdRef.current === email.id) return;
        prevEmailIdRef.current = email.id;
        failedPreviewSrcsRef.current.clear();
        queueMicrotask(() => {
            setLocalInlineTokenState(null);
            setInlinePreviewAttempt(0);
            setInlinePreviewError(false);
            setInlineImageLoadError(false);
        });
    }, [email.id]);

    useEffect(() => {
        if (!needsInlinePreviewToken || (inlineImageToken && inlinePreviewAttempt === 0)) {
            queueMicrotask(() => setInlinePreviewError(false));
            return undefined;
        }
        queueMicrotask(() => setInlinePreviewError(false));
        return startInlineImageTokenRefresh({
            emailId: email.id,
            requestToken: (id, signal) => api.getInlineImageToken(id, { signal }),
            onToken: (token) => {
                failedPreviewSrcsRef.current.clear();
                setLocalInlineTokenState({ emailId: email.id, token });
                setInlinePreviewError(false);
                setInlineImageLoadError(false);
            },
            onError: () => {
                setInlinePreviewError(true);
            },
        });
    }, [email.id, needsInlinePreviewToken, inlineImageToken, inlinePreviewAttempt]);

    const originalPreviewHtml = useMemo(
        () => generateForwardedContent(email, remoteImageToken, activeInlineToken),
        [email, remoteImageToken, activeInlineToken],
    );
    const originalPreviewMarkup = useMemo(
        () => ({ __html: originalPreviewHtml }),
        [originalPreviewHtml],
    );

    // P2-4: Native capture-phase listeners on the preview container catch every
    // <img> load/error inside dangerouslySetInnerHTML without React effect races.
    useEffect(() => {
        const container = previewBodyRef.current;
        if (!container) return undefined;

        const onCaptureError = (event: Event) => {
            const target = event.target as HTMLElement | null;
            if (!target || target.tagName !== 'IMG') return;
            const src = target.getAttribute('src') || '';
            if (!src.includes('/api/uploads/mail-inline/')) return;
            failedPreviewSrcsRef.current.add(src);
            setInlineImageLoadError(true);
        };

        const onCaptureLoad = (event: Event) => {
            const target = event.target as HTMLElement | null;
            if (!target || target.tagName !== 'IMG') return;
            const src = target.getAttribute('src') || '';
            if (!src.includes('/api/uploads/mail-inline/')) return;
            failedPreviewSrcsRef.current.delete(src);
            setInlineImageLoadError(failedPreviewSrcsRef.current.size > 0);
        };

        container.addEventListener('error', onCaptureError, true);
        container.addEventListener('load', onCaptureLoad, true);
        return () => {
            container.removeEventListener('error', onCaptureError, true);
            container.removeEventListener('load', onCaptureLoad, true);
        };
    }, []);

    useEffect(() => {
        const preventUnconfirmedSendExit = (event: BeforeUnloadEvent) => {
            if (!sendInFlightRef.current && !sendIntentRef.current) return;
            event.preventDefault();
            event.returnValue = '';
        };
        window.addEventListener('beforeunload', preventUnconfirmedSendExit);
        return () => window.removeEventListener('beforeunload', preventUnconfirmedSendExit);
    }, []);

    // 地址自动完成
    const [suggestions, setSuggestions] = useState<string[]>([]);
    const [showSuggestions, setShowSuggestions] = useState(false);
    const [selectedIndex, setSelectedIndex] = useState(-1);
    const inputRef = useRef<HTMLInputElement>(null);
    const suggestionsRef = useRef<HTMLDivElement>(null);

    // 搜索历史收件人地址
    useEffect(() => {
        const searchAddresses = async () => {
            if (toEmail.length < 2) {
                setSuggestions([]);
                setShowSuggestions(false);
                return;
            }

            try {
                const token = localStorage.getItem('token');
                const response = await fetch(`/api/addresses/search?q=${encodeURIComponent(toEmail)}`, {
                    headers: { 'Authorization': `Bearer ${token}` }
                });
                if (response.ok) {
                    const data = await response.json();
                    setSuggestions(data.addresses || []);
                    setShowSuggestions((data.addresses || []).length > 0);
                    setSelectedIndex(-1);
                }
            } catch (err) {
                console.error('Failed to search addresses:', err);
            }
        };

        const debounce = setTimeout(searchAddresses, 200);
        return () => clearTimeout(debounce);
    }, [toEmail]);

    // 选择建议地址
    const selectSuggestion = (address: string) => {
        setToEmail(address);
        setShowSuggestions(false);
        setSuggestions([]);
    };

    // 键盘导航
    const handleKeyDown = (e: React.KeyboardEvent) => {
        if (!showSuggestions || suggestions.length === 0) return;

        if (e.key === 'ArrowDown') {
            e.preventDefault();
            setSelectedIndex(prev => Math.min(prev + 1, suggestions.length - 1));
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setSelectedIndex(prev => Math.max(prev - 1, 0));
        } else if (e.key === 'Enter' && selectedIndex >= 0) {
            e.preventDefault();
            selectSuggestion(suggestions[selectedIndex]);
        } else if (e.key === 'Escape') {
            setShowSuggestions(false);
        }
    };

    // 点击外部关闭建议列表
    useEffect(() => {
        const handleClickOutside = (e: MouseEvent) => {
            if (suggestionsRef.current && !suggestionsRef.current.contains(e.target as Node) &&
                inputRef.current && !inputRef.current.contains(e.target as Node)) {
                setShowSuggestions(false);
            }
        };
        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, []);

    // Forward v2: Tiptap edits ONLY the lightweight user cover note; the server
    // losslessly assembles and attaches the full original email HTML & inline images.
    const editor = useEditor({
        extensions: [
            StarterKit.configure({
                link: {
                    openOnClick: false,
                },
            }),
            Image,
            Placeholder.configure({
                placeholder: '添加转发留言（可选），下方原邮件正文与图片将完整附带发送...',
            }),
        ],
        editorProps: {
            attributes: {
                class: 'rich-editor-content',
            },
        },
        content: '',
    });

    // Show confirm dialog before sending
    const handleSendClick = () => {
        if (!toEmail || !toEmail.trim()) {
            setError('请输入收件人邮箱地址');
            return;
        }

        // Simple email validation
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(toEmail.trim())) {
            setError('请输入有效的邮箱地址');
            return;
        }

        if (inlineImagesPending) {
            setError('原邮件内嵌图片正在加载校验中，请稍候再转发');
            return;
        }
        if (hasInlinePreviewFailure) {
            setError('原邮件内嵌图片校验或加载失败，请点击重试加载后再转发');
            return;
        }

        setShowConfirmSend(true);
    };

    // Actually send forward email after confirmation
    const confirmSend = async () => {
        if (!editor || sendInFlightRef.current) return;
        if (inlineImagesPending) {
            setShowConfirmSend(false);
            setError('原邮件内嵌图片正在加载校验中，请稍候再转发');
            return;
        }
        if (hasInlinePreviewFailure || failedPreviewSrcsRef.current.size > 0) {
            setShowConfirmSend(false);
            setError('原邮件内嵌图片校验或加载失败，请点击重试加载后再转发');
            return;
        }
        sendInFlightRef.current = true;
        let activeIntent: OutboundSendLease | null = null;

        try {
            setSending(true);
            setError(null);
            setShowConfirmSend(false);

            const rawCoverHtml = editor.getHTML();
            const isEmptyCover = !rawCoverHtml || rawCoverHtml === '<p></p>' || rawCoverHtml === '<p><br></p>';
            const forwardMessage = isEmptyCover ? '' : unwrapProxiedRemoteImages(rawCoverHtml);

            const forwardRequest = {
                to: toEmail.trim(),
                message: forwardMessage,
                forwardVersion: 2 as const,
            };
            const intent = beginScopedOutboundSendIntent(
                sendIntentScope,
                sendIntentRef.current,
                JSON.stringify(forwardRequest),
            );
            if (!intent) {
                setError('上次发送结果尚未确认，请恢复上次内容后重试，避免重复发送');
                return;
            }
            activeIntent = intent;
            sendIntentRef.current = intent;

            await api.forwardEmail(
                email.id,
                forwardRequest.to,
                forwardRequest.message,
                intent.idempotencyKey,
                { forwardVersion: 2 },
            );

            settleScopedOutboundSendIntent(sendIntentScope, intent, 'confirmed');
            sendIntentRef.current = getScopedOutboundSendIntent(sendIntentScope);
            onSent();
            onClose();
        } catch (err) {
            console.error('Failed to forward email:', err);
            const preserveIntent = !(err instanceof OutboundSendApiError) || err.preserveIntent;
            if (activeIntent) {
                settleScopedOutboundSendIntent(
                    sendIntentScope,
                    activeIntent,
                    preserveIntent ? 'unknown' : 'confirmed',
                );
            }
            sendIntentRef.current = getScopedOutboundSendIntent(sendIntentScope);
            setError(err instanceof Error ? err.message : '转发失败，请重试');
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

    return (
        <div className="reply-editor-overlay">
            <div className="reply-editor-modal rich-editor" onClick={(e) => e.stopPropagation()}>
                {/* Header */}
                <div className="reply-editor-header">
                    <h3>转发邮件</h3>
                    <button
                        className="btn-close"
                        onClick={closeEditor}
                        title="关闭"
                        disabled={sending || sendIntentRef.current !== null}
                    >
                        <X size={20} />
                    </button>
                </div>

                {/* Email Info */}
                <div className="reply-editor-info">
                    <div className="info-row" style={{ position: 'relative' }}>
                        <span className="info-label">收件人:</span>
                        <input
                            ref={inputRef}
                            type="email"
                            className="input-bcc"
                            placeholder="输入收件人邮箱地址，支持自动完成"
                            value={toEmail}
                            onChange={(e) => setToEmail(e.target.value)}
                            onKeyDown={handleKeyDown}
                            onFocus={() => suggestions.length > 0 && setShowSuggestions(true)}
                            autoFocus
                            style={{ flex: 1 }}
                        />
                        {/* 地址自动完成下拉框 */}
                        {showSuggestions && suggestions.length > 0 && (
                            <div
                                ref={suggestionsRef}
                                className="address-suggestions"
                                style={{
                                    position: 'absolute',
                                    top: '100%',
                                    left: '60px',
                                    right: 0,
                                    backgroundColor: '#2a2a2a',
                                    border: '1px solid #444',
                                    borderRadius: '4px',
                                    boxShadow: '0 4px 12px rgba(0,0,0,0.3)',
                                    zIndex: 1000,
                                    maxHeight: '200px',
                                    overflowY: 'auto'
                                }}
                            >
                                {suggestions.map((address, index) => (
                                    <div
                                        key={address}
                                        onClick={() => selectSuggestion(address)}
                                        style={{
                                            padding: '8px 12px',
                                            cursor: 'pointer',
                                            backgroundColor: index === selectedIndex ? '#444' : 'transparent',
                                            color: '#eee',
                                            fontSize: '14px',
                                            borderBottom: index < suggestions.length - 1 ? '1px solid #333' : 'none'
                                        }}
                                        onMouseEnter={() => setSelectedIndex(index)}
                                    >
                                        {address}
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>
                    <div className="info-row">
                        <span className="info-label">主题:</span>
                        <span className="info-value">
                            {email.subject.startsWith('Fwd:') ? email.subject : `Fwd: ${email.subject}`}
                        </span>
                    </div>
                </div>

                {/* Editor Body (Cover Note + Read-Only Lossless Original Preview) */}
                <div className="reply-editor-body" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                    <div style={{ minHeight: '96px' }}>
                        <EditorContent editor={editor} />
                    </div>

                    <div
                        className="forward-original-preview"
                        style={{
                            borderTop: '1px solid var(--border-color, #e5e7eb)',
                            paddingTop: '12px',
                        }}
                    >
                        <div
                            style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                marginBottom: '8px',
                                fontSize: '12px',
                                color: 'var(--text-secondary, #6b7280)',
                            }}
                        >
                            <span>原邮件内容预览（发送时将原样完整附带）</span>
                            {inlineImagesPending && (
                                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                                    <Loader size={12} className="spinning" />
                                    正在加载原邮件图片...
                                </span>
                            )}
                            {hasInlinePreviewFailure && (
                                <button
                                    type="button"
                                    onClick={() => {
                                        setLocalInlineTokenState(null);
                                        setInlinePreviewError(false);
                                        setInlineImageLoadError(false);
                                        setInlinePreviewAttempt(prev => prev + 1);
                                    }}
                                    style={{
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        gap: '4px',
                                        border: 'none',
                                        background: 'transparent',
                                        color: '#dc2626',
                                        cursor: 'pointer',
                                        fontSize: '12px',
                                        padding: 0,
                                    }}
                                >
                                    <AlertCircle size={12} />
                                    <span>图片加载失败</span>
                                    <RefreshCw size={12} />
                                    <span>重试</span>
                                </button>
                            )}
                        </div>
                        <div
                            ref={previewBodyRef}
                            className="forward-original-preview-body"
                            style={{
                                maxHeight: '240px',
                                overflowY: 'auto',
                                padding: '10px 12px',
                                backgroundColor: 'var(--bg-subtle, rgba(0, 0, 0, 0.02))',
                                borderLeft: '2px solid var(--border-color, #d1d5db)',
                                fontSize: '13px',
                                lineHeight: 1.5,
                            }}
                            dangerouslySetInnerHTML={originalPreviewMarkup}
                        />
                    </div>
                </div>

                {/* Error Message */}
                {error && <div className="reply-error">{error}</div>}

                {/* Actions */}
                <div className="reply-editor-actions">
                    <div className="reply-hint">
                        提示: 可以在转发邮件前添加您的留言
                    </div>
                    <div className="action-buttons">
                        <button
                            className="btn-cancel"
                            onClick={closeEditor}
                            disabled={sending || sendIntentRef.current !== null}
                        >
                            取消
                        </button>
                        <button className="btn-send" onClick={handleSendClick} disabled={sending}>
                            {sending ? (
                                <>
                                    <Loader size={16} className="spinning" />
                                    转发中...
                                </>
                            ) : (
                                <>
                                    <Send size={16} />
                                    转发
                                </>
                            )}
                        </button>
                    </div>
                </div>

                {/* Confirm Send Dialog */}
                {showConfirmSend && (
                    <div className="confirm-dialog-overlay">
                        <div className="confirm-dialog">
                            <div className="confirm-dialog-header">
                                <span className="confirm-dialog-icon">
                                    <Send size={18} />
                                </span>
                                <div className="confirm-dialog-title-block">
                                    <span className="confirm-dialog-title">确认转发</span>
                                    <span className="confirm-dialog-subtitle">转发前请确认收件人和原邮件信息</span>
                                </div>
                            </div>
                            <div className="confirm-dialog-body">
                                <div className="confirm-dialog-info">
                                    <div className="confirm-dialog-row">
                                        <strong>转发至</strong>
                                        <span>{toEmail}</span>
                                    </div>
                                    <div className="confirm-dialog-row">
                                        <strong>原主题</strong>
                                        <span>{email.subject}</span>
                                    </div>
                                    <div className="confirm-dialog-row">
                                        <strong>原发件人</strong>
                                        <span>{email.from}</span>
                                    </div>
                                </div>
                            </div>
                            <div className="confirm-dialog-actions">
                                <button className="btn-cancel" onClick={cancelConfirmSend}>
                                    取消
                                </button>
                                <button className="btn-confirm-send" onClick={confirmSend} disabled={sending}>
                                    <Send size={16} />
                                    确认转发
                                </button>
                            </div>
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
}
