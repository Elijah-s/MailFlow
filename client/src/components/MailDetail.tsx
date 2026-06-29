import { useEffect, useMemo, useRef, useState } from 'react';
import DOMPurify from 'dompurify';
import { getLatestIncomingEmail, extractLatestVisibleBody, stripQuoteFromHtmlKeepMarkup } from '../utils/threadUtils';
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
    ChevronRight,
    X,
    Check,
    CheckCheck,
    FileText,
    Bot,
    Image as ImageIcon,
    Download,
    FileArchive
} from 'lucide-react';
import type { Email, Agent, SenderNoteResponse } from '../api/client';
import { api } from '../api/client';
import RichReplyEditor from './RichReplyEditor';
import ForwardEditor from './ForwardEditor';
import ThreadHistory from './ThreadHistory';
import CategorySelector from './CategorySelector';
import StatusSelector from './StatusSelector';
import SubjectPreviewTooltip from './SubjectPreviewTooltip';
import { getRecipientDisplayState } from '../utils/recipientDisplayState';
import { normalizeEmailAddressForCopy } from '../utils/emailAddress';
import { canManageReplyFaq, canTriggerAutoReply, canUseReplyFaq } from '../utils/replyFaqPermissions';
import './MailDetail.css';

interface MailDetailProps {
    emailId: string | null;
    onClose: () => void;
    onUpdate?: () => void;
    onReply?: (email: Email) => void; // Lifted reply editor trigger
    onNavigateEmail?: (emailId: string) => void;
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

interface TranslationJobPollResponse {
    status?: string;
    attempts?: number;
    maxAttempts?: number;
    nextRunAt?: string | null;
    error?: string | null;
    translation?: unknown;
    sourceText?: string | null;
}

function getTranslationJobStatusText(job: TranslationJobPollResponse): string {
    const status = String(job.status || '');
    if (status === 'queued') return '排队中...';
    if (status === 'running') return '翻译中...';
    if (status === 'retrying') {
        const attempts = Number.isFinite(Number(job.attempts)) ? Number(job.attempts) : 0;
        const maxAttempts = Number.isFinite(Number(job.maxAttempts)) ? Number(job.maxAttempts) : 0;
        const nextAttempt = maxAttempts > 0 ? Math.min(attempts + 1, maxAttempts) : attempts + 1;
        return maxAttempts > 0
            ? `上游超时，等待第 ${nextAttempt}/${maxAttempts} 次重试`
            : '上游超时，等待重试';
    }
    return '翻译中...';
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

export default function MailDetail({ emailId, onClose, onUpdate, onReply, onNavigateEmail }: MailDetailProps) {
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
    const canGenerateAIDraft = canTriggerAutoReply(currentUser);
    const canUseReplyFaqInEditor = canUseReplyFaq(currentUser);
    const canManageReplyFaqInEditor = canManageReplyFaq(currentUser);

    const [email, setEmail] = useState<Email | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [translationSegments, setTranslationSegments] = useState<TranslationSegment[] | null>(null);
    const [translatedSubject, setTranslatedSubject] = useState<string | null>(null);
    const [translationLoading, setTranslationLoading] = useState(false);
    const [translationError, setTranslationError] = useState<string | null>(null);
    const [translationStatusMessage, setTranslationStatusMessage] = useState<string | null>(null);
    const [attachmentFetchLoading, setAttachmentFetchLoading] = useState(false);
    const [attachmentFetchError, setAttachmentFetchError] = useState<string | null>(null);
    const [visibleSourceBody, setVisibleSourceBody] = useState<string | null>(null);
    const [visibleHtmlBody, setVisibleHtmlBody] = useState<string | null>(null);
    const [threadCount, setThreadCount] = useState(0);
    const [showTranslation, setShowTranslation] = useState(false);
    const [showReplyEditor, setShowReplyEditor] = useState(false);
    const [showForwardEditor, setShowForwardEditor] = useState(false);
    const [showAssignModal, setShowAssignModal] = useState(false);
    const [agents, setAgents] = useState<Agent[]>([]);
    const [assignLoading, setAssignLoading] = useState(false);
    const [agentsLoaded, setAgentsLoaded] = useState(false);
    const [assignError, setAssignError] = useState<string | null>(null);
    const [showMoreMenu, setShowMoreMenu] = useState(false);
    const [lightboxImage, setLightboxImage] = useState<string | null>(null);
    const [showSubmitConfirm, setShowSubmitConfirm] = useState(false);
    const [submitLoading, setSubmitLoading] = useState(false);
    const [actionLoading, setActionLoading] = useState<null | 'spam' | 'duplicate' | 'move' | 'submit'>(null);
    const [actionFeedback, setActionFeedback] = useState<null | { type: 'success' | 'info' | 'error'; message: string }>(null);
    const [draftGenerating, setDraftGenerating] = useState(false);
    const [editingNotes, setEditingNotes] = useState(false);
    const [notesInput, setNotesInput] = useState('');
    const [notesSaving, setNotesSaving] = useState(false);
    const [senderNoteData, setSenderNoteData] = useState<SenderNoteResponse | null>(null);
    const [senderNoteLoading, setSenderNoteLoading] = useState(false);
    const [senderNoteError, setSenderNoteError] = useState<string | null>(null);
    const [categories, setCategories] = useState<Category[]>([]);
    const [sameSenderEmails, setSameSenderEmails] = useState<Array<{ id: number; subject: string; receivedAt: string; handlingStatus: string | null; isReplied: boolean }>>([]);
    const [sameSenderPopoverOpen, setSameSenderPopoverOpen] = useState(false);
    const sameSenderBtnRef = useRef<HTMLButtonElement | null>(null);
    const sameSenderPopoverRef = useRef<HTMLDivElement | null>(null);
    const terminalReplyStatuses = useMemo(() => new Set(['replied_closed', 'replied_followup', 'on_hold']), []);
    const moreMenuRef = useRef<HTMLDivElement | null>(null);
    const notesPopoverRef = useRef<HTMLDivElement | null>(null);
    const notesBtnRef = useRef<HTMLButtonElement | null>(null);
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
        if (!actionFeedback) return;
        const timer = window.setTimeout(() => setActionFeedback(null), 2600);
        return () => window.clearTimeout(timer);
    }, [actionFeedback]);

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
        setTranslatedSubject(null);
        setTranslationError(null);
        setShowTranslation(false);
        setVisibleSourceBody(null);
        setVisibleHtmlBody(null);
        setThreadCount(0);
        setSenderNoteData(null);
        setSenderNoteError(null);
        setEditingNotes(false);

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
                            if (cacheData.cached) {
                                // 正文翻译缓存（可能为 null，仅标题有缓存时）
                                if (cacheData.translation) {
                                    const rawBody = data.body || (data.htmlBody ? stripHtml(data.htmlBody) : '') || '';
                                    const currentBody = stripHtml(rawBody).trim();
                                    const sourceText = typeof cacheData.sourceText === 'string' && cacheData.sourceText.trim()
                                        ? cacheData.sourceText
                                        : currentBody;
                                    const segments = buildTranslationSegments(cacheData.translation, sourceText);
                                    setTranslationSegments(segments);
                                    setShowTranslation(true);
                                }
                                if (cacheData.subjectTranslation) {
                                    const subjectTrans = typeof cacheData.subjectTranslation === 'string'
                                        ? cacheData.subjectTranslation
                                        : (Array.isArray(cacheData.subjectTranslation) && cacheData.subjectTranslation[0]?.translated)
                                            ? cacheData.subjectTranslation[0].translated
                                            : null;
                                    setTranslatedSubject(subjectTrans);
                                }
                                if (cacheData.translation || cacheData.subjectTranslation) {
                                    console.log('[MailDetail] Loaded translation from server cache');
                                    return;
                                }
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

    useEffect(() => {
        setSenderNoteData(null);
        setSenderNoteError(null);
        if (!email?.id) return;

        let cancelled = false;
        setSenderNoteLoading(true);
        api.getSenderNote(email.id)
            .then(data => {
                if (!cancelled) setSenderNoteData(data);
            })
            .catch(err => {
                console.error('Failed to load sender note:', err);
                if (!cancelled) setSenderNoteError(err instanceof Error ? err.message : '加载备注失败');
            })
            .finally(() => {
                if (!cancelled) setSenderNoteLoading(false);
            });

        return () => { cancelled = true; };
    }, [email?.id]);

    // Fetch thread and compute latest visible body (strip quoted history)
    useEffect(() => {
        if (!email?.id || email.direction === 'outgoing') {
            setThreadCount(0);
            return;
        }

        let cancelled = false;

        const computeVisibleBody = async () => {
            try {
                const thread = await api.getEmailThread(email.id);
                if (cancelled || !thread.results?.length) {
                    setThreadCount(0);
                    return;
                }
                setThreadCount(thread.results.length);

                const latestIncoming = getLatestIncomingEmail(thread.results, email.id);
                if (!latestIncoming) return;

                // Build plain-text bodies from emails that came BEFORE the current one,
                // sorted newest-first.  These are used as content fingerprints so we can
                // find exactly where the quoted history starts in the current email body.
                const currentDate = new Date(latestIncoming.receivedAt || 0).getTime();
                const previousTexts = thread.results
                    .filter(e => e.id !== latestIncoming.id)
                    .filter(e => new Date(e.receivedAt || 0).getTime() <= currentDate)
                    .sort((a, b) => {
                        const da = new Date(a.receivedAt || 0).getTime();
                        const db = new Date(b.receivedAt || 0).getTime();
                        return db - da; // newest-first
                    })
                    .map(e => {
                        // Prefer plain text; fall back to stripping the HTML
                        if (e.body) return e.body;
                        if (e.htmlBody && typeof document !== 'undefined') {
                            try {
                                const div = document.createElement('div');
                                div.innerHTML = e.htmlBody;
                                return div.textContent || '';
                            } catch { /* ignore */ }
                        }
                        return '';
                    })
                    .filter(t => t.trim().length > 20);

                // Strip quotes from HTML body (keeps markup for rendering)
                if (latestIncoming.htmlBody) {
                    const strippedHtml = stripQuoteFromHtmlKeepMarkup(latestIncoming.htmlBody, previousTexts);
                    // Only use stripped HTML if it has actual visible text (not just empty shell like <br> or <style>)
                    if (!cancelled && strippedHtml) {
                        const testDiv = document.createElement('div');
                        testDiv.innerHTML = strippedHtml;
                        const hasText = (testDiv.textContent || '').trim().length > 0;
                        if (hasText) {
                            const token = localStorage.getItem('token') || '';
                            const clean = DOMPurify.sanitize(strippedHtml);
                            const withTokens = injectTokenIntoUploadUrls(clean, token);
                            setVisibleHtmlBody(withTokens);
                        }
                    }
                }

                // Also extract plain text (for translation source)
                const extracted = extractLatestVisibleBody(latestIncoming, previousTexts);
                if (!cancelled && extracted && extracted.trim()) {
                    setVisibleSourceBody(extracted);
                }
            } catch {
                // Non-critical; fall back to raw body
            }
        };

        computeVisibleBody();
        return () => { cancelled = true; };
    }, [email?.id, email?.direction]);

    useEffect(() => {
        setSameSenderEmails([]);
        setSameSenderPopoverOpen(false);
        if (!email?.id || email.direction === 'outgoing') return;

        let cancelled = false;
        api.getSameSenderEmails(email.id)
            .then(data => {
                if (!cancelled) setSameSenderEmails(data.emails || []);
            })
            .catch(() => {});
        return () => { cancelled = true; };
    }, [email?.id, email?.direction]);

    const handleStatusChange = async (handlingStatus: string) => {
        if (!email) return;
        const targetEmailId = email.id;
        try {
            const nextStatus = handlingStatus as Email['handlingStatus'];
            await api.updateEmail(targetEmailId, { handlingStatus: nextStatus });
            setEmail(prev => prev && prev.id === targetEmailId
                ? { ...prev, handlingStatus: nextStatus }
                : prev);
        } catch (error) {
            console.error('Failed to update handling status:', error);
            setActionFeedback({ type: 'error', message: '处理状态保存失败，请重试' });
        }
    };

    const handleCategoryChange = async (category: string) => {
        if (!email) return;
        const targetEmailId = email.id;
        try {
            await api.updateEmail(targetEmailId, { category });
            setEmail(prev => prev && prev.id === targetEmailId
                ? { ...prev, category }
                : prev);
        } catch (error) {
            console.error('Failed to update category:', error);
            setActionFeedback({ type: 'error', message: '问题类型保存失败，请重试' });
        }
    };

    const copyEmailToClipboard = async (value: string, label: string) => {
        const emailValue = value.trim();
        if (!emailValue) return;

        try {
            await navigator.clipboard.writeText(emailValue);
            setActionFeedback({ type: 'success', message: `已复制${label}邮箱` });
        } catch (error) {
            console.error('Failed to copy email:', error);
            setActionFeedback({ type: 'error', message: '复制邮箱失败' });
        }
    };

    // Submit email category and status to ticket system
    const handleSubmitToTicket = async () => {
        if (!email) return;
        if (!email.category || !email.handlingStatus) {
            setShowSubmitConfirm(false);
            setActionFeedback({
                type: 'error',
                message: !email.category && !email.handlingStatus
                    ? '请先选择问题类型和处理状态'
                    : !email.category
                        ? '请先选择问题类型'
                        : '请先选择处理状态',
            });
            return;
        }
        setSubmitLoading(true);
        setActionLoading('submit');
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
            setActionFeedback({ type: 'success', message: '已成功同步到工单系统' });
            onUpdate?.();
        } catch (error) {
            console.error('Failed to sync to ticket:', error);
            setActionFeedback({ type: 'error', message: '同步失败，请重试' });
        } finally {
            setSubmitLoading(false);
            setActionLoading(null);
        }
    };

