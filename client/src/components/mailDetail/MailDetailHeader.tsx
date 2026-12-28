import type { Dispatch, ReactNode, RefObject, SetStateAction } from 'react';
import {
    ArrowLeft,
    BookmarkCheck,
    BookmarkX,
    BookOpen,
    Check,
    Folder,
    Inbox,
    Loader,
    MoreVertical,
    Reply,
    RefreshCw,
    Share2,
    Sparkles,
    Trash2,
    UserPlus,
} from 'lucide-react';
import type { Email } from '../../api/client';
import type { ReplySuggestionAvailability } from '../ReplySuggestionCard';
import CategorySelector from '../CategorySelector';
import StatusSelector from '../StatusSelector';
import SubjectPreviewTooltip from '../SubjectPreviewTooltip';
import type { Category, SameSenderEmail } from './types';

interface MailDetailHeaderProps {
    email: Email;
    categories: Category[];
    translatedSubject: string | null;
    onClose: () => void;
    handleCategoryChange: (category: string) => void;
    handleStatusChange: (handlingStatus: string) => void;
    handleOpenSubmitConfirm: () => void;
    actionLoading: null | 'spam' | 'duplicate' | 'move' | 'submit';
    handleQuickClose: (quickCloseType: 'spam' | 'duplicate') => void;
    handleMoveFolder: () => void;
    canAssign: boolean;
    setShowAssignModal: Dispatch<SetStateAction<boolean>>;
    moreMenuRef: RefObject<HTMLDivElement | null>;
    copyEmailToClipboard: (value: string, label: string) => void;
    senderCopyValue: string;
    senderDisplay: string;
    recipientCopyValue: string;
    recipientDisplay: string;
    notesBtnRef: RefObject<HTMLButtonElement | null>;
    handleStartEditNotes: () => void;
    senderNoteLoading: boolean;
    notesPreview: string;
    notesHasContent: boolean;
    notesPopover: ReactNode;
    visibleSameSenderEmails: SameSenderEmail[];
    sameSenderBtnRef: RefObject<HTMLButtonElement | null>;
    sameSenderPopoverOpen: boolean;
    setSameSenderPopoverOpen: Dispatch<SetStateAction<boolean>>;
    sameSenderPopoverRef: RefObject<HTMLDivElement | null>;
    onNavigateEmail?: (emailId: string) => void;
    onReply?: (email: Email) => void;
    openLocalReply: (target: Email) => void;
    canUseKnowledge: boolean;
    canUseReplySuggestions: boolean;
    suggestionShownFor: number | null;
    suggestionAvailability: { emailId: number; state: ReplySuggestionAvailability } | null;
    setSuggestionShownFor: Dispatch<SetStateAction<number | null>>;
    onOpenKnowledge?: (email: Email) => void;
    onShowLocalKnowledge: () => void;
    setShowForwardEditor: Dispatch<SetStateAction<boolean>>;
    showMoreMenu: boolean;
    setShowMoreMenu: Dispatch<SetStateAction<boolean>>;
    handleMarkRead: (read: boolean) => void;
    handleMarkAllRead: () => void;
}

