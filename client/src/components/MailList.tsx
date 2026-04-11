import { useState, useEffect, useCallback } from 'react';
import { User, Clock, Tag, Search as SearchIcon } from 'lucide-react';
import { api } from '../api/client';
import type { Email } from '../api/client';
import './MailList.css';

interface MailListProps {
    onSelectEmail: (emailId: string) => void;
    accountId?: number;
    folder?: string;
    lastUpdate?: number;
    className?: string;
    searchResults?: Email[] | null;  // New prop for search results
    isMyTasks?: boolean;  // For agent's "my tasks" view (pending)
    isMyProcessed?: boolean;  // For agent's "my processed" view (replied)
}

export default function MailList({
    onSelectEmail,
    accountId,
    folder,
    lastUpdate,
    className = '',
    searchResults = null,
    isMyTasks = false,
    isMyProcessed = false
}: MailListProps) {
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [emails, setEmails] = useState<Email[]>([]);
    const [totalCount, setTotalCount] = useState<number>(0);
    const [loading, setLoading] = useState(true);
    const [loadingMore, setLoadingMore] = useState(false);

    const PAGE_SIZE = 100;

    // Determine if we're in search mode
    const isSearchMode = searchResults !== null;

    // Use search results if available, otherwise use loaded emails
    const displayEmails = isSearchMode ? searchResults : emails;

    const loadFirstPage = useCallback(async () => {
        try {
            setLoading(true);
            setEmails([]);
            setTotalCount(0);

            let data: Email[] = [];
            if (isMyTasks) {
                data = await api.getMyTasks();
                setTotalCount(data.length);
            } else if (isMyProcessed) {
                data = await api.getMyProcessed();
                setTotalCount(data.length);
            } else {
                const page = await api.getEmailsPage({ accountId, folder, limit: PAGE_SIZE, offset: 0 });
                data = page.results;
                setTotalCount(page.count);
            }
            setEmails(data);
        } catch (error) {
            console.error('Failed to load emails:', error);
        } finally {
            setLoading(false);
        }
    }, [PAGE_SIZE, accountId, folder, isMyProcessed, isMyTasks]);

    useEffect(() => {
        // Only load from folder if not in search mode
        if (!isSearchMode) {
            loadFirstPage();
        }
    }, [isSearchMode, loadFirstPage, lastUpdate]);

    const loadMore = async () => {
        if (loadingMore || isMyTasks || isMyProcessed || isSearchMode) return;
        if (emails.length >= totalCount) return;

        try {
            setLoadingMore(true);
            const page = await api.getEmailsPage({
                accountId,
                folder,
                limit: PAGE_SIZE,
                offset: emails.length,
            });
            setEmails(prev => [...prev, ...page.results]);
            setTotalCount(page.count);
        } catch (error) {
            console.error('Failed to load more emails:', error);
        } finally {
            setLoadingMore(false);
        }
    };

    const handleSelect = (id: number) => {
        const idStr = id.toString();
        setSelectedId(idStr);
        onSelectEmail(idStr);
    };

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

    // Get folder display name
    const getFolderTitle = () => {
        if (isSearchMode) {
            return '搜索结果';
        }
        if (isMyTasks) {
            return '我的任务';
        }
        if (!folder) return '邮件';
        if (folder.toLowerCase() === 'inbox') return '收件箱';
        return folder;
    };

    if (loading && !isSearchMode) {
        return (
            <div className={`mail-list ${className}`}>
                <div className="mail-list-header">
                    <h3>加载中...</h3>
                </div>
            </div>
        );
    }

    const unreadCount = displayEmails.filter(e => !e.isRead).length;
    const totalText = isSearchMode ? `${displayEmails.length} 封邮件` : `${unreadCount} 封未读 / 共 ${(isMyTasks || isMyProcessed) ? displayEmails.length : totalCount} 封`;

    return (
        <div className={`mail-list ${className}`}>
            <div className="mail-list-header">
                <h3>
                    {isSearchMode && <SearchIcon size={16} style={{ marginRight: 6, verticalAlign: 'middle' }} />}
                    {getFolderTitle()}
                </h3>
                <span className="mail-count">
                    {totalText}
                </span>
            </div>

            <div className="mail-list-body">
                {displayEmails.map(email => (
                    <button
                        key={email.id}
                        className={`mail-item ${selectedId === email.id.toString() ? 'selected' : ''} ${!email.isRead ? 'unread' : ''}`}
                        onClick={() => handleSelect(email.id)}
                    >
                        {/* Unread indicator */}
                        {!email.isRead && <div className="unread-dot" />}

                        {/* Avatar */}
                        <div className="mail-avatar">
                            <User size={16} />
                        </div>

                        {/* Content */}
                        <div className="mail-content">
                            <div className="mail-header-row">
                                <span className="mail-from">{email.fromName || email.from || '未知发件人'}</span>
                                <span className="mail-time">
                                    <Clock size={12} />
                                    {formatTime(email.receivedAt)}
                                </span>
                            </div>

                            <div className="mail-subject">{email.subject}</div>

                            <div className="mail-preview">{email.preview}</div>

                            {/* Tags */}
                            <div className="mail-tags">
                                {/* 争议退款用户标签 - 优先显示 */}
                                {email.disputeInfo?.hasDispute && (
                                    <span className="tag tag-dispute">⚠️ 争议</span>
                                )}
                                {email.assignee && (
                                    <span className="tag tag-assigned">
                                        <Tag size={10} />
                                        已分配: {email.assignee.displayName}
                                    </span>
                                )}
                                {email.hasAttachment && (
                                    <span className="tag tag-attachment">📎 附件</span>
                                )}
                                {email.isReplied && (email.handlingStatus === 'replied_closed' || email.handlingStatus === 'replied_followup') && (
                                    <span className="tag tag-replied">✓ 已回复</span>
                                )}
                                {email.isForwarded && (
                                    <span className="tag tag-forwarded">↗ 已转发</span>
                                )}
                                {/* 等待核实 */}
                                {!email.isForwarded && email.handlingStatus === 'pending_verification' && (
                                    <span className="tag tag-pending">⏳ 等待核实</span>
                                )}
                                {/* 搁置 */}
                                {!email.isForwarded && email.handlingStatus === 'on_hold' && (
                                    <span className="tag tag-onhold">⏸ 搁置</span>
                                )}
                                {/* 已结案: 只有 replied_closed/replied_followup 且不是已回复状态才显示 */}
                                {!email.isForwarded && !(email.isReplied && (email.handlingStatus === 'replied_closed' || email.handlingStatus === 'replied_followup')) && ['replied_closed', 'replied_followup'].includes(email.handlingStatus || '') && (
                                    <span className="tag tag-closed">✓ 已结案</span>
                                )}
                                {email.notes && (
                                    <span className="tag tag-notes">📝 已备注</span>
                                )}
                                {/* Show folder badge in search mode */}
                                {isSearchMode && email.folder && (
                                    <span className="tag tag-folder">
                                        📁 {email.folder === 'INBOX' ? '收件箱' : email.folder}
                                    </span>
                                )}
                            </div>
                        </div>
                    </button>
                ))}

                {displayEmails.length === 0 && (
                    <div className="empty-list">
                        <p>{isSearchMode ? '未找到匹配的邮件' : '暂无邮件'}</p>
                    </div>
                )}

                {!isSearchMode && !isMyTasks && displayEmails.length > 0 && displayEmails.length < totalCount && (
                    <div className="empty-list">
                        <button
                            type="button"
                            className="mail-item"
                            onClick={loadMore}
                            disabled={loadingMore}
                            style={{ justifyContent: 'center' }}
                        >
                            {loadingMore ? '加载中...' : `加载更多（已显示 ${displayEmails.length}/${totalCount}）`}
                        </button>
                    </div>
                )}
            </div>
        </div>
    );
}
