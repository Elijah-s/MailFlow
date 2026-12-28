import { useCallback, useEffect, useMemo, useRef, useState, lazy, Suspense } from 'react';
import { BookOpen } from 'lucide-react';
import type { Email, MailAccount, SenderNoteResponse } from '../api/client';
import { api } from '../api/client';
import { getCachedCategories } from '../api/categoriesCache';
import { knowledgeBusinessLine } from '../utils/knowledgeReply';
import { hasKnowledgeChatPermission, hasReplySuggestionPermission } from '../auth/authorization';
import KnowledgePanel from './KnowledgePanel';
import EditorLoading from './EditorLoading';
import ReplySuggestionCard, { type ReplySuggestionAvailability } from './ReplySuggestionCard';
import KnowledgeFloating from './KnowledgeFloating';
import ThreadHistory from './ThreadHistory';
import AssignmentDialog from './AssignmentDialog';
import { getRecipientDisplayState } from '../utils/recipientDisplayState';
import { normalizeEmailAddressForCopy } from '../utils/emailAddress';
import { fetchTranslationCacheResult } from '../utils/translationLocalCache';
import { canManageReplyFaq, canUseReplyFaq } from '../utils/replyFaqPermissions';
import { hasNavigableImageAnchor, hasUserPermission, isAbortError } from './mailDetail/helpers';
import { MailDetailActionFeedback } from './mailDetail/MailDetailActionFeedback';
import { MailDetailAttachmentCard } from './mailDetail/MailDetailAttachmentCard';
import { MailDetailAttachments } from './mailDetail/MailDetailAttachments';
import { MailDetailBodyAlerts } from './mailDetail/MailDetailBodyAlerts';
import { MailDetailHeader } from './mailDetail/MailDetailHeader';
import { MailDetailNotesPopover } from './mailDetail/MailDetailNotesPopover';
import { MailDetailLightbox, SubmitConfirmModal } from './mailDetail/MailDetailOverlays';
import { MailDetailSmartView } from './mailDetail/MailDetailSmartView';
import { MailDetailError, MailDetailLoading, MailDetailNoSelection, MailDetailNotFound } from './mailDetail/MailDetailStateView';
import type { Category, MailDetailProps, SameSenderEmail } from './mailDetail/types';
import { useMailBodyAndAttachments } from './mailDetail/useMailBodyAndAttachments';
import {
    enqueueSenderNoteSave, useMailDetailActions, waitForPendingEmailMutations, waitForPendingSenderNoteSaves,
} from './mailDetail/useMailDetailActions';
import { useMailTranslation } from './mailDetail/useMailTranslation';
import './MailDetail.css';

const RichReplyEditor = lazy(() => import('./RichReplyEditor'));
const ForwardEditor = lazy(() => import('./ForwardEditor'));

