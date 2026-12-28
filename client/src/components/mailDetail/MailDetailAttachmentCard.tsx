import {
    Download,
    ExternalLink,
    FileArchive,
    FileAudio,
    FileText,
    Image as ImageIcon,
} from 'lucide-react';
import type { Email } from '../../api/client';
import { rewriteUploadUrl } from '../../utils/uploadUrl';
import { getFileExtension, INLINE_PREVIEW_IMAGE_EXTENSIONS } from './externalFiles';

interface MailDetailAttachmentCardProps {
    attachment: Email['attachments'][number];
    uploadAccessTokens: Record<string, string>;
}

// 根据文件扩展名返回对应的图标和类型标识
function getFileTypeInfo(filename: string) {
    const ext = (filename || '').split('.').pop()?.toLowerCase() || '';
    const imageExts = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'ico'];
    const audioExts = ['mp3', 'wav'];
    const pdfExts = ['pdf'];
    const archiveExts = ['zip', 'rar', '7z', 'tar', 'gz'];
    if (imageExts.includes(ext)) return { icon: ImageIcon, type: 'image', label: '图片' };
    if (audioExts.includes(ext)) return { icon: FileAudio, type: 'audio', label: '音频' };
    if (pdfExts.includes(ext)) return { icon: FileText, type: 'pdf', label: 'PDF' };
    if (archiveExts.includes(ext)) return { icon: FileArchive, type: 'archive', label: '压缩包' };
    return { icon: FileText, type: 'document', label: '文件' };
}

// 格式化文件大小（智能单位）
function formatFileSize(bytes: number) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function MailDetailAttachmentCard({ attachment, uploadAccessTokens }: MailDetailAttachmentCardProps) {
    const rawPath = (attachment.path || '').trim();
    const attachmentExt = getFileExtension(attachment.filename || rawPath);
    const candidateUrlBase = /^https?:\/\//i.test(rawPath)
        ? rawPath
        : rawPath.startsWith('/api/uploads/')
            ? rawPath
            : rawPath.startsWith('/uploads/')
                ? `/api/uploads/${rawPath.slice('/uploads/'.length)}`
                : rawPath.startsWith('uploads/')
                    ? `/api/uploads/${rawPath.slice('uploads/'.length)}`
                    : rawPath;
    const urlBase = /^(?:\/(?!\/)|https?:\/\/)/i.test(candidateUrlBase) ? candidateUrlBase : '';
    const url = rewriteUploadUrl(
        urlBase,
        uploadAccessTokens,
        INLINE_PREVIEW_IMAGE_EXTENSIONS.has(attachmentExt),
    );

    const { icon: FileIcon, type: fileType } = getFileTypeInfo(attachment.filename);
    const isInlinePreview = INLINE_PREVIEW_IMAGE_EXTENSIONS.has(attachmentExt);

    return (
        <a
            href={url || undefined}
            target="_blank"
            rel="noopener noreferrer"
            className={`attachment-card attachment-type-${fileType}`}
        >
            <div className="attachment-icon-wrapper">
                <FileIcon size={18} />
            </div>
            <div className="attachment-info">
                <span className="attachment-filename" title={attachment.filename}>{attachment.filename}</span>
                <span className="attachment-meta">{formatFileSize(attachment.size || 0)}</span>
            </div>
            <div className="attachment-download-hint">
                {isInlinePreview ? <ExternalLink size={14} /> : <Download size={14} />}
            </div>
        </a>
    );
}
