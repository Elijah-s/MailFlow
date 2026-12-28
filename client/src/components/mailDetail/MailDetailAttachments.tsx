import type { ReactNode } from 'react';
import { Loader, Paperclip, RefreshCw } from 'lucide-react';
import type { Email } from '../../api/client';

interface MailDetailAttachmentsProps {
    attachmentList: Email['attachments'];
    attachmentsNeedsFetch: boolean | undefined;
    attachmentFetchError: string | null;
    attachmentFetchLoading: boolean;
    renderAttachment: (att: Email['attachments'][number], index: number) => ReactNode;
    onFetchAttachments: (force?: boolean) => void;
}

export function MailDetailAttachments({
    attachmentList,
    attachmentsNeedsFetch,
    attachmentFetchError,
    attachmentFetchLoading,
    renderAttachment,
    onFetchAttachments,
}: MailDetailAttachmentsProps) {
    return (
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
                        onClick={() => onFetchAttachments(true)}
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
    );
}