export default function MailDetail({ emailId, onClose, onUpdate, onEmailPatched, onReply, onNavigateEmail, user, onOpenKnowledge, onCurrentKnowledgeEmail, onBeforeInsertSuggestion, onInsertSuggestion }: MailDetailProps) {
    const currentUser = user ?? null;
    const canAssign = hasUserPermission(currentUser, 'email:assign') && hasUserPermission(currentUser, 'personnel:view');
    const canUseAiAssist = hasUserPermission(currentUser, 'ai:assist:use');
    const canUseReplyFaqInEditor = canUseReplyFaq(currentUser);
    const canManageReplyFaqInEditor = canManageReplyFaq(currentUser);

    const [email, setEmail] = useState<Email | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const activeEmailIdRef = useRef<number | null>(emailId ? Number(emailId) : null);

    const [showReplyEditor, setShowReplyEditor] = useState(false);
    const [localReplyEmail, setLocalReplyEmail] = useState<Email | null>(null);
    const [knowledgeOpen, setKnowledgeOpen] = useState(false);
    const [knowledgeCollapsed, setKnowledgeCollapsed] = useState(false);
    const [accounts, setAccounts] = useState<MailAccount[]>([]);
    useEffect(() => {
        if (knowledgeOpen && !onOpenKnowledge) api.getAccounts().then(setAccounts).catch(() => setAccounts([]));
    }, [knowledgeOpen, onOpenKnowledge]);
    const [insertHost, setInsertHost] = useState<((text: string) => void) | null>(null);
    const pendingInsert = useRef<string | null>(null);
    const [localSuggestion, setLocalSuggestion] = useState<{ emailId: number; id: string } | null>(null);
    // Keyed by email id so switching emails hides the card again without an effect.
    const [suggestionShownFor, setSuggestionShownFor] = useState<number | null>(null);
    const [suggestionAvailability, setSuggestionAvailability] = useState<{ emailId: number; state: ReplySuggestionAvailability } | null>(null);
    const suggestionEmailId = email?.id;
    const handleSuggestionAvailability = useCallback((state: ReplySuggestionAvailability) => {
        if (suggestionEmailId !== undefined) setSuggestionAvailability({ emailId: suggestionEmailId, state });
    }, [suggestionEmailId]);
    const canUseKnowledge = hasKnowledgeChatPermission(currentUser);
    const canUseReplySuggestions = hasReplySuggestionPermission(currentUser);
    const knowledgeEmail = email && String(email.id) === emailId ? email : null;

    const [showForwardEditor, setShowForwardEditor] = useState(false);
    const [lightboxImage, setLightboxImage] = useState<string | null>(null);
    const [editingNotes, setEditingNotes] = useState(false);
    const [notesInput, setNotesInput] = useState('');
    const [notesSaving, setNotesSaving] = useState(false);
    const [senderNoteData, setSenderNoteData] = useState<SenderNoteResponse | null>(null);
    const [senderNoteLoading, setSenderNoteLoading] = useState(false);
    const [senderNoteError, setSenderNoteError] = useState<string | null>(null);
    const [categories, setCategories] = useState<Category[]>([]);
    const [sameSenderEmails, setSameSenderEmails] = useState<SameSenderEmail[]>([]);
    const [sameSenderPopoverOpen, setSameSenderPopoverOpen] = useState(false);
    const sameSenderBtnRef = useRef<HTMLButtonElement | null>(null);
    const sameSenderPopoverRef = useRef<HTMLDivElement | null>(null);
    const terminalReplyStatuses = useMemo(() => new Set(['replied_closed', 'replied_followup', 'on_hold']), []);
    const notesPopoverRef = useRef<HTMLDivElement | null>(null);
    const notesBtnRef = useRef<HTMLButtonElement | null>(null);
    const [notesPopoverFixed, setNotesPopoverFixed] = useState<{ top: number; left: number } | null>(null);

    const {
        translationSegments,
        translatedSubject,
        translationLoading,
        translationError,
        translationStatusMessage,
        showTranslation,
        translationButtonLabel,
        resetTranslation,
        applyTranslationCache,
        handleTranslate,
        handleToggleTranslation,
    } = useMailTranslation({ email, activeEmailIdRef });

    const {
        visibleSourceBody,
        uploadAccessTokens,
        remoteImageToken,
        remoteImageError,
        inlineImageToken,
        inlineImageError,
        retryRemoteImages,
        inlineImageCount,
        threadCount,
        threadState,
        retryThread,
        bilingualLinkContext,
        sanitizedHtml,
        plainBody,
        attachmentList,
        attachmentsNeedsFetch,
        attachmentFetchLoading,
        attachmentFetchError,
        handleFetchAttachments,
        resetBodyAndThread,
    } = useMailBodyAndAttachments({ email, setEmail });

    const {
        showAssignModal,
        setShowAssignModal,
        agents,
        assignLoading,
        assignError,
        assignmentAction,
        showMoreMenu,
        setShowMoreMenu,
        moreMenuRef,
        showSubmitConfirm,
        setShowSubmitConfirm,
        submitLoading,
        actionLoading,
        actionFeedback,
        setActionFeedback,
        getCategoryName,
        getStatusName,
        handleStatusChange,
        handleCategoryChange,
        copyEmailToClipboard,
        handleSubmitToTicket,
        handleOpenSubmitConfirm,
        handleMarkRead,
        handleMoveFolder,
        handleMarkAllRead,
        handleQuickClose,
        handleAssign,
        handleUnassign,
        beginAction,
    } = useMailDetailActions({ emailId, email, setEmail, categories, onUpdate, onEmailPatched });

    const openLocalReply = (target: Email) => {
        if (localReplyEmail && localReplyEmail.id !== target.id) {
            setActionFeedback({ type: 'error', message: `邮件 ${localReplyEmail.id} 的草稿仍在编辑，未打开邮件 ${target.id} 的新回复。` });
            return;
        }
        setLocalReplyEmail(previous => previous || target);
        setShowReplyEditor(true);
    };
    const registerInsertHost = useCallback((host: ((text: string) => void) | null) => setInsertHost(() => host), []);
    useEffect(() => {
        if (insertHost && pendingInsert.current !== null) {
            const text = pendingInsert.current;
            pendingInsert.current = null;
            insertHost(text);
        }
    }, [insertHost]);
    const insertIntoReply = (target: Email, text: string) => {
        if (localReplyEmail && localReplyEmail.id !== target.id) { openLocalReply(target); return false; }
        if (insertHost) {
            insertHost(text);
        } else {
            pendingInsert.current = text;
            openLocalReply(target);
        }
        return true;
    };
    useEffect(() => { onCurrentKnowledgeEmail?.(email && String(email.id) === emailId ? email : null); }, [email, emailId, onCurrentKnowledgeEmail]);
    const localKnowledgePanel = !onOpenKnowledge && knowledgeEmail && knowledgeOpen && !knowledgeCollapsed && canUseKnowledge ? (
        <KnowledgePanel
            email={knowledgeEmail}
            businessLine={knowledgeBusinessLine(accounts, knowledgeEmail.accountId)}
            onClose={() => setKnowledgeOpen(false)}
            onCollapse={() => setKnowledgeCollapsed(true)}
            onInsert={text => insertIntoReply(knowledgeEmail, text)}
        />
    ) : null;

    useEffect(() => {
        let cancelled = false;
        getCachedCategories()
            .then(data => {
                if (!cancelled) {
                    setCategories(data);
                }
            })
            .catch(err => {
                if (!cancelled) {
                    console.error('Failed to load categories:', err);
                }
            });
        return () => {
            cancelled = true;
        };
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
        resetTranslation();

        const numericEmailId = emailId ? Number(emailId) : null;
        activeEmailIdRef.current = numericEmailId;

        setEmail(null);
        setError(null);
        resetBodyAndThread();
        setSenderNoteData(null);
        setSenderNoteError(null);
        setSenderNoteLoading(false);
        setEditingNotes(false);
        setNotesSaving(false);
        setNotesInput('');

        if (!emailId || !numericEmailId || !Number.isFinite(numericEmailId)) return;

        const controller = new AbortController();
        const { signal } = controller;
        setLoading(true);
        setSenderNoteLoading(true);

        const token = localStorage.getItem('token');

        // Only the note read needs to wait for saves from other messages.
        const afterPendingWrites = async <T,>(read: () => Promise<T>, includeNotes = false) => {
            while (true) {
                const pending = waitForPendingEmailMutations(numericEmailId) || (includeNotes && waitForPendingSenderNoteSaves());
                if (!pending) return read();
                await pending;
                signal.throwIfAborted();
            }
        };
        const emailPromise = afterPendingWrites(() => api.getEmail(numericEmailId, { signal }));
        const senderNotePromise = afterPendingWrites(() => api.getSenderNote(numericEmailId, { signal }), true);
        const cachePromise = fetchTranslationCacheResult(emailId, token, signal);

        senderNotePromise
            .then(noteData => {
                if (!signal.aborted) setSenderNoteData(noteData);
            })
            .catch(err => {
                if (signal.aborted || isAbortError(err)) return;
                console.error('Failed to load sender note:', err);
                setSenderNoteError(err instanceof Error ? err.message : '加载备注失败');
            })
            .finally(() => {
                if (!signal.aborted) setSenderNoteLoading(false);
            });

        emailPromise
            .then(data => {
                if (signal.aborted) return;
                setEmail(data);
                if (data.isRead) onEmailPatched?.({ id: data.id, isRead: true });

                // Apply pre-fetched translation cache (or fall back to localStorage) without blocking email render
                void applyTranslationCache(data, emailId, cachePromise, signal);
            })
            .catch(err => {
                if (signal.aborted || isAbortError(err)) return;
                console.error('Failed to load email detail:', err);
                setError(err instanceof Error ? err.message : '加载邮件失败');
            })
            .finally(() => {
                if (!signal.aborted) {
                    setLoading(false);
                }
            });

        return () => {
            activeEmailIdRef.current = null;
            controller.abort();
        };
    }, [emailId, onEmailPatched, resetTranslation, applyTranslationCache, resetBodyAndThread]);

    useEffect(() => {
        setSameSenderEmails([]);
        setSameSenderPopoverOpen(false);
        if (!email?.id || email.direction === 'outgoing') return;

        const controller = new AbortController();
        api.getSameSenderEmails(email.id, { signal: controller.signal })
            .then(data => {
                if (!controller.signal.aborted) setSameSenderEmails(data.emails || []);
            })
            .catch(() => {});
        return () => { controller.abort(); };
    }, [email?.id, email?.direction]);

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

    const latestHistoricalNote = senderNoteData?.historicalNotes?.[0] || null;
    const commonSenderNote = senderNoteData?.senderNote?.note?.trim() || '';
    const historicalPreview = latestHistoricalNote?.note?.trim() || '';
    const notesPreview = senderNoteLoading
        ? '备注加载中...'
        : commonSenderNote || historicalPreview || (senderNoteData?.disabledReason ? '备注不可用' : '点击添加备注');
    const notesHasContent = Boolean(commonSenderNote || historicalPreview);
    const senderNoteDisabled = Boolean(senderNoteData?.disabledReason);

    // Notes editing handlers
    const handleStartEditNotes = () => {
        if (senderNoteLoading) return;
        setNotesInput(senderNoteData?.senderNote?.note || '');
        setEditingNotes(true);
    };

    const handleSaveNotes = async () => {
        if (!email || senderNoteLoading || senderNoteDisabled) return;
        const targetEmailId = email.id;
        const nextNote = notesInput;
        const action = beginAction('notes');
        try {
            setNotesSaving(true);
            await enqueueSenderNoteSave(async () => {
                const result = await api.saveSenderNote(targetEmailId, nextNote);
                action.refresh();
                if (activeEmailIdRef.current === targetEmailId) setSenderNoteData(result.data);
                if (action.current()) setEditingNotes(false);
            });
        } catch (err) {
            action.fail(err instanceof Error ? err.message : '保存备注失败');
        } finally {
            if (action.current()) setNotesSaving(false);
            action.finish();
        }
    };

    const handleCancelEditNotes = () => {
        setEditingNotes(false);
        setNotesInput(senderNoteData?.senderNote?.note || '');
    };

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

    const renderAttachment = (att: Email['attachments'][number], index: number) => (
        <MailDetailAttachmentCard
            key={`${att.filename}-${index}`}
            attachment={att}
            uploadAccessTokens={uploadAccessTokens}
        />
    );

    const localReplySurface = showReplyEditor && localReplyEmail ? (
        <Suspense fallback={<EditorLoading />}>
            <RichReplyEditor
                key="local-reply"
                email={localReplyEmail}
                canUseAiAssist={canUseAiAssist}
                canUseReplyFaq={canUseReplyFaqInEditor}
                canManageReplyFaq={canManageReplyFaqInEditor}
                canUseKnowledge={Boolean(canUseKnowledge)}
                knowledgePanel={localKnowledgePanel}
                knowledgeEmailId={localKnowledgePanel ? String(knowledgeEmail?.id) : undefined}
                onOpenKnowledge={() => { setKnowledgeOpen(true); setKnowledgeCollapsed(false); }}
                onInsertHost={registerInsertHost}
                replySuggestionId={localSuggestion && localSuggestion.emailId === localReplyEmail.id ? localSuggestion.id : undefined}
                onClose={() => { setShowReplyEditor(false); setLocalReplyEmail(null); setLocalSuggestion(null); }}
                onSent={() => { setShowReplyEditor(false); setLocalReplyEmail(null); setLocalSuggestion(null); }}
            />
        </Suspense>
    ) : null;

    const notesPopover = editingNotes && notesPopoverFixed ? (
        <MailDetailNotesPopover
            popoverRef={notesPopoverRef}
            position={notesPopoverFixed}
            senderNoteData={senderNoteData}
            senderNoteError={senderNoteError}
            senderNoteLoading={senderNoteLoading}
            senderNoteDisabled={senderNoteDisabled}
            notesInput={notesInput}
            notesSaving={notesSaving}
            onNotesInputChange={setNotesInput}
            onCancel={handleCancelEditNotes}
            onSave={handleSaveNotes}
        />
    ) : null;

    if (!emailId) {
        return <MailDetailNoSelection localReplySurface={localReplySurface} />;
    }

    if (loading) {
        return <MailDetailLoading localReplySurface={localReplySurface} />;
    }

    if (error) {
        return <MailDetailError localReplySurface={localReplySurface} error={error} />;
    }

    if (!email) {
        return <MailDetailNotFound localReplySurface={localReplySurface} />;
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
            <MailDetailHeader
                email={email}
                categories={categories}
                translatedSubject={translatedSubject}
                onClose={onClose}
                handleCategoryChange={handleCategoryChange}
                handleStatusChange={handleStatusChange}
                handleOpenSubmitConfirm={handleOpenSubmitConfirm}
                actionLoading={actionLoading}
                handleQuickClose={handleQuickClose}
                handleMoveFolder={handleMoveFolder}
                canAssign={canAssign}
                setShowAssignModal={setShowAssignModal}
                moreMenuRef={moreMenuRef}
                copyEmailToClipboard={copyEmailToClipboard}
                senderCopyValue={senderCopyValue}
                senderDisplay={senderDisplay}
                recipientCopyValue={recipientCopyValue}
                recipientDisplay={recipientDisplay}
                notesBtnRef={notesBtnRef}
                handleStartEditNotes={handleStartEditNotes}
                senderNoteLoading={senderNoteLoading}
                notesPreview={notesPreview}
                notesHasContent={notesHasContent}
                notesPopover={notesPopover}
                visibleSameSenderEmails={visibleSameSenderEmails}
                sameSenderBtnRef={sameSenderBtnRef}
                sameSenderPopoverOpen={sameSenderPopoverOpen}
                setSameSenderPopoverOpen={setSameSenderPopoverOpen}
                sameSenderPopoverRef={sameSenderPopoverRef}
                onNavigateEmail={onNavigateEmail}
                onReply={onReply}
                openLocalReply={openLocalReply}
                canUseKnowledge={canUseKnowledge}
                canUseReplySuggestions={canUseReplySuggestions}
                suggestionShownFor={suggestionShownFor}
                suggestionAvailability={suggestionAvailability}
                setSuggestionShownFor={setSuggestionShownFor}
                onOpenKnowledge={onOpenKnowledge}
                onShowLocalKnowledge={() => { setKnowledgeOpen(true); setKnowledgeCollapsed(false); }}
                setShowForwardEditor={setShowForwardEditor}
                showMoreMenu={showMoreMenu}
                setShowMoreMenu={setShowMoreMenu}
                handleMarkRead={handleMarkRead}
                handleMarkAllRead={handleMarkAllRead}
            />

            {actionFeedback && <MailDetailActionFeedback feedback={actionFeedback} />}

            <div className="mail-detail-body">
                <MailDetailBodyAlerts email={email} recipientDisplayState={recipientDisplayState} />

                {/* Opened from the 「AI 建议」 button and shown above the body, since merged multi-message bodies can be long. */}
                {canUseReplySuggestions && email.direction === 'incoming' && String(email.id) === emailId && (
                    <ReplySuggestionCard
                        key={email.id}
                        emailId={email.id}
                        visible={suggestionShownFor === email.id}
                        onClose={() => setSuggestionShownFor(null)}
                        onAvailability={handleSuggestionAvailability}
                        beforeInsert={() => {
                            if (String(email.id) !== emailId) return false;
                            if (onBeforeInsertSuggestion) return onBeforeInsertSuggestion(email);
                            if (localReplyEmail && localReplyEmail.id !== email.id) { openLocalReply(email); return false; }
                            return true;
                        }}
                        categoryLabel={name => categories.find(item => item.name === name)?.displayName || name}
                        onInsert={(text, suggestionId) => {
                            if (String(email.id) !== emailId) return false;
                            if (onInsertSuggestion) return onInsertSuggestion(email, text, suggestionId);
                            if (insertIntoReply(email, text)) { setLocalSuggestion({ emailId: email.id, id: suggestionId }); return true; }
                            return false;
                        }}
                        onNavigateEmail={onNavigateEmail ? target => onNavigateEmail(String(target)) : undefined}
                        onCloseDuplicate={() => void handleQuickClose('duplicate')}
                        onCloseNoReply={category => {
                            const action = beginAction('close');
                            void action.run(async () => {
                                const result = await api.closeEmail(email.id, { reason: 'no_reply', ...(category ? { category } : {}) });
                                action.apply(result.email);
                            })
                                .catch(() => action.fail('结案失败，请重试'))
                                .finally(action.finish);
                        }}
                        onOpenKnowledge={() => {
                            if (onOpenKnowledge) onOpenKnowledge(email);
                            else { setKnowledgeOpen(true); setKnowledgeCollapsed(false); }
                        }}
                    />
                )}

                {email.hasAttachment && (
                    <MailDetailAttachments
                        attachmentList={attachmentList}
                        attachmentsNeedsFetch={attachmentsNeedsFetch}
                        attachmentFetchError={attachmentFetchError}
                        attachmentFetchLoading={attachmentFetchLoading}
                        renderAttachment={renderAttachment}
                        onFetchAttachments={handleFetchAttachments}
                    />
                )}

                <div className="email-body-smart-view" onClick={handleImageClick}>
                    <div className="smart-view-content">
                        <MailDetailSmartView
                            email={email}
                            showTranslation={showTranslation}
                            translationLoading={translationLoading}
                            translationError={translationError}
                            translationSegments={translationSegments}
                            translationButtonLabel={translationButtonLabel}
                            translationStatusMessage={translationStatusMessage}
                            onToggleTranslation={handleToggleTranslation}
                            onTranslate={handleTranslate}
                            visibleSourceBody={visibleSourceBody}
                            threadCount={threadCount}
                            sanitizedHtml={sanitizedHtml}
                            plainBody={plainBody}
                            inlineImageCount={inlineImageCount}
                            remoteImageError={remoteImageError || inlineImageError}
                            onRetryImages={retryRemoteImages}
                            bilingualLinkContext={bilingualLinkContext}
                        />
                    </div>
                </div>

                <ThreadHistory emailId={email.id} prefetchedThread={threadState} onRetry={retryThread} />
            </div>

            {!showReplyEditor && localKnowledgePanel && <KnowledgeFloating>{localKnowledgePanel}</KnowledgeFloating>}
            {!onOpenKnowledge && knowledgeOpen && knowledgeCollapsed && canUseKnowledge && (
                <button
                    type="button"
                    className="knowledge-floating-collapsed"
                    title="展开知识库"
                    aria-label="展开知识库"
                    onClick={() => setKnowledgeCollapsed(false)}
                >
                    <BookOpen size={16} />
                    <span>知识库</span>
                </button>
            )}
            {localReplySurface}

            {showForwardEditor && (
                <Suspense fallback={<EditorLoading />}>
                    <ForwardEditor
                        email={email}
                        remoteImageToken={remoteImageToken?.emailId === email.id ? remoteImageToken.token : null}
                        inlineImageToken={inlineImageToken?.emailId === email.id ? inlineImageToken.token : null}
                        onClose={() => setShowForwardEditor(false)}
                        onSent={() => {
                            onUpdate?.();
                            setShowForwardEditor(false);
                        }}
                    />
                </Suspense>
            )}

            {showAssignModal && (
                <AssignmentDialog
                    agents={agents}
                    currentAssigneeId={email.assignedTo}
                    currentAssigneeName={email.assignee?.displayName}
                    loading={assignLoading}
                    error={assignError}
                    actionTarget={assignmentAction}
                    onAssign={agent => void handleAssign(agent)}
                    onUnassign={() => void handleUnassign()}
                    onClose={() => setShowAssignModal(false)}
                />
            )}

            {/* Image Lightbox */}
            {lightboxImage && (
                <MailDetailLightbox image={lightboxImage} onClose={() => setLightboxImage(null)} />
            )}

            {/* Submit Confirmation Modal */}
            {showSubmitConfirm && (
                <SubmitConfirmModal
                    categoryLabel={getCategoryName(email?.category || null)}
                    statusLabel={getStatusName(email?.handlingStatus || null)}
                    submitLoading={submitLoading}
                    onClose={() => setShowSubmitConfirm(false)}
                    onSubmit={handleSubmitToTicket}
                />
            )}
        </div>
    );
}
