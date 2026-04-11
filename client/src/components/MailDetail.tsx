import { useEffect, useMemo, useRef, useState } from 'react';
import DOMPurify from 'dompurify';
import {
    ArrowLeft,
    Reply,
    Share2,
    Trash2,
    MoreVertical,
    Loader,
    UserPlus,
    BookmarkCheck,
    BookmarkX,
    Globe,
    RefreshCw,
    Inbox,
    Folder,
    Paperclip,
    ChevronUp,
    ChevronDown,
    ChevronRight,
    X,
    Check,
    Copy,
    CheckCheck,
    FileText,
    Image as ImageIcon,
    Download,
    FileArchive
} from 'lucide-react';
import type { Email, Agent } from '../api/client';
import { api } from '../api/client';
import RichReplyEditor from './RichReplyEditor';
import ForwardEditor from './ForwardEditor';
import CategorySelector from './CategorySelector';
import StatusSelector from './StatusSelector';
import './MailDetail.css';

interface MailDetailProps {
    emailId: string | null;
    onClose: () => void;
    onUpdate?: () => void;
    onReply?: (email: Email) => void; // Lifted reply editor trigger
    user?: User;
}

interface User {
    id: number;
    username: string;
    displayName: string;
    role: 'superadmin' | 'admin' | 'agent';
    department?: 'operations' | 'support' | 'agent';
}

interface TranslationSegment {
    original: string;
    translated: string;
}

function injectTokenIntoUploadUrls(html: string, token: string): string {
    if (!html) return html;
    if (!token) return html;

    try {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const elements = doc.querySelectorAll('[src], [href]');
        elements.forEach(el => {
            const attr = el.hasAttribute('src') ? 'src' : 'href';
            const raw = el.getAttribute(attr);
            if (!raw || raw.startsWith('http://') || raw.startsWith('https://')) return;

            let parsed: URL;
            try {
                parsed = new URL(raw, window.location.origin);
            } catch {
                return;
            }

            if (parsed.pathname.startsWith('/uploads/')) {
                parsed.pathname = `/api/uploads/${parsed.pathname.slice('/uploads/'.length)}`;
            }

            if (!parsed.pathname.startsWith('/api/uploads/')) return;

            if (!parsed.searchParams.has('token')) {
                parsed.searchParams.set('token', token);
            }
            el.setAttribute(attr, `${parsed.pathname}${parsed.search}${parsed.hash}`);
        });
        return doc.body.innerHTML;
    } catch {
        return html;
    }
}

function hasNavigableImageAnchor(image: HTMLImageElement): boolean {
    const anchor = image.closest('a[href]');
    if (!anchor) return false;

    const href = anchor.getAttribute('href')?.trim();
    if (!href || href.startsWith('#')) return false;
    if (/^(javascript|data|vbscript):/i.test(href)) return false;

    try {
        new URL(href, window.location.origin);
        return true;
    } catch {
        return false;
    }
}

