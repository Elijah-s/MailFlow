import { Send } from 'lucide-react';

interface ReplyConfirmSendDialogProps {
    recipient: string;
    subject: string;
    readyAttachmentCount: number;
    sending: boolean;
    onCancel: () => void;
    onConfirm: () => void;
}

export default function ReplyConfirmSendDialog({
    recipient,
    subject,
    readyAttachmentCount,
    sending,
    onCancel,
    onConfirm,
}: ReplyConfirmSendDialogProps) {
    return (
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
                            <span>{recipient}</span>
                        </div>
                        <div className="confirm-dialog-row">
                            <strong>主题</strong>
                            <span>{subject}</span>
                        </div>
                        {readyAttachmentCount > 0 && (
                            <div className="confirm-dialog-row">
                                <strong>附件</strong>
                                <span>{readyAttachmentCount} 个文件</span>
                            </div>
                        )}
                    </div>
                </div>
                <div className="confirm-dialog-actions">
                    <button className="btn-cancel" onClick={onCancel}>
                        取消
                    </button>
                    <button className="btn-confirm-send" onClick={onConfirm} disabled={sending}>
                        <Send size={16} />
                        确认发送
                    </button>
                </div>
            </div>
        </div>
    );
}