export function MailDetailHeader({
    email,
    categories,
    translatedSubject,
    onClose,
    handleCategoryChange,
    handleStatusChange,
    handleOpenSubmitConfirm,
    actionLoading,
    handleQuickClose,
    handleMoveFolder,
    canAssign,
    setShowAssignModal,
    moreMenuRef,
    copyEmailToClipboard,
    senderCopyValue,
    senderDisplay,
    recipientCopyValue,
    recipientDisplay,
    notesBtnRef,
    handleStartEditNotes,
    senderNoteLoading,
    notesPreview,
    notesHasContent,
    notesPopover,
    visibleSameSenderEmails,
    sameSenderBtnRef,
    sameSenderPopoverOpen,
    setSameSenderPopoverOpen,
    sameSenderPopoverRef,
    onNavigateEmail,
    onReply,
    openLocalReply,
    canUseKnowledge,
    canUseReplySuggestions,
    suggestionShownFor,
    suggestionAvailability,
    setSuggestionShownFor,
    onOpenKnowledge,
    onShowLocalKnowledge,
    setShowForwardEditor,
    showMoreMenu,
    setShowMoreMenu,
    handleMarkRead,
    handleMarkAllRead,
}: MailDetailHeaderProps) {
    return (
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

            {/* Status & Category Selectors (incoming workflow only) */}
            {email && email.direction !== 'outgoing' && (
                <CategorySelector
                    key={`category-${email.id}`}
                    value={email.category || null}
                    onChange={handleCategoryChange}
                    ticketId={email.id}
                    categories={categories}
                />
            )}
            {email && email.direction !== 'outgoing' && (
                <StatusSelector
                    key={`status-${email.id}`}
                    value={email.handlingStatus || null}
                    onChange={handleStatusChange}
                />
            )}
            {email && email.direction !== 'outgoing' && (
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
            {email && email.direction !== 'outgoing' && (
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
                {canAssign && email.direction !== 'outgoing' && (
                    <>
                        <button
                            className="btn-assign"
                            onClick={() => setShowAssignModal(true)}
                        >
                            <UserPlus size={16} />
                            {email.assignee ? email.assignee.displayName : '指派邮件'}
                        </button>
                    </>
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
                {email.cc && (
                    <button
                        type="button"
                        className="meta-chip meta-chip-copyable"
                        onClick={() => copyEmailToClipboard(email.cc || '', '抄送')}
                        title={`点击复制抄送：${email.cc}`}
                    >
                        <span className="meta-chip-label">抄送</span>
                        <span>{email.cc}</span>
                    </button>
                )}
                {email.bcc && (
                    <button
                        type="button"
                        className="meta-chip meta-chip-copyable"
                        onClick={() => copyEmailToClipboard(email.bcc || '', '密送')}
                        title={`点击复制密送：${email.bcc}`}
                    >
                        <span className="meta-chip-label">密送</span>
                        <span>{email.bcc}</span>
                    </button>
                )}
                <div className="meta-chip">
                    <span className="meta-chip-label">时间</span>
                    <span>{new Date(email.receivedAt).toLocaleString('zh-CN')}</span>
                </div>
                <div className="meta-chip">
                    <span className="meta-chip-label">负责人</span>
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
                    {notesPopover}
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
                    {email.direction !== 'outgoing' && (
                        <button
                            className="btn-reply-primary"
                            title="回复"
                            onClick={() => onReply ? onReply(email) : openLocalReply(email)}
                        >
                            <Reply size={16} />
                            <span>回复</span>
                        </button>
                    )}
                    {canUseReplySuggestions && email.direction === 'incoming' && (() => {
                        const shown = suggestionShownFor === email.id;
                        const state = suggestionAvailability?.emailId === email.id ? suggestionAvailability.state : 'none';
                        return <button type="button" className={`btn-ai-suggest${shown ? ' is-active' : ''}`} aria-pressed={shown}
                            title={state === 'ready' ? 'AI 建议回复已准备好' : state === 'preparing' ? 'AI 建议回复准备中' : 'AI 建议回复'}
                            onClick={() => setSuggestionShownFor(shown ? null : email.id)}>
                            <Sparkles size={15} /><span>AI 建议</span>{state !== 'none' && <i className={`btn-ai-suggest-dot is-${state}`} aria-hidden="true" />}
                        </button>;
                    })()}
                    {canUseKnowledge && <button type="button" className="btn-icon btn-icon-lg" title="知识库" aria-label="知识库" onClick={() => { if (onOpenKnowledge) onOpenKnowledge(email); else { onShowLocalKnowledge(); } }}><BookOpen size={18} /></button>}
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
    );
}
