import { memo } from 'react';
import type { EmailListItem } from '../api/client';
import { getMailRowTags } from '../utils/mailRowTags';

const formatTime = (dateStr: string) => {
    const date = new Date(dateStr);
    const now = new Date();
    const diff = now.getTime() - date.getTime();
    const days = Math.floor(diff / (1000 * 60 * 60 * 24));

    // 处理未来时间（邮件服务器时钟不准的情况）
    if (days < 0) {
        return date.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
    } else if (days === 0) {
        return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
    } else if (days === 1) {
        return '昨天';
    } else if (days < 7) {
        return `${days}天前`;
    } else {
        return date.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
    }
};

export default memo(function MailListRow({ email, active, folder, select, isMyTasks, isMyProcessed, isSearchMode }: {
    email: EmailListItem; active: boolean; folder?: string; select: (id: number) => void;
    isMyTasks: boolean; isMyProcessed: boolean; isSearchMode: boolean;
}) {
    return (
        <button
            type="button"
            data-email-id={email.id}
            className={`mail-item mail-row ${active ? 'selected active' : ''} ${!email.isRead ? 'unread' : ''}`}
            onClick={() => select(email.id)}
        >
            <div className="row-dot">
                <div className="dot" />
            </div>
            <div className="row-content">
                <div className="row-line1">
                    {(() => {
                        const isOutgoingRow = email.direction === 'outgoing'
                            || (folder != null && ['sent', 'sent mail', 'sent items', '[gmail]/sent mail', '已发送'].includes(folder.toLowerCase()));
                        const primaryPeer = isOutgoingRow && email.to
                            ? `发给: ${email.to}`
                            : (email.fromName || email.from || '未知发件人');
                        const peerTitle = isOutgoingRow && email.to
                            ? `收件人: ${email.to}`
                            : (email.fromName || email.from || '未知发件人');
                        return (
                            <span className="row-from" title={peerTitle}>
                                {primaryPeer}
                            </span>
                        );
                    })()}
                    <span className="row-time">{formatTime(email.receivedAt)}</span>
                </div>
                <div className="row-line2">
                    <span className="row-subject">{email.subject || '(无主题)'}</span>
                    <div className="row-tags">
                        {getMailRowTags(email, { isMyTasks, isMyProcessed, isSearchMode }).map(tag => (
                            <span key={tag.key} className={`tag rtag ${tag.className}`}>
                                {tag.label}
                            </span>
                        ))}
                    </div>
                </div>
            </div>
        </button>
    );
});
