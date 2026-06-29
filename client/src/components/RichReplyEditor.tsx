import { useRef, useState, useCallback, useEffect } from 'react';
import { useEditor, EditorContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import TiptapImage from '@tiptap/extension-image';
import Placeholder from '@tiptap/extension-placeholder';
import { X, Send, Loader, Paperclip, Image as ImageIcon, Bold, Italic, List, ListOrdered, Trash2, MailPlus, Sparkles, RefreshCw, Check, Edit3, Languages, Minus, Maximize2 } from 'lucide-react';
import type { Email } from '../api/client';
import ReplyFaqSidebar from './ReplyFaqSidebar';
import './RichReplyEditor.css';

interface Attachment {
    id: string;
    filename: string;
    size: number;
    mimetype?: string;
    url?: string;
    status: 'uploading' | 'ready' | 'failed';
    error?: string;
}

interface RichReplyEditorProps {
    email: Email;
    canUseReplyFaq: boolean;
    canManageReplyFaq: boolean;
    onClose: () => void;
    onSent: () => void;
}

function escapeHtml(text: string) {
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function plainTextToHtml(text: string) {
    return String(text || '')
        .split(/\n{2,}/)
        .map(block => block
            .split('\n')
            .map(line => escapeHtml(line))
            .join('<br>'))
        .filter(block => block.trim())
        .map(block => `<p>${block}</p>`)
        .join('');
}

export default function RichReplyEditor({
    email,
    canUseReplyFaq,
    canManageReplyFaq,
    onClose,
    onSent,
}: RichReplyEditorProps) {
    // Capture the initial email on mount - don't update when email prop changes
    const initialEmailRef = useRef(email);
    const replyEmail = initialEmailRef.current;

    const [sending, setSending] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [attachments, setAttachments] = useState<Attachment[]>([]);
    const pendingUploadsRef = useRef<Set<Promise<void>>>(new Set());
    const attachmentUploadPoolRef = useRef<{ active: number; queue: Array<() => void> }>({ active: 0, queue: [] });
    const [pendingUploadsCount, setPendingUploadsCount] = useState(0);
    const [showBcc, setShowBcc] = useState(false);
    const [bcc, setBcc] = useState('');
    const [subject, setSubject] = useState(
        replyEmail.subject.startsWith('Re:') ? replyEmail.subject : `Re: ${replyEmail.subject}`
    );

    // AI Polish State
    const [isPolishing, setIsPolishing] = useState(false);
    const [polishResult, setPolishResult] = useState<string | null>(null);
    const [polishedChinese, setPolishedChinese] = useState<string | null>(null);
    const [originalText, setOriginalText] = useState('');
    const [detectedLanguage, setDetectedLanguage] = useState('');
    const [targetLanguage, setTargetLanguage] = useState('');

    // Confirm Send Dialog State
    const [showConfirmSend, setShowConfirmSend] = useState(false);

    // Minimize State
    const [isMinimized, setIsMinimized] = useState(false);

    // Drag State
    const [isDragging, setIsDragging] = useState(false);
    const [position, setPosition] = useState({ x: 0, y: 0 });
    const [dragOffset, setDragOffset] = useState({ x: 0, y: 0 });
    const modalRef = useRef<HTMLDivElement>(null);

    // Scroll sync refs (polished <-> chinese review)
    const polishedScrollRef = useRef<HTMLDivElement | null>(null);
    const reviewScrollRef = useRef<HTMLDivElement | null>(null);
    const isSyncingScrollRef = useRef(false);

    // Drag handlers
    const handleDragStart = useCallback((e: React.MouseEvent) => {
        if (isMinimized) return;
        const target = e.target as HTMLElement;
        // Only drag from header
        if (!target.closest('.reply-editor-header')) return;

        e.preventDefault();
        setIsDragging(true);
        const rect = modalRef.current?.getBoundingClientRect();
        if (rect) {
            setDragOffset({
                x: e.clientX - rect.left - rect.width / 2,
                y: e.clientY - rect.top - rect.height / 2
            });
        }
    }, [isMinimized]);

    useEffect(() => {
        if (!isDragging) return;

        const handleMouseMove = (e: MouseEvent) => {
            const modalHeight = modalRef.current?.offsetHeight || 500;
            const modalWidth = modalRef.current?.offsetWidth || 600;

            // Calculate raw position (relative to viewport center)
            let newX = e.clientX - dragOffset.x - window.innerWidth / 2;
            let newY = e.clientY - dragOffset.y - window.innerHeight / 2;

            // The modal's top edge position = window.innerHeight/2 + newY - modalHeight/2
            // To keep header (top edge) visible (at least 20px from top of viewport):
            const minY = 20 - window.innerHeight / 2 + modalHeight / 2;

            // Modal's bottom edge should stay at least 40px above viewport bottom
            const maxY = window.innerHeight / 2 - 40 - modalHeight / 2;

            // Horizontal: keep at least 150px of modal visible
            const minX = -window.innerWidth / 2 + 150 - modalWidth / 2;
            const maxX = window.innerWidth / 2 - 150 + modalWidth / 2;

            newX = Math.max(minX, Math.min(maxX, newX));
            newY = Math.max(minY, Math.min(maxY, newY));

            setPosition({ x: newX, y: newY });
        };

        const handleMouseUp = () => {
            setIsDragging(false);
        };

        window.addEventListener('mousemove', handleMouseMove);
        window.addEventListener('mouseup', handleMouseUp);

        return () => {
            window.removeEventListener('mousemove', handleMouseMove);
            window.removeEventListener('mouseup', handleMouseUp);
        };
    }, [isDragging, dragOffset]);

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
                timeout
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

    const readAsArrayBuffer = (file: Blob): Promise<ArrayBuffer> => {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => {
                const result = reader.result;
                if (result instanceof ArrayBuffer) {
                    resolve(result);
                    return;
                }
                reject(new Error('Failed to read file as ArrayBuffer'));
            };
            reader.onerror = () => reject(new Error('File read error'));
            reader.onabort = () => reject(new Error('File read aborted'));
            reader.readAsArrayBuffer(file);
        });
    };

    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

    const toMemoryUpload = async (file: File): Promise<{ file: File; bytes: ArrayBuffer }> => {
        const bytes = typeof file.arrayBuffer === 'function' ? await file.arrayBuffer() : await readAsArrayBuffer(file);
        const name = file.name || 'file';
        const type = file.type || 'application/octet-stream';
        return {
            bytes,
            file: new File([bytes], name, {
                type,
                lastModified: file.lastModified,
            }),
        };
    };

    const loadImageElement = (file: File): Promise<HTMLImageElement> => {
        return new Promise((resolve, reject) => {
            const url = URL.createObjectURL(file);
            const img = new window.Image();
            img.onload = () => {
                URL.revokeObjectURL(url);
                resolve(img);
            };
            img.onerror = () => {
                URL.revokeObjectURL(url);
                reject(new Error('图片解码失败'));
            };
            img.src = url;
        });
    };

    const maybeCompressPickedImage = async (file: File): Promise<File> => {
        // Only compress images selected via file picker (usually large photos).
        // Do NOT compress GIFs (may be animated).
        if (!file || !file.type.startsWith('image/')) return file;
        if (file.type === 'image/gif') return file;

        try {
            const img = await loadImageElement(file);
            const maxDim = 1600;
            const srcW = img.naturalWidth || img.width;
            const srcH = img.naturalHeight || img.height;
            if (!srcW || !srcH) return file;

            const COMPRESS_THRESHOLD_BYTES = 1.5 * 1024 * 1024;
            if (file.size <= COMPRESS_THRESHOLD_BYTES && Math.max(srcW, srcH) <= maxDim) {
                return file;
            }

            const scale = Math.min(1, maxDim / Math.max(srcW, srcH));
            const targetW = Math.max(1, Math.round(srcW * scale));
            const targetH = Math.max(1, Math.round(srcH * scale));

            const canvas = document.createElement('canvas');
            canvas.width = targetW;
            canvas.height = targetH;
            const ctx = canvas.getContext('2d');
            if (!ctx) return file;

            ctx.drawImage(img, 0, 0, targetW, targetH);

            // Use JPEG to drastically reduce upload size (more stable on slow clients like 360/Firefox).
            const blob = await new Promise<Blob | null>((resolve) => {
                canvas.toBlob(resolve, 'image/jpeg', 0.85);
            });
            if (!blob) return file;

            const base = file.name.replace(/\.[^/.]+$/, '');
            return new File([blob], `${base || 'image'}.jpg`, { type: 'image/jpeg' });
        } catch {
            return file;
        }
    };

    type WsUploadKind = 'image' | 'attachment';
    type WsUploadSource = 'paste' | 'picker' | 'attachment';
    type WsUploadedFile = { url: string; filename: string; size: number; mimetype?: string };

    const wsUploadFile = async (args: {
        kind: WsUploadKind;
        file: File;
        source: WsUploadSource;
        uploadId: string;
    }): Promise<WsUploadedFile> => {
        const token = localStorage.getItem('token');
        if (!token) throw new Error('未授权，请先登录');

        const { file: uploadFile, bytes } = await toMemoryUpload(args.file);

        const wsProto = window.location.protocol === 'https:' ? 'wss' : 'ws';
        const wsUrl = `${wsProto}://${window.location.host}/api/ws/upload?token=${encodeURIComponent(token)}`;

        const ws = new WebSocket(wsUrl);
        ws.binaryType = 'arraybuffer';

        const CONNECT_TIMEOUT_MS = 10_000;
        const READY_TIMEOUT_MS = 10_000;
        const COMPLETE_TIMEOUT_MS = 2 * 60_000;
        const CHUNK_SIZE = 64 * 1024;
        const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

        return new Promise((resolve, reject) => {
            let settled = false;
            let startedSending = false;

            let connectTimer: ReturnType<typeof window.setTimeout> | null = null;
            let readyTimer: ReturnType<typeof window.setTimeout> | null = null;
            let completeTimer: ReturnType<typeof window.setTimeout> | null = null;

            const cleanupTimers = () => {
                if (connectTimer) window.clearTimeout(connectTimer);
                if (readyTimer) window.clearTimeout(readyTimer);
                if (completeTimer) window.clearTimeout(completeTimer);
                connectTimer = null;
                readyTimer = null;
                completeTimer = null;
            };

            const fail = (message: string) => {
                if (settled) return;
                settled = true;
                cleanupTimers();
                try { ws.close(); } catch { /* ignore */ }
                reject(new Error(message || '上传失败'));
            };

            const succeed = (file: WsUploadedFile) => {
                if (settled) return;
                settled = true;
                cleanupTimers();
                try { ws.close(1000); } catch { /* ignore */ }
                resolve(file);
            };

            connectTimer = window.setTimeout(() => fail('连接超时'), CONNECT_TIMEOUT_MS);

            const sendChunks = async () => {
                if (startedSending) return;
                startedSending = true;

                try {
                    const totalBytes = bytes.byteLength;
                    for (let offset = 0; offset < totalBytes; offset += CHUNK_SIZE) {
                        if (ws.readyState !== WebSocket.OPEN) {
                            throw new Error('连接已断开');
                        }

                        const end = Math.min(offset + CHUNK_SIZE, totalBytes);
                        const chunk = bytes.slice(offset, end);
                        ws.send(chunk);

                        while (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
                            await sleep(10);
                        }
                    }
                } catch (err) {
                    const msg = err instanceof Error ? err.message : '网络错误';
                    fail(`上传失败：${msg}`);
                }
            };

            ws.onerror = () => {
                fail('网络错误');
            };

            ws.onclose = () => {
                if (!settled) fail('连接中断');
            };

            ws.onopen = () => {
                if (connectTimer) window.clearTimeout(connectTimer);
                connectTimer = null;

                const payload = {
                    type: 'start',
                    uploadId: args.uploadId,
                    kind: args.kind,
                    filename: uploadFile.name || args.file.name || 'file',
                    size: uploadFile.size,
                    mime: uploadFile.type || 'application/octet-stream',
                    source: args.source,
                };

                try {
                    ws.send(JSON.stringify(payload));
                } catch (err) {
                    const msg = err instanceof Error ? err.message : '网络错误';
                    fail(`上传失败：${msg}`);
                    return;
                }

                readyTimer = window.setTimeout(() => fail('上传初始化超时'), READY_TIMEOUT_MS);
            };

            ws.onmessage = (event) => {
                if (typeof event.data !== 'string') return;

                let msg: {
                    type?: unknown;
                    error?: unknown;
                    file?: {
                        url?: unknown;
                        filename?: unknown;
                        size?: unknown;
                        mimetype?: unknown;
                    };
                } | null = null;
                try {
                    msg = JSON.parse(event.data);
                } catch {
                    msg = null;
                }

                if (!msg || typeof msg.type !== 'string') return;

                if (msg.type === 'ready') {
                    if (readyTimer) window.clearTimeout(readyTimer);
                    readyTimer = null;
                    completeTimer = window.setTimeout(() => fail('上传超时'), COMPLETE_TIMEOUT_MS);
                    void sendChunks();
                    return;
                }

                if (msg.type === 'error') {
                    const errText = typeof msg.error === 'string' ? msg.error : '上传失败';
                    fail(errText);
                    return;
                }

                if (msg.type === 'complete') {
                    const file = msg.file;
                    if (!file || typeof file.url !== 'string') {
                        fail('上传失败：响应无效');
                        return;
                    }

                    succeed({
                        url: String(file.url),
                        filename: String(file.filename || uploadFile.name || 'file'),
                        size: Number(file.size || uploadFile.size || 0),
                        mimetype: typeof file.mimetype === 'string' ? file.mimetype : uploadFile.type || undefined,
                    });
                }
            };
        });
    };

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
            const processed = source === 'picker' ? await maybeCompressPickedImage(file) : file;

            // Check file size before upload (10MB limit, aligns with server)
            const maxSize = 10 * 1024 * 1024;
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

                const imageUrl = `${uploaded.url}?token=${encodeURIComponent(token)}`;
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

        // Check file sizes before upload (10MB limit per file)
        const maxSize = 10 * 1024 * 1024;
        const oversizedFiles = selectedFiles.filter(f => f.size > maxSize);
        if (oversizedFiles.length > 0) {
            const names = oversizedFiles.map(f => `${f.name} (${(f.size / 1024 / 1024).toFixed(1)}MB)`).join('、');
            setError(`以下文件超过大小限制（最大 10MB）：${names}`);
            return;
        }

        const batchId = makeLocalId();
        const pendingItems: Attachment[] = selectedFiles.map((f) => ({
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
                setError(`附件上传失败：${message}`);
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

    // Remove attachment
    const removeAttachment = (index: number) => {
        setAttachments(attachments.filter((_, i) => i !== index));
    };

    // Handle Smart AI Polish - 智能润色 (with streaming)
    const runSmartPolish = async (draftText: string) => {
        const text = String(draftText || '');
        if (!text.trim()) {
            setError('请先输入需要润色的内容');
            return;
        }

        try {
            setIsPolishing(true);
            setOriginalText(text);
            setError(null);
            setPolishResult(''); // Start with empty result
            setPolishedChinese(null);
            setDetectedLanguage('');
            setTargetLanguage('');

            const { api } = await import('../api/client');

            const markerReply = '<<<REPLY>>>';
            const markerZh = '<<<ZH_REVIEW>>>';
            const keepTail = Math.max(markerReply.length, markerZh.length) - 1;

            let mode: 'reply' | 'zh' = 'reply';
            let carry = '';
            let streamedReply = '';
            let streamedZh = '';

            const append = (target: 'reply' | 'zh', value: string) => {
                if (!value) return;
                if (target === 'reply') {
                    const clean = value.replace(/\[DETECTED_LANGUAGE:\s*\w+\]\s*/gi, '');
                    streamedReply += clean;
                    setPolishResult(streamedReply);
                } else {
                    streamedZh += value;
                    setPolishedChinese(streamedZh);
                }
            };

            const pushStream = (incomingChunk: string) => {
                let data = carry + incomingChunk;
                carry = '';

                while (data.length > 0) {
                    const idxReply = data.indexOf(markerReply);
                    const idxZh = data.indexOf(markerZh);

                    const candidates = [idxReply, idxZh].filter(i => i >= 0);
                    const nextIdx = candidates.length > 0 ? Math.min(...candidates) : -1;

                    if (nextIdx === -1) {
                        if (data.length <= keepTail) {
                            carry = data;
                            break;
                        }
                        const emit = data.slice(0, data.length - keepTail);
                        data = data.slice(data.length - keepTail);
                        append(mode, emit);
                        carry = data;
                        break;
                    }

                    const before = data.slice(0, nextIdx);
                    append(mode, before);

                    if (nextIdx === idxReply) {
                        data = data.slice(nextIdx + markerReply.length);
                        mode = 'reply';
                    } else {
                        data = data.slice(nextIdx + markerZh.length);
                        mode = 'zh';
                    }
                }
            };

            const result = await api.smartPolishTextStream(text, email, (chunk) => {
                pushStream(chunk);
            });

            setPolishResult(result.polished);
            setDetectedLanguage(result.detectedLanguage || 'Unknown');
            setTargetLanguage(result.targetLanguage || 'English');
            if (typeof result.polishedChinese === 'string') {
                setPolishedChinese(result.polishedChinese);
            } else if (streamedZh.trim()) {
                setPolishedChinese(streamedZh);
            } else {
                setPolishedChinese(null);
            }
        } catch (err) {
            console.error('Smart polish failed:', err);
            setError(err instanceof Error ? err.message : '智能润色失败');
            setPolishResult(null);
        } finally {
            setIsPolishing(false);
        }
    };

    const handleSmartPolish = async () => {
        if (!editor) return;
        await runSmartPolish(editor.getText());
    };

    const applyPolish = () => {
        if (editor && polishResult) {
            // Convert plain text to HTML, preserving line breaks as paragraphs
            const htmlContent = polishResult
                .split('\n\n')  // Split by double newlines (paragraphs)
                .map(paragraph => {
                    // Convert single newlines within paragraph to <br>
                    const lines = paragraph.split('\n').map(line => line.trim()).filter(line => line);
                    return `<p>${lines.join('<br>')}</p>`;
                })
                .join('');

            editor.commands.setContent(htmlContent);
            setPolishResult(null);
            setPolishedChinese(null);
            setDetectedLanguage('');
            setTargetLanguage('');
        }
    };

    const cancelPolish = () => {
        setPolishResult(null);
        setPolishedChinese(null);
        setDetectedLanguage('');
        setTargetLanguage('');
    };

    // Show confirm dialog before sending
    const handleSendClick = () => {
        if (!editor) return;

        const htmlContent = editor.getHTML();
        if (!htmlContent || htmlContent === '<p></p>') {
            setError('请输入回复内容');
            return;
        }

        setShowConfirmSend(true);
    };

    // Actually send email after confirmation
    const confirmSend = async () => {
        if (!editor) return;

        const htmlContent = editor.getHTML();

        try {
            setSending(true);
            setError(null);
            setShowConfirmSend(false);

            // Ensure all uploads are finished before sending (attachments + inline images).
            await waitForPendingUploads();

            const failedAttachments = attachments.filter(a => a.status === 'failed');
            if (failedAttachments.length > 0) {
                setError(`存在 ${failedAttachments.length} 个附件上传失败，请移除失败附件后再发送`);
                return;
            }

            const readyAttachments = attachments.filter(a => a.status === 'ready' && a.url);

            // Parse BCC
            const bccList = bcc.split(/[,;]/).map(e => e.trim()).filter(e => e);

            const toServerUploadPath = (url: string) => {
                const u = String(url || '');
                const m = u.match(/\/(?:api\/)?uploads\/([^?#]+)/);
                if (m?.[1]) return `uploads/${decodeURIComponent(m[1])}`;
                // Fallback: assume it's already a relative path expected by server
                return u.replace(/^\/+/, '');
            };

            const { api } = await import('../api/client');
            await api.replyToEmail(
                replyEmail.id,
                htmlContent,
                true,
                readyAttachments.map(att => ({
                    filename: att.filename,
                    path: toServerUploadPath(att.url || ''),
                    size: att.size,
                    contentType: att.mimetype,
                })),
                bccList,
                subject
            );

            onSent();
            onClose();
        } catch (err) {
            console.error('Failed to send reply:', err);
            setError(err instanceof Error ? err.message : '发送失败，请重试');
        } finally {
            setSending(false);
        }
    };

    const cancelConfirmSend = () => {
        setShowConfirmSend(false);
    };

    const syncScrollByRatio = (source: HTMLDivElement, target: HTMLDivElement) => {
        const sourceMax = Math.max(0, source.scrollHeight - source.clientHeight);
        const targetMax = Math.max(0, target.scrollHeight - target.clientHeight);
        if (targetMax <= 0) {
            target.scrollTop = 0;
            return;
        }
        const ratio = sourceMax > 0 ? (source.scrollTop / sourceMax) : 0;
        target.scrollTop = ratio * targetMax;
    };

    const handleInsertFaq = (body: string) => {
        if (!editor) return;
        editor.chain().focus().insertContent(plainTextToHtml(body)).run();
    };

    const showFaqSidebar = canUseReplyFaq && !isPolishing && polishResult === null && !isMinimized;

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
                className={`reply-editor-modal rich-editor ${isDragging ? 'dragging' : ''} ${isMinimized ? 'modal-minimized' : ''} ${showFaqSidebar ? 'faq-enabled' : ''}`}
                ref={modalRef}
                style={{
                    transform: `translate(${position.x}px, ${position.y}px)`,
                    cursor: isDragging ? 'grabbing' : 'auto'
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
                            <button className="btn-close" onClick={onClose} title="关闭">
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
                        <label className="toolbar-btn" title="插入图片">
                            <ImageIcon size={16} />
                            <input
                                type="file"
                                accept="image/*"
                                style={{ display: 'none' }}
                                onChange={async (e) => {
                                    const file = e.target.files?.[0];
                                    e.currentTarget.value = '';
                                    if (file) await uploadImage(file, { source: 'picker' });
                                }}
                            />
                        </label>
                        <label className="toolbar-btn" title="添加附件">
                            <Paperclip size={16} />
                            <input
                                type="file"
                                multiple
                                style={{ display: 'none' }}
                                onChange={handleFileSelect}
                            />
                        </label>

                        {/* AI Smart Polish Button */}
                        <div className="toolbar-divider" />
                        <button
                            className="btn-ai-polish"
                            onClick={handleSmartPolish}
                            title="✨ 智能润色 - 自动翻译并格式化为商务邮件"
                            disabled={isPolishing}
                        >
                            {isPolishing ? <Loader size={16} className="spinning" /> : <Sparkles size={16} />}
                        </button>

                        {pendingUploadsCount > 0 && <span className="uploading-indicator">上传中...</span>}
                    </div>
                )}

                {/* Main Content Area: Editor OR Comparison */}
                {(polishResult !== null || isPolishing) ? (
                    <div className="polish-comparison">
                        <div className="comparison-header">
                            <span className="flex items-center gap-2">
                                <Sparkles size={16} className="text-gold" />
                                AI 智能润色建议
                                <span style={{ fontSize: '12px', opacity: 0.8, marginLeft: '4px' }}>(原文语言: {detectedLanguage} → 回复语言: {targetLanguage})</span>
                            </span>
                            <div className="comparison-actions">
                                <button
                                    className="btn-repolish"
                                    onClick={async () => {
                                        setError(null);
                                        await runSmartPolish(originalText);
                                    }}
                                    disabled={isPolishing}
                                >
                                    <RefreshCw size={14} className={isPolishing ? "spinning" : ""} />
                                    <span>{isPolishing ? '润色中...' : '重新润色'}</span>
                                </button>
                                <button className="btn-cancel" onClick={cancelPolish}>
                                    <X size={14} />
                                    <span>取消</span>
                                </button>
                                <button className="btn-apply" onClick={applyPolish}>
                                    <Check size={14} />
                                    <span>应用更改</span>
                                </button>
                            </div>
                        </div>

                        {/* Three-column layout: Draft | Polished | Chinese Review */}
                        {(() => {
                            const polishedParas = (polishResult || '').split('\n\n').map(p => p.trim()).filter(Boolean);
                            const chineseParas = polishedChinese ? polishedChinese.split('\n\n').map(p => p.trim()).filter(Boolean) : [];
                            const rowCount = Math.max(polishedParas.length, chineseParas.length, 1);

                            return (
                                <div className="polish-layout">
                                    <div className="polish-panel polish-panel-draft">
                                        <div className="polish-panel-header">
                                            <Edit3 size={14} />
                                            <span>编辑草稿（可修改后重新润色）</span>
                                        </div>
                                        <div className="polish-panel-body">
                                            <textarea
                                                className="draft-editor"
                                                value={originalText}
                                                onChange={(e) => setOriginalText(e.target.value)}
                                                placeholder="在这里编辑您的草稿..."
                                            />
                                        </div>
                                    </div>

                                    <div className="polish-panel polish-panel-polished">
                                        <div className="polish-panel-header">
                                            <Sparkles size={14} />
                                            <span>润色后（{targetLanguage || '生成中...'}）</span>
                                            {isPolishing && <Loader size={12} className="spinning" style={{ marginLeft: '8px' }} />}
                                        </div>
                                        <div
                                            className="polish-panel-body polish-scroll"
                                            ref={polishedScrollRef}
                                            onScroll={() => {
                                                if (isSyncingScrollRef.current) return;
                                                const source = polishedScrollRef.current;
                                                const target = reviewScrollRef.current;
                                                if (!source || !target) return;
                                                isSyncingScrollRef.current = true;
                                                syncScrollByRatio(source, target);
                                                requestAnimationFrame(() => {
                                                    isSyncingScrollRef.current = false;
                                                });
                                            }}
                                        >
                                            {polishedParas.length > 0 ? (
                                                Array.from({ length: rowCount }).map((_, index) => (
                                                    <div className="polish-paragraph" key={`polished-${index}`}>
                                                        <pre>{polishedParas[index] || ''}</pre>
                                                    </div>
                                                ))
                                            ) : isPolishing ? (
                                                <div className="polish-paragraph streaming-placeholder">
                                                    <pre style={{ color: 'var(--text-muted)', fontStyle: 'italic' }}>
                                                        正在生成中...
                                                    </pre>
                                                </div>
                                            ) : null}
                                            {isPolishing && polishedParas.length > 0 && (
                                                <span className="streaming-cursor">▌</span>
                                            )}
                                            <div className="polish-padding"></div>
                                        </div>
                                    </div>

                                    <div className="polish-panel polish-panel-review">
                                        <div className="polish-panel-header">
                                            <Languages size={14} />
                                            <span>中文对照（审核用）</span>
                                        </div>
                                        <div
                                            className="polish-panel-body polish-scroll"
                                            ref={reviewScrollRef}
                                            onScroll={() => {
                                                if (isSyncingScrollRef.current) return;
                                                const source = reviewScrollRef.current;
                                                const target = polishedScrollRef.current;
                                                if (!source || !target) return;
                                                isSyncingScrollRef.current = true;
                                                syncScrollByRatio(source, target);
                                                requestAnimationFrame(() => {
                                                    isSyncingScrollRef.current = false;
                                                });
                                            }}
                                        >
                                            {polishedChinese ? (
                                                <>
                                                    {Array.from({ length: rowCount }).map((_, index) => (
                                                        <div className="polish-paragraph" key={`review-${index}`}>
                                                            <pre>{chineseParas[index] || ''}</pre>
                                                        </div>
                                                    ))}
                                                </>
                                            ) : (
                                                <div className="polish-empty" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                                    {isPolishing ? '生成中...' : '未生成中文对照'}
                                                </div>
                                            )}
                                            <div className="polish-padding"></div>
                                        </div>
                                    </div>
                                </div>
                            );
                        })()}
                    </div>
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
                                <div className="attachments-list">
                                    <div className="attachments-header">附件 ({attachments.length})</div>
                                    {attachments.map((att, index) => (
                                        <div key={index} className="attachment-item">
                                            <Paperclip size={14} />
                                            <span className="attachment-name">{att.filename}</span>
                                            <span className="attachment-size">({Math.round(att.size / 1024)} KB)</span>
                                            {att.status === 'uploading' && (
                                                <span className="attachment-size" style={{ marginLeft: 8 }}>上传中...</span>
                                            )}
                                            {att.status === 'failed' && (
                                                <span className="attachment-size" style={{ marginLeft: 8, color: 'var(--danger, #ff6b6b)' }}>
                                                    上传失败
                                                </span>
                                            )}
                                            <button
                                                className="btn-remove-attachment"
                                                onClick={() => removeAttachment(index)}
                                                title="移除"
                                            >
                                                <Trash2 size={14} />
                                            </button>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>
                    </div>
                )}

                {/* Error Message */}
                {error && <div className="reply-error">{error}</div>}

                {/* Actions (Hidden when comparing) */}
                {!polishResult && (
                    <div className="reply-editor-actions">
                        <div className="reply-hint">
                            提示: 支持粘贴图片 (Ctrl+V)
                        </div>
                        <div className="action-buttons">
                            <button className="btn-cancel" onClick={onClose} disabled={sending}>
                                取消
                            </button>
                            <button className="btn-send" onClick={handleSendClick} disabled={sending}>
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
                    <div className="confirm-dialog-overlay">
                        <div className="confirm-dialog">
                            <div className="confirm-dialog-header">
                                <span className="confirm-dialog-icon">
                                    <Send size={18} />
                                </span>
                                <div className="confirm-dialog-title-block">
                                    <span className="confirm-dialog-title">确认发送</span>
                                    <span className="confirm-dialog-subtitle">发送前请确认收件人和主题</span>
                                </div>
                            </div>
                            <div className="confirm-dialog-body">
                                <div className="confirm-dialog-info">
                                    <div className="confirm-dialog-row">
                                        <strong>收件人</strong>
                                        <span>{replyEmail.from}</span>
                                    </div>
                                    <div className="confirm-dialog-row">
                                        <strong>主题</strong>
                                        <span>{subject}</span>
                                    </div>
                                    {attachments.length > 0 && (
                                        <div className="confirm-dialog-row">
                                            <strong>附件</strong>
                                            <span>{attachments.length} 个文件</span>
                                        </div>
                                    )}
                                </div>
                            </div>
                            <div className="confirm-dialog-actions">
                                <button className="btn-cancel" onClick={cancelConfirmSend}>
                                    取消
                                </button>
                                <button className="btn-confirm-send" onClick={confirmSend}>
                                    <Send size={16} />
                                    确认发送
                                </button>
                            </div>
                        </div>
                    </div>
                )}
                </div>

                {showFaqSidebar && (
                    <ReplyFaqSidebar
                        email={replyEmail}
                        canManage={canManageReplyFaq}
                        onInsert={handleInsertFaq}
                    />
                )}
            </div>
        </div>
    );
}