export default function MailDetail({ emailId, onClose, onUpdate, onReply }: MailDetailProps) {
    // Current user from localStorage
    const currentUser = (() => {
        try {
            const savedUser = localStorage.getItem('user');
            return savedUser ? JSON.parse(savedUser) : null;
        } catch {
            return null;
        }
    })();
    // 权限检查：superadmin 或 support 分组可以指派邮件
    const canAssign = currentUser?.role === 'superadmin' ||
        currentUser?.department === 'support' ||
        (currentUser?.role === 'admin' && !currentUser?.department);  // 兼容旧的 admin 角色

    const [email, setEmail] = useState<Email | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [translationSegments, setTranslationSegments] = useState<TranslationSegment[] | null>(null);
    const [translatedSubject, setTranslatedSubject] = useState<string | null>(null);
    const [translationLoading, setTranslationLoading] = useState(false);
    const [translationError, setTranslationError] = useState<string | null>(null);
    const [attachmentFetchLoading, setAttachmentFetchLoading] = useState(false);
    const [attachmentFetchError, setAttachmentFetchError] = useState<string | null>(null);
    const [showTranslation, setShowTranslation] = useState(false);
    const [showReplyEditor, setShowReplyEditor] = useState(false);
    const [showForwardEditor, setShowForwardEditor] = useState(false);
    const [showAssignModal, setShowAssignModal] = useState(false);
    const [agents, setAgents] = useState<Agent[]>([]);
    const [assignLoading, setAssignLoading] = useState(false);
    const [agentsLoaded, setAgentsLoaded] = useState(false);
    const [assignError, setAssignError] = useState<string | null>(null);
    const [showMoreMenu, setShowMoreMenu] = useState(false);
    const [metaCollapsed, setMetaCollapsed] = useState(false);
    const [lightboxImage, setLightboxImage] = useState<string | null>(null);
    const [showSubmitConfirm, setShowSubmitConfirm] = useState(false);
    const [submitLoading, setSubmitLoading] = useState(false);
    const [copiedEmail, setCopiedEmail] = useState<string | null>(null);
    const [editingNotes, setEditingNotes] = useState(false);
    const [notesInput, setNotesInput] = useState('');
    const [notesSaving, setNotesSaving] = useState(false);
    const [categories, setCategories] = useState<Category[]>([]);
    const moreMenuRef = useRef<HTMLDivElement | null>(null);
    const lastReadEmailRef = useRef<string | null>(null);

    interface Category {
        id: number;
        name: string;
        displayName: string;
        color: string;
    }

    const STATUS_OPTIONS: Record<string, string> = {
        'replied_closed': '回复-完结',
        'replied_followup': '回复-跟进',
        'pending_verification': '等待核实',
        'on_hold': '挂起',
        'open': '待处理'
    };

    const getCategoryName = (name: string | null) => {
        if (!name) return '未设置';
        const category = categories.find(c => c.name === name);
        return category ? category.displayName : name;
    };

    const getStatusName = (status: string | null) => {
        if (!status) return '未设置';
        return STATUS_OPTIONS[status] || status;
    };

    useEffect(() => {
        // Load categories
        const loadCategories = async () => {
            try {
                const token = localStorage.getItem('token');
                const response = await fetch('/api/categories', {
                    headers: {
                        'Authorization': `Bearer ${token}`,
                    },
                });
                if (response.ok) {
                    const data = await response.json();
                    setCategories(data);
                }
            } catch (error) {
                console.error('Failed to load categories:', error);
            }
        };
        loadCategories();
    }, []);

    // Handle image clicks in email body for lightbox
    const handleImageClick = (e: React.MouseEvent) => {
        const target = e.target as HTMLElement;
        if (target.tagName !== 'IMG') return;

        const image = target as HTMLImageElement;
        if (!image.src) return;

        // Linked images should follow their anchor target instead of opening the lightbox.
        if (hasNavigableImageAnchor(image)) {
            return;
        }

        setLightboxImage(image.src);
        e.preventDefault();
    };

    useEffect(() => {
        setEmail(null);
        setError(null);
        setTranslationSegments(null);
        setTranslatedSubject(null); // 重置主题翻译，防止残留上一封邮件的翻译
        setTranslationError(null);
        setShowTranslation(false);

        if (!emailId) return;

        let cancelled = false;
        setLoading(true);
        api.getEmail(Number(emailId))
            .then(data => {
                if (cancelled) return;
                setEmail(data);
                if (!data.isRead && lastReadEmailRef.current !== emailId) {
                    onUpdate?.();
                    lastReadEmailRef.current = emailId;
                }

                // 尝试从后端加载缓存翻译（预翻译的内容）
                // 使用异步方式，不阻塞邮件加载
                (async () => {
                    try {
                        // 先尝试后端缓存（预翻译存储在这里）
                        const token = localStorage.getItem('token');
                        const cacheResp = await fetch(`/api/translate/cache/${emailId}`, {
                            headers: {
                                'Authorization': `Bearer ${token}`,
                            },
                        });
                        if (cacheResp.ok) {
                            const cacheData = await cacheResp.json();
                            if (cacheData.cached && cacheData.translation) {
                                const rawBody = data.body || (data.htmlBody ? stripHtml(data.htmlBody) : '') || '';
                                const currentBody = stripHtml(rawBody).trim();
                                const sourceText = typeof cacheData.sourceText === 'string' && cacheData.sourceText.trim()
                                    ? cacheData.sourceText
                                    : currentBody;
                                const segments = buildTranslationSegments(cacheData.translation, sourceText);
                                setTranslationSegments(segments);
                                if (cacheData.subjectTranslation) {
                                    // 解析主题翻译
                                    const subjectTrans = typeof cacheData.subjectTranslation === 'string'
                                        ? cacheData.subjectTranslation
                                        : (Array.isArray(cacheData.subjectTranslation) && cacheData.subjectTranslation[0]?.translated)
                                            ? cacheData.subjectTranslation[0].translated
                                            : null;
                                    setTranslatedSubject(subjectTrans);
                                }
                                setShowTranslation(true);
                                console.log('[MailDetail] Loaded translation from server cache');
                                return;
                            }
                        }

                        // 后端没有缓存，尝试 localStorage（本地缓存）
                        const cacheKey = `translation_${emailId}`;
                        const cached = localStorage.getItem(cacheKey);
                        if (cached) {
                            const { segments, translatedSubject: cachedSubject, plainBody: cachedBody, timestamp } = JSON.parse(cached);
                            const rawBody = data.body || (data.htmlBody ? stripHtml(data.htmlBody) : '') || '';
                            const currentBody = stripHtml(rawBody).trim();
                            const maxAge = 7 * 24 * 60 * 60 * 1000;
                            if ((cachedBody || '').trim() === currentBody && (Date.now() - timestamp < maxAge)) {
                                const isTranslationSegmentArray = (value: unknown): value is TranslationSegment[] => {
                                    if (!Array.isArray(value)) return false;
                                    return value.every(item => {
                                        if (!item || typeof item !== 'object') return false;
                                        const seg = item as Record<string, unknown>;
                                        return typeof seg.original === 'string' && typeof seg.translated === 'string';
                                    });
                                };
                                const isValidSegments = isTranslationSegmentArray(segments);
                                const hasErrorMarkers =
                                    isValidSegments &&
                                    segments.some(seg => {
                                        const t = String(seg.translated || '');
                                        return t.includes('[Translation Error:') || t.includes('Invalid JSON response');
                                    });
                                const paragraphCount =
                                    currentBody.split(/\n\s*\n+/).map(p => p.trim()).filter(Boolean).length ||
                                    currentBody.split(/\n+/).map(p => p.trim()).filter(Boolean).length;
                                const looksUnstructured = isValidSegments && segments.length <= 1 && paragraphCount > 1;

                                if (isValidSegments && !looksUnstructured && !hasErrorMarkers) {
                                    setTranslationSegments(segments);
                                    if (typeof cachedSubject === 'string') {
                                        setTranslatedSubject(cachedSubject);
                                    }
                                    setShowTranslation(true);
                                    console.log('[MailDetail] Loaded translation from localStorage');
                                }
                            }
                        }
                    } catch (e) {
                        console.error('Failed to load translation cache:', e);
                    }
                })();
            })
            .catch(err => {
                console.error('Failed to load email detail:', err);
                if (!cancelled) {
                    setError(err instanceof Error ? err.message : '加载邮件失败');
                }
            })
            .finally(() => {
                if (!cancelled) {
                    setLoading(false);
                }
            });

        return () => {
            cancelled = true;
        };
    }, [emailId, onUpdate]);

    const handleStatusChange = async (handlingStatus: string) => {
        if (!email) return;
        try {
            const nextStatus = handlingStatus as Email['handlingStatus'];
            await api.updateEmail(email.id, { handlingStatus: nextStatus });
            setEmail({ ...email, handlingStatus: nextStatus });
        } catch (error) {
            console.error('Failed to update handling status:', error);
        }
    };

    const handleCategoryChange = async (category: string) => {
        if (!email) return;
        try {
            await api.updateEmail(email.id, { category });
            setEmail({ ...email, category });
        } catch (error) {
            console.error('Failed to update category:', error);
        }
    };

    // Submit email category and status to ticket system
    // Copy email address to clipboard
    const handleCopyEmail = async (email: string, label: string) => {
        try {
            // Try modern clipboard API first (requires HTTPS or localhost)
            if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(email);
                setCopiedEmail(label);
                setTimeout(() => setCopiedEmail(null), 2000);
            } else {
                // Fallback for non-HTTPS environments (production HTTP)
                const textarea = document.createElement('textarea');
                textarea.value = email;
                textarea.style.position = 'fixed';
                textarea.style.opacity = '0';
                document.body.appendChild(textarea);
                textarea.select();
                const successful = document.execCommand('copy');
                document.body.removeChild(textarea);

                if (successful) {
                    setCopiedEmail(label);
                    setTimeout(() => setCopiedEmail(null), 2000);
                } else {
                    throw new Error('Copy command failed');
                }
            }
        } catch (err) {
            console.error('Failed to copy email:', err);
        }
    };

    const handleSubmitToTicket = async () => {
        if (!email) return;
        setSubmitLoading(true);
        try {
            const token = localStorage.getItem('token');
            // Sync email status to associated tickets
            const response = await fetch(`/api/emails/${email.id}/sync-to-tickets`, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    category: email.category,
                    status: email.handlingStatus
                })
            });

            if (!response.ok) throw new Error('同步失败');

            setShowSubmitConfirm(false);
            // Show success feedback (brief alert or toast)
            alert('已成功同步到工单系统！');
        } catch (error) {
            console.error('Failed to sync to ticket:', error);
            alert('同步失败，请重试');
        } finally {
            setSubmitLoading(false);
        }
    };

    useEffect(() => {
        const handleClickOutside = (event: MouseEvent) => {
            if (!moreMenuRef.current) return;
            if (!moreMenuRef.current.contains(event.target as Node)) {
                setShowMoreMenu(false);
            }
        };

        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, []);

    useEffect(() => {
        if (showAssignModal && !agentsLoaded) {
            setAssignLoading(true);
            api.getAgents()
                .then(list => {
                    setAgents(list);
                    setAgentsLoaded(true);
                    setAssignError(null);
                })
                .catch(err => {
                    console.error('Failed to load agents:', err);
                    setAssignError('加载客服列表失败');
                })
                .finally(() => setAssignLoading(false));
        }
    }, [showAssignModal, agentsLoaded]);

    const sanitizedHtml = useMemo(() => {
        if (!email?.htmlBody) return null;
        const token = localStorage.getItem('token') || '';
        const clean = DOMPurify.sanitize(email.htmlBody);
        return injectTokenIntoUploadUrls(clean, token);
    }, [email?.htmlBody]);

    const plainBody = useMemo(() => {
        if (email?.body) return email.body;
        if (email?.htmlBody) {
            return stripHtml(email.htmlBody);
        }
        return '';
    }, [email]);

    const attachmentList = email?.attachments || [];
    const localMissingAttachments = attachmentList.filter((att) => att?.cached === false).length;
    const attachmentsMissingCount = email?.attachmentsMissingCount ?? localMissingAttachments;
    const attachmentsNeedsFetch = email?.attachmentsNeedsFetch ?? (email?.hasAttachment && attachmentsMissingCount > 0);

    const autoFetchAttemptedRef = useRef<Set<number>>(new Set());
    useEffect(() => {
        if (!email?.id) return;
        if (!email.hasAttachment) return;
        if (!attachmentsNeedsFetch) return;
        if (attachmentFetchLoading) return;
        if (autoFetchAttemptedRef.current.has(email.id)) return;

        autoFetchAttemptedRef.current.add(email.id);
        handleFetchAttachments(false);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [email?.id, email?.hasAttachment, attachmentsNeedsFetch, attachmentFetchLoading]);

    const handleFetchAttachments = async (force = false) => {
        if (!email) return;
        try {
            setAttachmentFetchLoading(true);
            setAttachmentFetchError(null);
            const result = await api.fetchEmailAttachments(email.id, force);
            if (result.email) {
                setEmail(result.email);
            } else {
                const refreshed = await api.getEmail(email.id);
                setEmail(refreshed);
            }
        } catch (err) {
            console.error('Failed to fetch attachments:', err);
            setAttachmentFetchError(err instanceof Error ? err.message : '拉取附件失败');
        } finally {
            setAttachmentFetchLoading(false);
        }
    };

    const translationButtonLabel = showTranslation
        ? '显示原文'
        : translationSegments
            ? '显示翻译'
            : '开始翻译';

    const handleTranslate = async (force = false) => {
        if (!email) return;

        // 检查是否有可翻译的内容（用于 UI 提示）
        if (!plainBody.trim()) {
            setTranslationError('当前邮件没有可翻译的正文内容');
            return;
        }

        if (translationSegments && !force) {
            setShowTranslation(true);
            return;
        }

        const cancelled = false;
        let translatedSegments: TranslationSegment[] | null = null;
        try {
            setTranslationLoading(true);
            setTranslationError(null);

            const token = localStorage.getItem('token');

            const jobStorageKey = `translation_job_${email.id}`;

            // Prefer reusing an existing job so users can resume after reload/timeout.
            let jobId: number | null = null;
            try {
                const existingJobId = localStorage.getItem(jobStorageKey);
                if (existingJobId) {
                    const parsed = Number.parseInt(existingJobId, 10);
                    if (Number.isFinite(parsed) && parsed > 0) jobId = parsed;
                }
            } catch {
                // ignore storage errors
            }

            if (!jobId) {
                try {
                    const byEmailResp = await fetch(`/api/translate/jobs/by-email/${email.id}?type=body&t=${Date.now()}`, {
                        headers: { 'Authorization': `Bearer ${token}` },
                        cache: 'no-store',
                    });
                    if (byEmailResp.ok) {
                        const byEmail = await byEmailResp.json().catch(() => ({}));
                        const parsed = Number.parseInt(String(byEmail.jobId || ''), 10);
                        if (Number.isFinite(parsed) && parsed > 0) jobId = parsed;
                    }
                } catch {
                    // ignore
                }
            }

            if (!jobId) {
                // Create a new job (async translation avoids Nginx 120s timeout)
                const createResp = await fetch('/api/translate/jobs', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${token}`,
                    },
                    body: JSON.stringify({ emailId: email.id, force, type: 'body' }),
                });

                if (!createResp.ok) {
                    const errBody = await createResp.json().catch(() => ({}));
                    throw new Error(errBody.error || '翻译任务创建失败');
                }

                const created = await createResp.json();
                const parsed = Number.parseInt(String(created.jobId || ''), 10);
                if (!Number.isFinite(parsed) || parsed <= 0) throw new Error('翻译任务创建失败');
                jobId = parsed;
            }

            try {
                localStorage.setItem(jobStorageKey, String(jobId));
            } catch {
                // ignore
            }

            const pollUntilDone = async () => {
                const startedAt = Date.now();
                const timeoutMs = 15 * 60 * 1000; // allow long provider queueing in production
                const intervalMs = 1200;

                while (!cancelled) {
                    if (Date.now() - startedAt > timeoutMs) {
                        throw new Error('翻译耗时较长，任务仍在后台进行；稍后再点一次“开始翻译”可继续获取结果');
                    }

                    const jobResp = await fetch(`/api/translate/jobs/${jobId}?t=${Date.now()}`, {
                        headers: { 'Authorization': `Bearer ${token}` },
                        cache: 'no-store',
                    });

                    if (!jobResp.ok) {
                        const errBody = await jobResp.json().catch(() => ({}));
                        throw new Error(errBody.error || '获取翻译任务失败');
                    }

                    const job = await jobResp.json();
                    if (job.status === 'succeeded' && job.translation) {
                        const sourceText = typeof job.sourceText === 'string' && job.sourceText.trim()
                            ? job.sourceText
                            : stripHtml(plainBody).trim();
                        translatedSegments = buildTranslationSegments(job.translation, sourceText);
                        setTranslationSegments(translatedSegments);
                        try {
                            localStorage.removeItem(jobStorageKey);
                        } catch {
                            // ignore
                        }
                        return sourceText;
                    }

                    if (job.status === 'failed') {
                        try {
                            localStorage.removeItem(jobStorageKey);
                        } catch {
                            // ignore
                        }
                        throw new Error(job.error || '翻译失败');
                    }

                    await new Promise(r => setTimeout(r, intervalMs));
                }
                return null;
            };

            const sourceText = await pollUntilDone();

            // 翻译标题（简单文本，直接发送）
            let subjectTranslation: string | null = null;
            const subjectText = (email.subject || '').trim();
            if (subjectText) {
                try {
                    const subjectResp = await fetch('/api/translate', {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'Authorization': `Bearer ${token}`,
                        },
                        body: JSON.stringify({ text: subjectText, emailId: email.id, force, simple: true })
                    });
                    if (subjectResp.ok) {
                        const subjectData = await subjectResp.json();
                        // Extract translated text from response
                        if (typeof subjectData.translation === 'string') {
                            subjectTranslation = subjectData.translation;
                        } else if (Array.isArray(subjectData.translation) && subjectData.translation[0]?.translated) {
                            subjectTranslation = subjectData.translation[0].translated;
                        }
                    }
                } catch (subjectErr) {
                    console.warn('Subject translation failed, using original:', subjectErr);
                }
            }
            setTranslatedSubject(subjectTranslation);
            setShowTranslation(true);

            // Save to localStorage cache
            try {
                const cacheKey = `translation_${email.id}`;
                localStorage.setItem(cacheKey, JSON.stringify({
                    segments: translatedSegments,
                    translatedSubject: subjectTranslation,
                    plainBody: sourceText || stripHtml(plainBody).trim(),
                    timestamp: Date.now()
                }));
            } catch (e) {
                console.error('Failed to save translation cache:', e);
            }
        } catch (err) {
            console.error('Translate error:', err);
            setTranslationError(err instanceof Error ? err.message : '翻译失败');
        } finally {
            setTranslationLoading(false);
        }
    };

    const handleToggleTranslation = () => {
        if (showTranslation) {
            setShowTranslation(false);
            return;
        }
        handleTranslate();
    };

    const updateEmailState = (partial: Partial<Email>) => {
        setEmail(prev => (prev ? { ...prev, ...partial } : prev));
    };

    const handleMarkRead = async (read: boolean) => {
        if (!email) return;
        try {
            await api.updateEmail(email.id, { isRead: read });
            updateEmailState({ isRead: read });
            // Don't call onUpdate() - avoid full list reload and scroll position reset
        } catch (err) {
            console.error('Failed to update read status:', err);
            setError(err instanceof Error ? err.message : '更新失败');
        }
    };

    const handleMoveFolder = async () => {
        if (!email) return;
        const target = email.folder === 'INBOX' ? '垃圾邮件' : 'INBOX';
        try {
            await api.updateEmail(email.id, { folder: target });
            updateEmailState({ folder: target });
            // Don't call onUpdate() here - avoid full list reload
            // The detail view stays open with updated folder, menu updates accordingly
            // User can manually refresh or switch folders to see list changes
        } catch (err) {
            console.error('Failed to move email:', err);
            setError(err instanceof Error ? err.message : '移动失败');
        }
    };

    const handleMarkAllRead = async () => {
        if (!email) return;
        try {
            await api.markAllAsRead(email.folder, email.accountId);
            // Update current email's read status regardless of folder
            updateEmailState({ isRead: true });
            onUpdate?.();
        } catch (err) {
            console.error('Failed to mark all as read:', err);
            setError(err instanceof Error ? err.message : '批量更新失败');
        }
    };

    // Quick close: one-click close without modal (for spam/duplicate emails)
    const handleQuickClose = async (quickCloseType: 'spam' | 'duplicate') => {
        if (!email) return;
        try {
            setShowMoreMenu(false);
            const reason = quickCloseType === 'spam' ? 'no_reply' : 'duplicate';
            // Preserve user-selected category if already set, otherwise use quickCloseType
            const categoryToUse = email.category ? undefined : quickCloseType;
            const result = await api.closeEmail(email.id, {
                reason,
                ...(categoryToUse && { category: categoryToUse }),
            });
            setEmail(result.email);
            // Update local state to reflect changes
            const handlingStatus = quickCloseType === 'spam' ? 'on_hold' : 'replied_closed';
            updateEmailState({
                isReplied: true,
                handlingStatus,
                // Only update category if it wasn't already set
                ...(categoryToUse && { category: categoryToUse }),
            });
        } catch (err) {
            console.error('Quick close failed:', err);
            alert(err instanceof Error ? err.message : '快速结案失败');
        }
    };

    // Notes editing handlers
    const handleStartEditNotes = () => {
        setNotesInput(email?.notes || '');
        setEditingNotes(true);
    };

    const handleSaveNotes = async () => {
        if (!email) return;
        try {
            setNotesSaving(true);
            await api.updateEmail(email.id, { notes: notesInput });
            updateEmailState({ notes: notesInput });
            setEditingNotes(false);
        } catch (err) {
            console.error('Failed to save notes:', err);
            alert(err instanceof Error ? err.message : '保存备注失败');
        } finally {
            setNotesSaving(false);
        }
    };

    const handleCancelEditNotes = () => {
        setEditingNotes(false);
        setNotesInput(email?.notes || '');
    };

    const handleAssign = async (agent: Agent) => {
        if (!email) return;
        try {
            await api.assignEmail(email.id, agent.id);
            updateEmailState({
                assignedTo: agent.id,
                status: 'assigned',
                assignee: { displayName: agent.displayName }
            });
            // Don't call onUpdate() - avoid full list reload and scroll position reset
            setShowAssignModal(false);
        } catch (err) {
            console.error('Failed to assign email:', err);
            setAssignError(err instanceof Error ? err.message : '指派失败');
            setError(err instanceof Error ? err.message : '指派失败');
        }
    };

    const handleUnassign = async () => {
        if (!email) return;

        try {
            await api.assignEmail(email.id, null);
            updateEmailState({
                assignedTo: null,
                status: 'pending',
                assignee: undefined
            });
            // Don't call onUpdate() - avoid full list reload and scroll position reset
            setShowAssignModal(false);
        } catch (err) {
            console.error('Failed to unassign email:', err);
            setError(err instanceof Error ? err.message : '取消指派失败');
        }
    };

    // 根据文件扩展名返回对应的图标和类型标识
    const getFileTypeInfo = (filename: string) => {
        const ext = (filename || '').split('.').pop()?.toLowerCase() || '';
        const imageExts = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'ico'];
        const pdfExts = ['pdf'];
        const archiveExts = ['zip', 'rar', '7z', 'tar', 'gz'];
        if (imageExts.includes(ext)) return { icon: ImageIcon, type: 'image', label: '图片' };
        if (pdfExts.includes(ext)) return { icon: FileText, type: 'pdf', label: 'PDF' };
        if (archiveExts.includes(ext)) return { icon: FileArchive, type: 'archive', label: '压缩包' };
        return { icon: FileText, type: 'document', label: '文件' };
    };

    // 格式化文件大小（智能单位）
    const formatFileSize = (bytes: number) => {
        if (bytes < 1024) return `${bytes} B`;
        if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
        return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    };

    const renderAttachment = (att: Email['attachments'][number], index: number) => {
        const rawPath = att.path || '';
        const urlBase = rawPath.startsWith('http')
            ? rawPath
            : rawPath.startsWith('/api/uploads/')
                ? rawPath
                : rawPath.startsWith('/uploads/')
                    ? `/api/uploads/${rawPath.slice('/uploads/'.length)}`
                    : rawPath.startsWith('uploads/')
                        ? `/api/uploads/${rawPath.slice('uploads/'.length)}`
                        : rawPath;
        const token = localStorage.getItem('token');
        const url = (() => {
            if (!token) return urlBase;
            if (!urlBase.startsWith('/api/uploads/')) return urlBase;
            try {
                const u = new URL(urlBase, window.location.origin);
                if (!u.searchParams.has('token')) u.searchParams.set('token', token);
                return `${u.pathname}${u.search}${u.hash}`;
            } catch {
                return urlBase;
            }
        })();

        const { icon: FileIcon, type: fileType } = getFileTypeInfo(att.filename);

        return (
            <a
                key={`${att.filename}-${index}`}
                href={url}
                target="_blank"
                rel="noreferrer"
                className={`attachment-card attachment-type-${fileType}`}
            >
                <div className="attachment-icon-wrapper">
                    <FileIcon size={18} />
                </div>
                <div className="attachment-info">
                    <span className="attachment-filename" title={att.filename}>{att.filename}</span>
                    <span className="attachment-meta">{formatFileSize(att.size || 0)}</span>
                </div>
                <div className="attachment-download-hint">
                    <Download size={14} />
                </div>
            </a>
        );
    };

    const renderSmartView = () => {
        if (!showTranslation) {
            return (
                <div className="full-original-content pane-content">
                    {sanitizedHtml ? (
                        <div dangerouslySetInnerHTML={{ __html: sanitizedHtml }} />
                    ) : (
                        <pre>{plainBody || '暂无正文内容'}</pre>
                    )}
                </div>
            );
        }

        if (translationLoading) {
            return (
                <div className="translation-loading">
                    <Loader size={16} className="spinning" /> 翻译中...
                </div>
            );
        }

        if (translationError) {
            return <div className="translation-empty">{translationError}</div>;
        }

        if (!translationSegments || translationSegments.length === 0) {
            return <div className="translation-empty">暂无翻译结果</div>;
        }

        // 左右对照 - 列优先布局 (Column-First Layout)
        // DOM 顺序：所有原文 → 所有译文，避免跨列文本选择
        return (
            <div className="smart-comparison-view">
                <div className="comparison-header">
                    <div className="header-cell">
                        <span>原文</span>
                    </div>
                    <div className="header-cell translated">
                        <span>译文</span>
                    </div>
                </div>
                <div className="comparison-content-grid">
                    {/* 先渲染所有原文（左列） */}
                    {translationSegments.map((segment, index) => (
                        <div
                            className="comparison-cell original-cell"
                            key={`orig-${index}`}
                            style={{ gridRow: index + 1, gridColumn: 1 }}
                        >
                            <pre>{segment.original || '(原文匹配失败)'}</pre>
                        </div>
                    ))}
                    {/* 再渲染所有译文（右列） */}
                    {translationSegments.map((segment, index) => (
                        <div
                            className="comparison-cell translated-cell"
                            key={`trans-${index}`}
                            style={{ gridRow: index + 1, gridColumn: 2 }}
                        >
                            <pre>{segment.translated || ' '}</pre>
                        </div>
                    ))}
                </div>
            </div>
        );
    };

    if (!emailId) {
        return (
            <div className="mail-detail">
                <div className="mail-detail-empty">请选择一封邮件查看详情</div>
            </div>
        );
    }

    if (loading) {
        return (
            <div className="mail-detail">
                <div className="mail-detail-empty">
                    <Loader size={20} className="spinning" /> 加载中...
                </div>
            </div>
        );
    }

    if (error) {
        return (
            <div className="mail-detail">
                <div className="mail-detail-empty">{error}</div>
            </div>
        );
    }

    if (!email) {
        return (
            <div className="mail-detail">
                <div className="mail-detail-empty">无法找到这封邮件</div>
            </div>
        );
    }

    return (
        <div className="mail-detail">
            <header className="mail-detail-header">
                <button className="btn-icon" title="返回列表" onClick={onClose}>
                    <ArrowLeft size={18} />
                </button>

                {/* Status & Category Selectors */}
                {email && (
                    <CategorySelector
                        value={email.category || null}
                        onChange={handleCategoryChange}
                        ticketId={email.id}
                    />
                )}
                {email && (
                    <StatusSelector
                        value={email.handlingStatus || null}
                        onChange={handleStatusChange}
                    />
                )}
                {email && (
                    <button
                        className="btn-submit-status"
                        onClick={() => setShowSubmitConfirm(true)}
                        title="提交状态到工单系统"
                    >
                        <Check size={16} />
                        提交
                    </button>
                )}
                {email && (
                    <>
                        <button
                            className="btn-quick-close spam"
                            onClick={() => handleQuickClose('spam')}
                            title="垃圾邮件一键结案"
                        >
                            <Trash2 size={16} />
                            垃圾邮件
                        </button>
                        <button
                            className="btn-quick-close duplicate"
                            onClick={() => handleQuickClose('duplicate')}
                            title="重复邮件一键结案"
                        >
                            <Check size={16} />
                            重复邮件
                        </button>
                        <button
                            className="btn-move-folder"
                            onClick={handleMoveFolder}
                            title={email.folder === 'INBOX' ? '移动到垃圾邮件' : '移动到收件箱'}
                        >
                            {email.folder === 'INBOX' ? (
                                <>
                                    <Folder size={16} />
                                    移动到垃圾邮件
                                </>
                            ) : (
                                <>
                                    <Inbox size={16} />
                                    移动到收件箱
                                </>
                            )}
                        </button>
                    </>
                )}
                <div className="detail-actions" ref={moreMenuRef}>
                    {canAssign && (
                        <>
                            <button
                                className="btn-assign"
                                onClick={() => setShowAssignModal(true)}
                            >
                                <UserPlus size={16} />
                                {email.assignee ? email.assignee.displayName : '指派客服'}
                            </button>
                        </>
                    )}
                    <button
                        className="btn-icon"
                        title="回复"
                        onClick={() => onReply ? onReply(email) : setShowReplyEditor(true)}
                    >
                        <Reply size={18} />
                    </button>
                    <button
                        className="btn-icon"
                        title="转发"
                        onClick={() => setShowForwardEditor(true)}
                    >
                        <Share2 size={18} />
                    </button>
                    <div className="divider-vertical" />
                    <button
                        className="btn-icon"
                        title="更多操作"
                        onClick={() => setShowMoreMenu(prev => !prev)}
                    >
                        <MoreVertical size={18} />
                    </button>

                    {showMoreMenu && (
                        <div className="more-menu">
                            <button className="more-menu-item" onClick={() => handleMarkRead(true)}>
                                <BookmarkCheck size={14} /> 标记为已读
                            </button>
                            <button className="more-menu-item" onClick={() => handleMarkRead(false)}>
                                <BookmarkX size={14} /> 标记为未读
                            </button>
                            <div className="more-menu-divider" />
                            <button className="more-menu-item" onClick={handleMarkAllRead}>
                                <RefreshCw size={14} /> 当前文件夹全部标记已读
                            </button>
                        </div>
                    )}
                </div>
            </header>

            <div className="mail-detail-body">
                <div className="email-subject-row">
                    <div className={`email-subject ${metaCollapsed ? 'compact' : ''}`}>
                        {showTranslation && translatedSubject ? (
                            <>
                                <span className="translated-subject">{translatedSubject}</span>
                                <span className="original-subject-hint" title={email.subject}>
                                    （原文: {email.subject.length > 30 ? email.subject.slice(0, 30) + '...' : email.subject}）
                                </span>
                            </>
                        ) : (
                            email.subject
                        )}
                    </div>
                    <button
                        className="btn-meta-collapse-side"
                        onClick={() => setMetaCollapsed(!metaCollapsed)}
                        title={metaCollapsed ? '展开详情' : '折叠详情'}
                    >
                        {metaCollapsed ? <ChevronDown size={18} /> : <ChevronUp size={18} />}
                    </button>
                </div>

                {/* 争议退款用户警示 */}
                {email.disputeInfo?.hasDispute && (
                    <div className="dispute-alert">
                        <span className="dispute-icon">⚠️</span>
                        <span className="dispute-text">
                            争议退款用户 | {email.disputeInfo.orderCount} 笔争议 | 总金额: {email.disputeInfo.totalAmount}
                            {email.disputeInfo.latestDisputeAt && (
                                <> | 最近争议: {new Date(email.disputeInfo.latestDisputeAt).toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' })}</>
                            )}
                        </span>
                    </div>
                )}

                <div className={`email-meta ${metaCollapsed ? 'collapsed' : ''}`}>
                    <div className="meta-left">
                        <div className="meta-row">
                            <span className="meta-label">发件人</span>
                            <span className="meta-value email-copy-container">
                                {(() => {
                                    const fromName = (email.fromName || '').trim();
                                    const fromEmail = (email.from || '').trim();
                                    const hasBoth = Boolean(fromName) && Boolean(fromEmail);
                                    const normalizedName = fromName.toLowerCase();
                                    const normalizedEmail = fromEmail.toLowerCase();
                                    const nameAlreadyContainsEmail = normalizedName.includes(normalizedEmail);
                                    const showBoth = hasBoth && fromName !== fromEmail && !nameAlreadyContainsEmail;

                                    return (
                                        <>
                                            <span className="email-text">
                                                {fromName || fromEmail || '未知发件人'}
                                                {showBoth && <span style={{ marginLeft: 6, color: 'var(--text-muted)' }}>&lt;{fromEmail}&gt;</span>}
                                            </span>
                                            {fromEmail && (
                                                <button
                                                    className="btn-copy-email"
                                                    onClick={() => handleCopyEmail(fromEmail, 'from')}
                                                    title="复制邮箱地址"
                                                >
                                                    {copiedEmail === 'from' ? <CheckCheck size={14} /> : <Copy size={14} />}
                                                </button>
                                            )}
                                        </>
                                    );
                                })()}
                            </span>
                        </div>
                        {!metaCollapsed && (
                            <>
                                <div className="meta-row">
                                    <span className="meta-label">收件人</span>
                                    <span className="meta-value email-copy-container">
                                        <span className="email-text">{email.to}</span>
                                        {email.to && (
                                            <button
                                                className="btn-copy-email"
                                                onClick={() => handleCopyEmail(email.to, 'to')}
                                                title="复制邮箱地址"
                                            >
                                                {copiedEmail === 'to' ? <CheckCheck size={14} /> : <Copy size={14} />}
                                            </button>
                                        )}
                                    </span>
                                </div>
                                <div className="meta-row">
                                    <span className="meta-label">时间</span>
                                    <span className="meta-value">
                                        {new Date(email.receivedAt).toLocaleString('zh-CN')}
                                    </span>
                                </div>
                                <div className="meta-row">
                                    <span className="meta-label">账号</span>
                                    <span className="meta-value email-copy-container">
                                        <span className="email-text">{email.MailAccount?.email || '未知账号'}</span>
                                        {email.MailAccount?.email && (
                                            <button
                                                className="btn-copy-email"
                                                onClick={() => handleCopyEmail(email.MailAccount!.email, 'account')}
                                                title="复制邮箱地址"
                                            >
                                                {copiedEmail === 'account' ? <CheckCheck size={14} /> : <Copy size={14} />}
                                            </button>
                                        )}
                                    </span>
                                </div>
                                {email.assignee?.displayName && (
                                    <div className="meta-row">
                                        <span className="meta-label">已指派</span>
                                        <span className="meta-value assigned-badge">
                                            {email.assignee.displayName}
                                        </span>
                                    </div>
                                )}
                            </>
                        )}
                    </div>
                    {!metaCollapsed && (
                        <div className="meta-right">
                            <div className="notes-panel-header">
                                <span>处理备注</span>
                            </div>
                            <div className="notes-panel-content">
                                {editingNotes ? (
                                    <>
                                        <textarea
                                            className="notes-input"
                                            value={notesInput}
                                            onChange={(e) => setNotesInput(e.target.value)}
                                            placeholder="填写处理备注..."
                                            disabled={notesSaving}
                                        />
                                        <div className="notes-actions">
                                            <button
                                                className="btn-notes-save"
                                                onClick={handleSaveNotes}
                                                disabled={notesSaving}
                                            >
                                                {notesSaving ? '保存中...' : '保存'}
                                            </button>
                                            <button
                                                className="btn-notes-cancel"
                                                onClick={handleCancelEditNotes}
                                                disabled={notesSaving}
                                            >
                                                取消
                                            </button>
                                        </div>
                                    </>
                                ) : (
                                    <div className="notes-display" onClick={handleStartEditNotes}>
                                        {email.notes || <span className="notes-placeholder">点击添加备注...</span>}
                                    </div>
                                )}
                            </div>
                        </div>
                    )}
                </div>

                {email.hasAttachment && (
                    <div className="email-attachments-section">
                        <div className="attachments-header">
                            <div className="attachments-title">
                                <Paperclip size={16} />
                                <span>附件</span>
                                {attachmentList.length > 0 && (
                                    <span className="attachments-count">{attachmentList.length}</span>
                                )}
                            </div>
                            <div className="attachments-actions">
                                {attachmentFetchError && (
                                    <span className="attachments-error">{attachmentFetchError}</span>
                                )}
                                <button
                                    className="btn-refresh-attachments"
                                    title="重新拉取附件"
                                    onClick={() => handleFetchAttachments(true)}
                                    disabled={attachmentFetchLoading}
                                >
                                    <RefreshCw size={14} className={attachmentFetchLoading ? 'spinning' : ''} />
                                </button>
                            </div>
                        </div>
                        <div className="attachments-list">
                            {attachmentsNeedsFetch ? (
                                <div className="attachments-loading">
                                    <Loader size={16} className="spinning" />
                                    <span>附件加载中...</span>
                                </div>
                            ) : attachmentList.length > 0 ? (
                                attachmentList.map(renderAttachment)
                            ) : (
                                <div className="attachments-empty">暂无附件</div>
                            )}
                        </div>
                    </div>
                )}

                <div className="email-body-smart-view" onClick={handleImageClick}>
                    <div className="smart-view-header">
                        <div className="smart-header-title">
                            <Globe size={16} className={showTranslation ? 'icon-active' : ''} />
                            {showTranslation ? '智能对照视图' : '原文'}
                        </div>
                        <div className="translation-actions">
                            <button
                                className="btn-translate"
                                onClick={handleToggleTranslation}
                                disabled={translationLoading}
                            >
                                {translationLoading ? (
                                    <>
                                        <Loader size={14} className="spinning" />
                                        翻译中...
                                    </>
                                ) : (
                                    translationButtonLabel
                                )}
                            </button>
                            <button
                                className="btn-retranslate"
                                onClick={() => handleTranslate(true)}
                                disabled={translationLoading}
                                title="重新翻译"
                            >
                                <RefreshCw size={14} />
                            </button>
                        </div>
                    </div>
                    <div className="smart-view-content">
                        {renderSmartView()}
                    </div>
                </div>
            </div>

            {showReplyEditor && (
                <RichReplyEditor
                    email={email}
                    onClose={() => setShowReplyEditor(false)}
                    onSent={() => {
                        onUpdate?.();
                        setShowReplyEditor(false);
                    }}
                />
            )}

            {showForwardEditor && (
                <ForwardEditor
                    email={email}
                    onClose={() => setShowForwardEditor(false)}
                    onSent={() => {
                        onUpdate?.();
                        setShowForwardEditor(false);
                    }}
                />
            )}

            {showAssignModal && (
                <div className="assign-modal-overlay" onClick={() => setShowAssignModal(false)}>
                    <div className="assign-modal" onClick={e => e.stopPropagation()}>
                        <h3>指派客服</h3>
                        <p className="assign-modal-desc">选择一位客服处理此邮件</p>
                        {assignLoading && (
                            <div className="mail-detail-empty" style={{ padding: 16 }}>
                                <Loader size={16} className="spinning" /> 加载中...
                            </div>
                        )}
                        {assignError && <div className="reply-error">{assignError}</div>}
                        {!assignLoading && (
                            <div className="agent-list">
                                {email.assignee && (
                                    <button
                                        className="agent-item unassign-item"
                                        onClick={handleUnassign}
                                    >
                                        <div className="agent-avatar" style={{ background: 'linear-gradient(135deg, #CD5C5C, #8B0000)' }}>
                                            <X size={18} />
                                        </div>
                                        <div className="agent-info">
                                            <span className="agent-name">取消指派</span>
                                            <span className="agent-username">当前: {email.assignee.displayName}</span>
                                        </div>
                                    </button>
                                )}
                                {agents.map(agent => (
                                    <button
                                        key={agent.id}
                                        className="agent-item"
                                        onClick={() => handleAssign(agent)}
                                    >
                                        <div className="agent-avatar">
                                            <UserPlus size={18} />
                                        </div>
                                        <div className="agent-info">
                                            <span className="agent-name">{agent.displayName}</span>
                                            <span className="agent-username">@{agent.username}</span>
                                        </div>
                                        <div className="agent-arrow">
                                            <ChevronRight size={16} />
                                        </div>
                                    </button>
                                ))}
                                {agents.length === 0 && (
                                    <div className="mail-detail-empty" style={{ padding: 8 }}>
                                        暂无客服账号
                                    </div>
                                )}
                            </div>
                        )}
                        <button className="btn-cancel" onClick={() => setShowAssignModal(false)}>
                            关闭
                        </button>
                    </div>
                </div>
            )}

            {/* Image Lightbox */}
            {lightboxImage && (
                <div className="lightbox-overlay" onClick={() => setLightboxImage(null)}>
                    <div className="lightbox-content" onClick={e => e.stopPropagation()}>
                        <img src={lightboxImage} alt="Preview" />
                        <button className="lightbox-close" onClick={() => setLightboxImage(null)}>
                            <X size={24} />
                        </button>
                    </div>
                </div>
            )}

            {/* Submit Confirmation Modal */}
            {showSubmitConfirm && (
                <div className="modal-overlay" onClick={() => setShowSubmitConfirm(false)}>
                    <div className="modal-content confirm-modal" onClick={e => e.stopPropagation()}>
                        <h3>确认提交</h3>
                        <p>将当前问题类型和处理状态同步到工单系统？</p>
                        <div className="confirm-details">
                            <div><strong>问题类型：</strong>{getCategoryName(email?.category || null)}</div>
                            <div><strong>处理状态：</strong>{getStatusName(email?.handlingStatus || null)}</div>
                        </div>
                        <div className="modal-actions">
                            <button
                                className="btn-cancel"
                                onClick={() => setShowSubmitConfirm(false)}
                                disabled={submitLoading}
                            >
                                取消
                            </button>
                            <button
                                className="btn-confirm"
                                onClick={handleSubmitToTicket}
                                disabled={submitLoading}
                            >
                                {submitLoading ? <Loader size={14} className="spin" /> : <Check size={14} />}
                                {submitLoading ? '同步中...' : '确认提交'}
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}

function buildTranslationSegments(payload: unknown, originalText: string): TranslationSegment[] {
    if (Array.isArray(payload)) {
        return payload
            .map(item => ({
                original: typeof item.original === 'string' ? item.original : '',
                translated: typeof item.translated === 'string' ? item.translated : ''
            }))
            .filter(item => item.original || item.translated);
    }

    if (typeof payload === 'string') {
        return [
            {
                original: originalText,
                translated: payload
            }
        ];
    }

    return [
        {
            original: originalText,
            translated: ''
        }
    ];
}

function stripHtml(value: string): string {
    return value
        // Preserve common line breaks and block boundaries.
        .replace(/<\s*br\s*\/?\s*>/gi, '\n')
        .replace(/<\/\s*(p|div|h[1-6]|tr|table|section|article)\s*>/gi, '\n\n')
        .replace(/<\/\s*(li)\s*>/gi, '\n')
        .replace(/<\s*li[^>]*>/gi, '- ')
        // Remove remaining tags.
        .replace(/<[^>]+>/g, ' ')
        // Decode a few common entities (keep minimal to avoid over-processing).
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        // Normalize whitespace.
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();
}
