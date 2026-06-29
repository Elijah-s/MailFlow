import { useState, useEffect, useRef } from 'react';
import { useEditor, EditorContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Image from '@tiptap/extension-image';
import Placeholder from '@tiptap/extension-placeholder';
import { X, Send, Loader } from 'lucide-react';
import type { Email } from '../api/client';
import './RichReplyEditor.css'; // 重用回复编辑器的样式

interface ForwardEditorProps {
    email: Email;
    onClose: () => void;
    onSent: () => void;
}

export default function ForwardEditor({ email, onClose, onSent }: ForwardEditorProps) {
    const [sending, setSending] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [toEmail, setToEmail] = useState('');
    const [showConfirmSend, setShowConfirmSend] = useState(false);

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

    // Initialize Tiptap editor with forwarded content
    const editor = useEditor({
        extensions: [
            StarterKit.configure({
                link: {
                    openOnClick: false,
                },
            }),
            Image,
            Placeholder.configure({
                placeholder: '添加转发留言（可选）...',
            }),
        ],
        editorProps: {
            attributes: {
                class: 'rich-editor-content',
            },
        },
        content: generateForwardedContent(email),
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

        setShowConfirmSend(true);
    };

    // Actually send forward email after confirmation
    const confirmSend = async () => {
        if (!editor) return;

        try {
            setSending(true);
            setError(null);
            setShowConfirmSend(false);

            const forwardMessage = editor.getHTML();

            const token = localStorage.getItem('token');
            const response = await fetch(`/api/emails/${email.id}/forward`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`
                },
                body: JSON.stringify({
                    to: toEmail.trim(),
                    message: forwardMessage,
                }),
            });

            if (!response.ok) {
                const errorData = await response.json();
                throw new Error(errorData.error || '转发失败');
            }

            onSent();
            onClose();
        } catch (err) {
            console.error('Failed to forward email:', err);
            setError(err instanceof Error ? err.message : '转发失败，请重试');
        } finally {
            setSending(false);
        }
    };

    const cancelConfirmSend = () => {
        setShowConfirmSend(false);
    };

    return (
        <div className="reply-editor-overlay">
            <div className="reply-editor-modal rich-editor" onClick={(e) => e.stopPropagation()}>
                {/* Header */}
                <div className="reply-editor-header">
                    <h3>转发邮件</h3>
                    <button className="btn-close" onClick={onClose} title="关闭">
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

                {/* Editor Body */}
                <div className="reply-editor-body">
                    <EditorContent editor={editor} />
                </div>

                {/* Error Message */}
                {error && <div className="reply-error">{error}</div>}

                {/* Actions */}
                <div className="reply-editor-actions">
                    <div className="reply-hint">
                        提示: 可以在转发邮件前添加您的留言
                    </div>
                    <div className="action-buttons">
                        <button className="btn-cancel" onClick={onClose} disabled={sending}>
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
                                <button className="btn-confirm-send" onClick={confirmSend}>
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

// Generate forwarded content with proper HTML formatting
function generateForwardedContent(email: Email): string {
    const forwardedHeader = `
        <p><br></p>
        <p><br></p>
        <p>---------- 转发邮件 ----------</p>
        <p><strong>发件人:</strong> ${email.fromName} &lt;${email.from}&gt;</p>
        <p><strong>时间:</strong> ${new Date(email.receivedAt).toLocaleString('zh-CN')}</p>
        <p><strong>主题:</strong> ${email.subject}</p>
        <p><br></p>
    `;

    const emailBody = email.htmlBody || `<pre style="white-space: pre-wrap; font-family: inherit;">${email.body || '无内容'}</pre>`;

    return forwardedHeader + emailBody;
}