    const handleGenerateDraft = async () => {
        if (!email || email.hasDraft) return;
        setDraftGenerating(true);
        try {
            const result = await api.triggerAutoReplyV3(email.id);
            const draft = result.draft || result.approvalTask?.draftReply || null;
            setEmail({
                ...email,
                hasDraft: Boolean(draft || result.approvalTask),
                draftStatus: draft?.status || (result.approvalTask ? 'pending' : email.draftStatus),
                draftReplyId: draft?.id || result.approvalTask?.draftReplyId || email.draftReplyId,
                draftSubject: draft?.subject || email.draftSubject,
                draftError: null,
            });
            const triggerMessage = (() => {
                if (!result.skipped) {
                    return result.approvalTask
                        ? 'AutoReply v3 已生成审批任务，等待人工确认'
                        : 'AutoReply v3 已完成审计，未生成可发送草稿';
                }
                if (result.reason === 'active_approval_exists') return 'AutoReply v3 已存在待处理审批任务';
                if (result.reason === 'disabled') return 'AutoReply v3 当前未启用，未生成审批任务';
                if (result.reason === 'kill_switch') return 'AutoReply v3 已停机，未生成审批任务';
                if (result.reason === 'not_incoming') return '当前邮件不是来信，未触发 AutoReply v3';
                return `AutoReply v3 已跳过：${result.reason || '未生成审批任务'}`;
            })();
            setActionFeedback({ type: result.skipped && !result.approvalTask ? 'error' : 'success', message: triggerMessage });
            onUpdate?.();
        } catch (err) {
            console.error('Failed to trigger AutoReply v3:', err);
            setActionFeedback({ type: 'error', message: err instanceof Error ? err.message : 'AutoReply v3 触发失败' });
        } finally {
            setDraftGenerating(false);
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
        // Helper: return null if HTML has no visible text (empty shell or style-only).
        // Removes <style>/<script> before checking textContent so CSS code doesn't
        // count as visible content (e.g. "P {margin-top:0;margin-bottom:0;}").
        const hasVisibleText = (html: string) => {
            const div = document.createElement('div');
            div.innerHTML = html;
            div.querySelectorAll('style, script').forEach(el => el.remove());
            return Boolean(div.textContent?.trim());
        };

        // Prefer quote-stripped HTML from the latest incoming email
        if (visibleHtmlBody) {
            return hasVisibleText(visibleHtmlBody) ? visibleHtmlBody : null;
        }
        if (!email?.htmlBody) return null;
        const token = localStorage.getItem('token') || '';
        const clean = DOMPurify.sanitize(email.htmlBody);
        if (!hasVisibleText(clean)) return null;
        return injectTokenIntoUploadUrls(clean, token);
    }, [email?.htmlBody, visibleHtmlBody]);

