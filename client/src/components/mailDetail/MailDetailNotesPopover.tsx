import type { RefObject } from 'react';
import type { SenderNoteResponse } from '../../api/client';

interface MailDetailNotesPopoverProps {
    popoverRef: RefObject<HTMLDivElement | null>;
    position: { top: number; left: number };
    senderNoteData: SenderNoteResponse | null;
    senderNoteError: string | null;
    senderNoteLoading: boolean;
    senderNoteDisabled: boolean;
    notesInput: string;
    notesSaving: boolean;
    onNotesInputChange: (value: string) => void;
    onCancel: () => void;
    onSave: () => void;
}

export function MailDetailNotesPopover({
    popoverRef,
    position,
    senderNoteData,
    senderNoteError,
    senderNoteLoading,
    senderNoteDisabled,
    notesInput,
    notesSaving,
    onNotesInputChange,
    onCancel,
    onSave,
}: MailDetailNotesPopoverProps) {
    return (
        <div
            className="notes-popover"
            ref={popoverRef}
            style={{ position: 'fixed', top: position.top, left: position.left }}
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
                onChange={(e) => onNotesInputChange(e.target.value)}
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
                    onClick={onCancel}
                    disabled={notesSaving}
                >
                    取消
                </button>
                <button
                    className="btn-notes-save"
                    onClick={onSave}
                    disabled={notesSaving || senderNoteLoading || senderNoteDisabled}
                >
                    {notesSaving ? '保存中...' : '保存'}
                </button>
            </div>
        </div>
    );
}
