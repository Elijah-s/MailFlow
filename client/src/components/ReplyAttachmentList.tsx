import {
    AlertCircle,
    Check,
    FileAudio,
    FileImage,
    FileText,
    FileVideo,
    Loader,
    Paperclip,
    Trash2,
} from 'lucide-react';
import './ReplyAttachmentList.css';

export interface ReplyAttachment {
    id: string;
    filename: string;
    size: number;
    mimetype?: string;
    url?: string;
    status: 'uploading' | 'ready' | 'failed';
    error?: string;
}

interface ReplyAttachmentListProps {
    attachments: ReplyAttachment[];
    onRemove: (id: string) => void;
}

function formatFileSize(bytes: number) {
    if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function AttachmentTypeIcon({ attachment }: { attachment: ReplyAttachment }) {
    const mime = String(attachment.mimetype || '').toLowerCase();
    const extension = attachment.filename.split('.').pop()?.toLowerCase();
    if (mime.startsWith('video/') || extension === 'mp4') return <FileVideo size={18} />;
    if (mime.startsWith('audio/') || ['mp3', 'wav'].includes(extension || '')) return <FileAudio size={18} />;
    if (mime.startsWith('image/') || ['jpg', 'jpeg', 'png', 'gif', 'webp'].includes(extension || '')) {
        return <FileImage size={18} />;
    }
    return <FileText size={18} />;
}

function AttachmentStatus({ status }: { status: ReplyAttachment['status'] }) {
    if (status === 'uploading') {
        return <span className="reply-attachment-status"><Loader size={14} className="spinning" />上传中</span>;
    }
    if (status === 'failed') {
        return <span className="reply-attachment-status"><AlertCircle size={14} />上传失败</span>;
    }
    return <span className="reply-attachment-status"><Check size={14} />已上传</span>;
}

export default function ReplyAttachmentList({ attachments, onRemove }: ReplyAttachmentListProps) {
    return (
        <section className="reply-attachments" aria-label="附件">
            <header className="reply-attachments-header">
                <span className="reply-attachments-title"><Paperclip size={14} />附件</span>
                <span className="reply-attachments-count">{attachments.length}</span>
            </header>
            <div className="reply-attachments-rows">
                {attachments.map(attachment => (
                    <div
                        key={attachment.id}
                        className={`reply-attachment-row is-${attachment.status}`}
                        data-status={attachment.status}
                    >
                        <span className="reply-attachment-type" aria-hidden="true">
                            <AttachmentTypeIcon attachment={attachment} />
                        </span>
                        <div className="reply-attachment-content">
                            <div className="reply-attachment-primary">
                                <span className="reply-attachment-name" title={attachment.filename}>
                                    {attachment.filename}
                                </span>
                                <span className="reply-attachment-size">{formatFileSize(attachment.size)}</span>
                                <AttachmentStatus status={attachment.status} />
                            </div>
                            {attachment.status === 'failed' && attachment.error && (
                                <div className="reply-attachment-error" role="alert">{attachment.error}</div>
                            )}
                        </div>
                        <button
                            type="button"
                            className="reply-attachment-remove"
                            onClick={() => onRemove(attachment.id)}
                            aria-label={`移除附件 ${attachment.filename}`}
                            title="移除附件"
                        >
                            <Trash2 size={15} />
                        </button>
                    </div>
                ))}
            </div>
        </section>
    );
}