    const plainBody = useMemo(() => {
        if (visibleSourceBody) return visibleSourceBody;
        let raw = '';
        if (email?.body) raw = email.body;
        else if (email?.htmlBody) raw = stripHtml(email.htmlBody);
        // Return empty string for whitespace-only bodies so the placeholder can kick in
        return raw.trim();
    }, [email, visibleSourceBody]);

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

        // 翻译始终使用原始邮件正文，不受可见内容提取影响
        const rawBody = (email.body || stripHtml(email.htmlBody || '')).trim();

        if (!rawBody) {
            setTranslationError('当前邮件没有可翻译的正文内容');
            return;
        }

        const isLocalPreview = ['localhost', '127.0.0.1'].includes(window.location.hostname);
        if (isLocalPreview) {
            const sourceText = rawBody;
            const localSegments = buildPreviewTranslationSegments(sourceText);
            const localSubject = translatePreviewText(email.subject || '');
            setTranslationSegments(localSegments);
            setTranslatedSubject(localSubject || null);
            setTranslationError(null);
            setTranslationStatusMessage(null);
            setShowTranslation(true);
            try {
                localStorage.setItem(`translation_${email.id}`, JSON.stringify({
                    segments: localSegments,
                    translatedSubject: localSubject,
                    plainBody: sourceText,
                    timestamp: Date.now()
                }));
            } catch {
                // ignore local preview cache errors
            }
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
            setTranslationStatusMessage('创建翻译任务...');

            const token = localStorage.getItem('token');

            const jobStorageKey = `translation_job_${email.id}`;

            // 普通翻译可复用任务；手动重新翻译必须创建新的强制任务，避免卡在旧队列里。
            let jobId: number | null = null;
            if (!force) {
                try {
                    const existingJobId = localStorage.getItem(jobStorageKey);
                    if (existingJobId) {
                        const parsed = Number.parseInt(existingJobId, 10);
                        if (Number.isFinite(parsed) && parsed > 0) jobId = parsed;
                    }
                } catch {
                    // ignore storage errors
                }
            } else {
                try {
                    localStorage.removeItem(jobStorageKey);
                } catch {
                    // ignore storage errors
                }
            }

            if (!force && !jobId) {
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
                        try {
                            localStorage.removeItem(jobStorageKey);
                        } catch {
                            // ignore
                        }
                        throw new Error('翻译耗时较长，后台任务可能仍在继续；稍后重新打开或再次点击翻译可获取结果');
                    }

                    const jobResp = await fetch(`/api/translate/jobs/${jobId}?t=${Date.now()}`, {
                        headers: { 'Authorization': `Bearer ${token}` },
                        cache: 'no-store',
                    });

                    if (!jobResp.ok) {
                        const errBody = await jobResp.json().catch(() => ({}));
                        throw new Error(errBody.error || '获取翻译任务失败');
                    }

                    const job: TranslationJobPollResponse = await jobResp.json();
                    if (job.status === 'succeeded' && job.translation) {
                        const sourceText = typeof job.sourceText === 'string' && job.sourceText.trim()
                            ? job.sourceText
                            : rawBody;
                        translatedSegments = buildTranslationSegments(job.translation, sourceText);
                        setTranslationSegments(translatedSegments);
                        setTranslationStatusMessage(null);
                        try {
                            localStorage.removeItem(jobStorageKey);
                        } catch {
                            // ignore
                        }
                        return sourceText;
                    }

                    if (job.status === 'failed') {
                        setTranslationStatusMessage(null);
                        try {
                            localStorage.removeItem(jobStorageKey);
                        } catch {
                            // ignore
                        }
                        throw new Error(job.error || '翻译失败');
                    }

                    setTranslationStatusMessage(getTranslationJobStatusText(job));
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
                    plainBody: sourceText || rawBody,
                    timestamp: Date.now()
                }));
            } catch (e) {
                console.error('Failed to save translation cache:', e);
            }
        } catch (err) {
            console.error('Translate error:', err);
            setTranslationStatusMessage(null);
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

    const recipientDisplayState = useMemo(() => {
        if (!email) return null;
        return getRecipientDisplayState({
            direction: email.direction,
            to: email.to,
            cc: email.cc,
            bcc: email.bcc,
            recipientInfoIncomplete: email.recipientInfoIncomplete,
            recipientInfoReason: email.recipientInfoReason,
            accountEmail: email.MailAccount?.email || null,
        });
    }, [email]);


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
        const targetEmailId = email.id;
        const target = email.folder === 'INBOX' ? '垃圾邮件' : 'INBOX';
        try {
            setActionLoading('move');
            await api.updateEmail(targetEmailId, { folder: target });
            setEmail(prev => prev && prev.id === targetEmailId
                ? { ...prev, folder: target }
                : prev);
            setActionFeedback({
                type: 'success',
                message: target === '垃圾邮件' ? '已移动到垃圾邮件' : '已移动到收件箱',
            });
            onUpdate?.();
        } catch (err) {
            console.error('Failed to move email:', err);
            setError(err instanceof Error ? err.message : '移动失败');
            setActionFeedback({ type: 'error', message: err instanceof Error ? err.message : '移动失败' });
        } finally {
            setActionLoading(null);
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
        const targetEmailId = email.id;

        if (quickCloseType === 'duplicate') {
            if (!email.category || email.category === 'duplicate' || email.category === 'spam') {
                setActionFeedback({ type: 'error', message: '重复邮件请先选择真实问题类型' });
                return;
            }
            if (email.handlingStatus !== 'replied_closed') {
                setActionFeedback({ type: 'error', message: '重复邮件请先选择处理状态“回复-完结”' });
                return;
            }
        }

        try {
            setActionLoading(quickCloseType);
            setShowMoreMenu(false);
            const reason = quickCloseType === 'spam' ? 'no_reply' : 'duplicate';
            const result = await api.closeEmail(targetEmailId, {
                reason,
                category: quickCloseType === 'spam' ? 'spam' : email.category!,
                ...(quickCloseType === 'duplicate' && { handlingStatus: 'replied_closed' as const }),
            });
            const handlingStatus = quickCloseType === 'spam' ? 'on_hold' : 'replied_closed';
            setEmail(prev => prev && prev.id === targetEmailId
                ? {
                    ...result.email,
                    isReplied: true,
                    handlingStatus,
                    ...(quickCloseType === 'spam' ? { folder: result.email?.folder || '垃圾邮件' } : {}),
                }
                : prev);
            setActionFeedback({
                type: 'success',
                message: quickCloseType === 'spam'
                    ? '已标记为垃圾邮件，并自动填充问题类型与处理状态'
                    : '已按重复邮件完成结案，并保留当前问题类型',
            });
            onUpdate?.();
        } catch (err) {
            console.error('Quick close failed:', err);
            setActionFeedback({ type: 'error', message: err instanceof Error ? err.message : '快速结案失败' });
        } finally {
            setActionLoading(null);
        }
    };

    // Notes editing handlers
    const handleStartEditNotes = () => {
        if (senderNoteLoading) return;
        setNotesInput(senderNoteData?.senderNote?.note || '');
        setEditingNotes(true);
    };

    const handleSaveNotes = async () => {
        if (!email || senderNoteLoading || senderNoteDisabled) return;
        try {
            setNotesSaving(true);
            const result = await api.saveSenderNote(email.id, notesInput);
            setSenderNoteData(result.data);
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
        setNotesInput(senderNoteData?.senderNote?.note || '');
    };

    const handleOpenSubmitConfirm = () => {
        if (!email) return;
        if (!email.category || !email.handlingStatus) {
            setActionFeedback({
                type: 'error',
                message: !email.category && !email.handlingStatus
                    ? '请先选择问题类型和处理状态'
                    : !email.category
                        ? '请先选择问题类型'
                        : '请先选择处理状态',
            });
            return;
        }
        setShowSubmitConfirm(true);
    };

    const [notesPopoverFixed, setNotesPopoverFixed] = useState<{ top: number; left: number } | null>(null);

    // Close notes popover on outside click + compute fixed position
    useEffect(() => {
        if (!editingNotes) { setNotesPopoverFixed(null); return; }
        if (notesBtnRef.current) {
            const rect = notesBtnRef.current.getBoundingClientRect();
            // Align left edge of popover with left edge of button; clamp so it doesn't go off-screen
            const left = Math.min(rect.left, window.innerWidth - 268);
            setNotesPopoverFixed({ top: rect.bottom + 4, left });
        }
        const handler = (e: MouseEvent) => {
            if (
                notesPopoverRef.current && !notesPopoverRef.current.contains(e.target as Node) &&
                notesBtnRef.current && !notesBtnRef.current.contains(e.target as Node)
            ) {
                setEditingNotes(false);
                setNotesInput(senderNoteData?.senderNote?.note || '');
            }
        };
        document.addEventListener('mousedown', handler);
        return () => document.removeEventListener('mousedown', handler);
    }, [editingNotes, senderNoteData?.senderNote?.note]);

    useEffect(() => {
        if (!sameSenderPopoverOpen) return;
        const handler = (e: MouseEvent) => {
            if (
                sameSenderPopoverRef.current && !sameSenderPopoverRef.current.contains(e.target as Node) &&
                sameSenderBtnRef.current && !sameSenderBtnRef.current.contains(e.target as Node)
            ) {
                setSameSenderPopoverOpen(false);
            }
        };
        document.addEventListener('mousedown', handler);
        return () => document.removeEventListener('mousedown', handler);
    }, [sameSenderPopoverOpen]);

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
                    <div className="original-view-actions">
                        <button
                            className="btn-translate"
                            onClick={handleToggleTranslation}
                            disabled={translationLoading}
                        >
                            {translationLoading ? (
                                <><Loader size={13} className="spinning" />{translationStatusMessage || '翻译中...'}</>
                            ) : (translationButtonLabel)}
                        </button>
                        <button
                            className="btn-retranslate"
                            onClick={() => handleTranslate(true)}
                            disabled={translationLoading}
                            title="重新翻译"
                        >
                            <RefreshCw size={13} />
                        </button>
                    </div>
                    {visibleSourceBody && email?.body && visibleSourceBody !== email.body && threadCount > 1 && (
                        <div className="body-extracted-notice">
                            已提取最新可见内容，历史引用已移至下方往来记录
                        </div>
                    )}
                    {sanitizedHtml ? (
                        <div dangerouslySetInnerHTML={{ __html: sanitizedHtml }} />
                    ) : plainBody ? (
                        <pre>{plainBody}</pre>
                    ) : (
                        <div className="empty-body-subject-display">
                            <p className="empty-body-label">（此邮件无正文内容，以下为邮件标题）</p>
                            <p className="empty-body-subject-text">{email?.subject || ''}</p>
                        </div>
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
                        <div className="comparison-header-actions">
                            <button
                                className="btn-translate"
                                onClick={handleToggleTranslation}
                                disabled={translationLoading}
                            >
                                {translationLoading ? (
                                    <><Loader size={13} className="spinning" />{translationStatusMessage || '翻译中...'}</>
                                ) : (translationButtonLabel)}
                            </button>
                            <button
                                className="btn-retranslate"
                                onClick={() => handleTranslate(true)}
                                disabled={translationLoading}
                                title="重新翻译"
                            >
                                <RefreshCw size={13} />
                            </button>
                        </div>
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

    const latestHistoricalNote = senderNoteData?.historicalNotes?.[0] || null;
    const commonSenderNote = senderNoteData?.senderNote?.note?.trim() || '';
    const historicalPreview = latestHistoricalNote?.note?.trim() || '';
    const notesPreview = senderNoteLoading
        ? '备注加载中...'
        : commonSenderNote || historicalPreview || (senderNoteData?.disabledReason ? '备注不可用' : '点击添加备注');
    const notesHasContent = Boolean(commonSenderNote || historicalPreview);
    const senderNoteDisabled = Boolean(senderNoteData?.disabledReason);

    if (!emailId) {
        return (
            <div className="mail-detail">
                <div className="mail-detail-empty">
                    <div className="mail-detail-empty-panel">
                        <div className="mail-detail-empty-mark">
                            <Inbox size={20} />
                        </div>
                        <div>
                            <h2>等待选择邮件</h2>
                            <p>收件箱已就绪</p>
                        </div>
                        <div className="mail-detail-empty-rail">
                            <span><FileText size={14} /> 原文</span>
                            <span><Globe size={14} /> 翻译</span>
                            <span><Bot size={14} /> 草稿</span>
                        </div>
                    </div>
                </div>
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

    const senderEmail = (email.from || '').trim();
    const recipientEmail = (email.to || '').trim();
    const senderCopyValue = normalizeEmailAddressForCopy(senderEmail);
    const recipientCopyValue = recipientEmail.includes('@') ? recipientEmail : '';
    const senderDisplay = senderCopyValue || email.fromName || '未知发件人';
    const recipientDisplay = recipientEmail || '-';
    const visibleSameSenderEmails = sameSenderEmails.filter(item =>
        !item.isReplied && !terminalReplyStatuses.has(item.handlingStatus || '')
    );

    return (
        <div className="mail-detail">
            <header className="mail-detail-header">
                <div className="mail-detail-header-r1">
                <button className="btn-icon" title="返回列表" onClick={onClose}>
                    <ArrowLeft size={18} />
                </button>

                <div className="mail-detail-titlebar">
                    <SubjectPreviewTooltip
                        className="mail-detail-title"
                        text={translatedSubject ? translatedSubject : email.subject || '(无主题)'}
                    >
                        {translatedSubject ? translatedSubject : email.subject || '(无主题)'}
                    </SubjectPreviewTooltip>
                    {translatedSubject && (
                        <SubjectPreviewTooltip className="mail-detail-subtitle" text={email.subject || '(无主题)'}>
                            原文: {email.subject}
                        </SubjectPreviewTooltip>
                    )}
                </div>

                {/* Status & Category Selectors */}
                {email && (
                    <CategorySelector
                        key={`category-${email.id}`}
                        value={email.category || null}
                        onChange={handleCategoryChange}
                        ticketId={email.id}
                    />
                )}
                {email && (
                    <StatusSelector
                        key={`status-${email.id}`}
                        value={email.handlingStatus || null}
                        onChange={handleStatusChange}
                    />
                )}
                {email && (
                    <button
                        className="btn-submit-status"
                        onClick={handleOpenSubmitConfirm}
                        disabled={actionLoading !== null}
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
                            disabled={actionLoading !== null}
                            title="垃圾邮件一键结案"
                        >
                            {actionLoading === 'spam' ? <Loader size={16} className="spinning" /> : <Trash2 size={16} />}
                            {actionLoading === 'spam' ? '处理中...' : '垃圾邮件'}
                        </button>
                        <button
                            className="btn-quick-close duplicate"
                            onClick={() => handleQuickClose('duplicate')}
                            disabled={actionLoading !== null}
                            title="重复邮件一键结案"
                        >
                            {actionLoading === 'duplicate' ? <Loader size={16} className="spinning" /> : <Check size={16} />}
                            {actionLoading === 'duplicate' ? '处理中...' : '重复邮件'}
                        </button>
                        <button
                            className="btn-move-folder"
                            onClick={handleMoveFolder}
                            disabled={actionLoading !== null}
                            title={email.folder === 'INBOX' ? '移动到垃圾邮件' : '移动到收件箱'}
                        >
                            {actionLoading === 'move' ? (
                                <>
                                    <Loader size={16} className="spinning" />
                                    处理中...
                                </>
                            ) : email.folder === 'INBOX' ? (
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
                    {canGenerateAIDraft && email.direction !== 'outgoing' && (
                        <button
                            className={`btn-draft-generate ${email.hasDraft ? 'has-draft' : ''}`}
                            title={email.hasDraft ? '已有待处理草稿或审批任务' : '触发 AutoReply v3 审批草稿'}
                            onClick={handleGenerateDraft}
                            disabled={draftGenerating || Boolean(email.hasDraft)}
                        >
                            {draftGenerating ? <Loader size={16} className="spinning" /> : <Bot size={16} />}
                            {email.hasDraft ? '已有任务' : 'AutoReply v3'}
                        </button>
                    )}
                </div>
                </div>

                <div className="mail-detail-header-r2">
                    <button
                        type="button"
                        className="meta-chip meta-chip-copyable"
                        onClick={() => copyEmailToClipboard(senderCopyValue, '发件人')}
                        disabled={!senderCopyValue}
                        title={senderCopyValue ? `点击复制发件人邮箱：${senderCopyValue}` : senderDisplay}
                    >
                        <span className="meta-chip-label">发件人</span>
                        <strong>{senderDisplay}</strong>
                    </button>
                    <button
                        type="button"
                        className="meta-chip meta-chip-copyable"
                        onClick={() => copyEmailToClipboard(recipientCopyValue, '收件人')}
                        disabled={!recipientCopyValue}
                        title={recipientCopyValue ? `点击复制收件人邮箱：${recipientCopyValue}` : recipientDisplay}
                    >
                        <span className="meta-chip-label">收件人</span>
                        <span>{recipientDisplay}</span>
                    </button>
                    <div className="meta-chip">
                        <span className="meta-chip-label">时间</span>
                        <span>{new Date(email.receivedAt).toLocaleString('zh-CN')}</span>
                    </div>
                    <div className="meta-chip">
                        <span className="meta-chip-label">客服</span>
                        <strong>{email.assignee?.displayName || '未指派'}</strong>
                    </div>
                    <div className="notes-meta-wrapper">
                        <button
                            ref={notesBtnRef}
                            className="meta-chip notes-meta-chip"
                            type="button"
                            onClick={handleStartEditNotes}
                            disabled={senderNoteLoading}
                            title={notesPreview}
                        >
                            <span className="meta-chip-label">备注</span>
                            <span className={`notes-inline${notesHasContent ? ' notes-has-content' : ''}`}>
                                {notesPreview}
                            </span>
                        </button>
                        {editingNotes && notesPopoverFixed && (
                            <div
                                className="notes-popover"
                                ref={notesPopoverRef}
                                style={{ position: 'fixed', top: notesPopoverFixed.top, left: notesPopoverFixed.left }}
                            >
                                <div className="notes-popover-title">
                                    <strong>发件人通用备注</strong>
                                    {senderNoteData?.customerEmail && <span>{senderNoteData.customerEmail}</span>}
                                </div>
                                {senderNoteError && (
                                    <div className="notes-popover-alert error">{senderNoteError}</div>
                                )}
                                {senderNoteDisabled && (
                                    <div className="notes-popover-alert">
                                        当前邮件无法解析客户邮箱，不能编辑发件人通用备注。
                                    </div>
                                )}
                                <textarea
                                    className="notes-input"
                                    value={notesInput}
                                    onChange={(e) => setNotesInput(e.target.value)}
                                    placeholder="填写发件人通用备注..."
                                    disabled={notesSaving || senderNoteLoading || senderNoteDisabled}
                                    autoFocus
                                    rows={4}
                                />
                                <div className="notes-history">
                                    <div className="notes-history-title">
                                        <span>历史单封邮件备注</span>
                                        <span>{senderNoteData?.historicalNotes?.length || 0}</span>
                                    </div>
                                    {senderNoteData?.historicalNotes?.length ? (
                                        <ul className="notes-history-list">
                                            {senderNoteData.historicalNotes.map(item => (
                                                <li key={item.emailId} className="notes-history-item">
                                                    <div className="notes-history-meta">
                                                        <span>{new Date(item.receivedAt).toLocaleString('zh-CN')}</span>
                                                        <span>{item.direction === 'outgoing' ? '发出' : '来信'}</span>
                                                        {item.isCurrentEmail && <span>当前邮件</span>}
                                                    </div>
                                                    <div className="notes-history-subject">{item.subject || '无标题'}</div>
                                                    <p>{item.note}</p>
                                                </li>
                                            ))}
                                        </ul>
                                    ) : (
                                        <div className="notes-history-empty">暂无历史单封备注</div>
                                    )}
                                    {senderNoteData?.hasMoreHistoricalNotes && (
                                        <div className="notes-history-more">还有更多历史备注未展开</div>
                                    )}
                                </div>
                                <div className="notes-popover-actions">
                                    <button
                                        className="btn-notes-cancel"
                                        onClick={handleCancelEditNotes}
                                        disabled={notesSaving}
                                    >
                                        取消
                                    </button>
                                    <button
                                        className="btn-notes-save"
                                        onClick={handleSaveNotes}
                                        disabled={notesSaving || senderNoteLoading || senderNoteDisabled}
                                    >
                                        {notesSaving ? '保存中...' : '保存'}
                                    </button>
                                </div>
                            </div>
                        )}
                    </div>
                    {visibleSameSenderEmails.length > 0 && (
                        <div className="same-sender-wrapper">
                            <button
                                ref={sameSenderBtnRef}
                                className="meta-chip same-sender-chip"
                                type="button"
                                onClick={() => setSameSenderPopoverOpen(v => !v)}
                                title="该用户24h内还有其他来信"
                            >
                                <span className="meta-chip-label">多封来信</span>
                                <strong className="same-sender-count">+{visibleSameSenderEmails.length}</strong>
                            </button>
                            {sameSenderPopoverOpen && (
                                <div className="same-sender-popover" ref={sameSenderPopoverRef}>
                                    <div className="same-sender-popover-title">同用户 24h 内未回复来信</div>
                                    <ul className="same-sender-list">
                                        {visibleSameSenderEmails.map(item => (
                                            <li key={item.id} className="same-sender-item">
                                                <button
                                                    type="button"
                                                    className="same-sender-link"
                                                    onClick={() => {
                                                        setSameSenderPopoverOpen(false);
                                                        onNavigateEmail?.(String(item.id));
                                                    }}
                                                >
                                                    <span className="same-sender-subject">{item.subject || '(无主题)'}</span>
                                                    <span className="same-sender-meta">
                                                        <span className="same-sender-time">{new Date(item.receivedAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
                                                        <span className="same-sender-status unreplied">未回复</span>
                                                    </span>
                                                </button>
                                            </li>
                                        ))}
                                    </ul>
                                </div>
                            )}
                        </div>
                    )}
                    <div className="detail-actions-r2" ref={moreMenuRef}>
                        <button
                            className="btn-reply-primary"
                            title="回复"
                            onClick={() => onReply ? onReply(email) : setShowReplyEditor(true)}
                        >
                            <Reply size={16} />
                            <span>回复</span>
                        </button>
                        <button
                            className="btn-icon btn-icon-lg"
                            title="转发"
                            onClick={() => setShowForwardEditor(true)}
                        >
                            <Share2 size={18} />
                        </button>
                        <button
                            className="btn-icon btn-icon-lg"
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
                </div>
            </header>

            {actionFeedback && (
                <div className={`mail-detail-action-feedback ${actionFeedback.type}`}>
                    {actionFeedback.type === 'error' ? <X size={15} /> : <CheckCheck size={15} />}
                    <span>{actionFeedback.message}</span>
                </div>
            )}

            {email.hasDraft && (
                <div className={`mail-detail-draft-banner ${email.draftStatus === 'error' ? 'error' : ''}`}>
                    <Bot size={15} />
                    <span>
                        {email.draftStatus === 'error'
                            ? `AutoReply v3 草稿生成失败：${email.draftError || '请在控制台重新触发'}`
                            : '已有 AutoReply v3 草稿或审批任务，需人工确认后发送'}
                    </span>
                </div>
            )}

            <div className="mail-detail-body">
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

                {recipientDisplayState?.showRecipientWarning && (
                    <div
                        style={{
                            marginBottom: 12,
                            padding: '10px 12px',
                            borderRadius: 8,
                            background: 'rgba(255, 193, 7, 0.12)',
                            border: '1px solid rgba(255, 193, 7, 0.35)',
                            color: 'var(--text-primary)',
                            fontSize: 13,
                            lineHeight: 1.5,
                        }}
                    >
                        {recipientDisplayState.recipientWarningMessage}
                    </div>
                )}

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
                    <div className="smart-view-content">
                        {renderSmartView()}
                    </div>
                </div>

                <ThreadHistory emailId={email.id} />
            </div>

            {showReplyEditor && (
                <RichReplyEditor
                    email={email}
                    canUseReplyFaq={canUseReplyFaqInEditor}
                    canManageReplyFaq={canManageReplyFaqInEditor}
                    onClose={() => setShowReplyEditor(false)}
                    onSent={() => {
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
                        <div className="confirm-modal-header">
                            <span className="confirm-modal-icon">
                                <Check size={18} />
                            </span>
                            <div className="confirm-modal-title-block">
                                <h3>确认提交</h3>
                                <p>同步当前问题类型和处理状态到工单系统</p>
                            </div>
                        </div>
                        <div className="confirm-details">
                            <div className="confirm-detail-row">
                                <strong>问题类型</strong>
                                <span>{getCategoryName(email?.category || null)}</span>
                            </div>
                            <div className="confirm-detail-row">
                                <strong>处理状态</strong>
                                <span>{getStatusName(email?.handlingStatus || null)}</span>
                            </div>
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
                                {submitLoading ? <Loader size={14} className="spinning" /> : <Check size={14} />}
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

function buildPreviewTranslationSegments(originalText: string): TranslationSegment[] {
    const paragraphs = originalText
        .replace(/\r\n/g, '\n')
        .split(/\n{2,}/)
        .map(item => item
            .split('\n')
            .map(line => line.trim())
            .filter(Boolean)
            .join(' ')
            .trim())
        .filter(Boolean)
        .slice(0, 24);

    if (paragraphs.length === 0) {
        return [{ original: originalText, translated: '暂无可翻译内容' }];
    }

    return paragraphs.map(paragraph => ({
        original: paragraph,
        translated: translatePreviewText(paragraph),
    }));
}

function translatePreviewText(text: string): string {
    const source = text.trim();
    if (!source) return '';
    const normalizedSource = source.replace(/^>+\s*/, '').trim();
    const lower = normalizedSource.toLowerCase();
    const exactDictionary: Record<string, string> = {
        'thank you': '谢谢。',
        'nancy': 'Nancy',
        'hi nancy,': '您好 Nancy，',
        'best regards,': '此致，',
        'the support team': '支持团队',
    };

    if (exactDictionary[lower]) return exactDictionary[lower];
    if (lower.includes("can't add my email")) return '回复：无法添加我的邮箱';
    if (lower.includes('i just tried linking my email') && lower.includes('email already in use')) {
        return '我刚刚尝试绑定我的邮箱，但系统仍然不允许绑定，一直提示“邮箱已被使用”。';
    }
    if (lower.includes('we checked the account associated with') && lower.includes('previously been deleted')) {
        return '我们检查了与该邮箱关联的账号，发现它此前已被删除。我们现在已经为您恢复。';
    }
    if (lower.includes('please try linking') || lower.includes('unable to bind it')) {
        return '请再次尝试绑定该邮箱。如果仍然无法绑定，请告诉我们，我们会继续协助您完成绑定。';
    }
    if (lower.includes('the email that the app created for me') || lower.includes('temporary account')) {
        return '应用为我创建的邮箱显示了这个信息（见附件）。在原账号被删除前，系统会提示该邮箱已被使用，我无法把它绑定到应用创建的临时账号。';
    }
    if (lower.includes('thank you for contacting us')) {
        return '感谢您联系我们。';
    }
    if (lower.includes('subscription status') && lower.includes('active monthly subscription')) {
        return '根据您提供的信息，我们检查了订阅状态，发现该邮箱下有一个有效的月度订阅。';
    }
    if (lower.includes('please try logging in with that email account')) {
        return '请尝试使用该邮箱账号登录。';
    }
    if (lower.includes('on thu') || lower.includes('on wed') || lower.includes('wrote:')) {
        return normalizedSource
            .replace(/^On/i, '在')
            .replace(/wrote:$/i, '写道：');
    }

    if (!/[a-z]/i.test(normalizedSource)) return normalizedSource;
    return normalizedSource;
}

function stripHtml(value: string): string {
    return value
        // Remove style and script blocks entirely (content is not visible text)
        .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
        .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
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
