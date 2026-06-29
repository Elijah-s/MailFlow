import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Search as SearchIcon } from 'lucide-react';
import { api } from '../api/client';
import type { Email, SearchResult } from '../api/client';
import { getMailRowTags } from '../utils/mailRowTags';
import './MailList.css';

interface MailListProps {
    onSelectEmail: (emailId: string) => void;
    accountId?: number;
    folder?: string;
    lastUpdate?: number;
    className?: string;
    searchResults?: SearchResult | null;
    onLoadMoreSearchResults?: () => void;
    searchLoadingMore?: boolean;
    isMyTasks?: boolean;  // For agent's "my tasks" view (pending)
    isMyProcessed?: boolean;  // For agent's "my processed" view (replied)
    externalSelectedId?: string | null;
}

export default function MailList({
    onSelectEmail,
    accountId,
    folder,
    lastUpdate,
    className = '',
    searchResults = null,
    onLoadMoreSearchResults,
    searchLoadingMore = false,
    isMyTasks = false,
    isMyProcessed = false,
    externalSelectedId = null,
}: MailListProps) {
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [emails, setEmails] = useState<Email[]>([]);
    const [totalCount, setTotalCount] = useState<number>(0);
    const [loading, setLoading] = useState(true);
    const [loadingMore, setLoadingMore] = useState(false);
    const listBodyRef = useRef<HTMLDivElement | null>(null);

    const PAGE_SIZE = 100;

    // Determine if we're in search mode
    const isSearchMode = searchResults !== null;

    // Use search results if available, otherwise use loaded emails
    const displayEmails = useMemo(
        () => isSearchMode ? (searchResults?.results || []) : emails,
        [emails, isSearchMode, searchResults]
    );

    const getRowTags = (email: Email) => {
        const tags = getMailRowTags(email, { isMyTasks, isMyProcessed, isSearchMode });
        // 角标不设数量上限：有多少显示多少（备注角标稳定展示）
        // 容器溢出策略：.row-tags 不再裁切，由 row-subject 先被 ellipsis 压缩
        return tags;
    };

    const loadFirstPage = useCallback(async () => {
        const previousScrollTop = listBodyRef.current?.scrollTop ?? 0;
        try {
            setLoading(true);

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
            window.requestAnimationFrame(() => {
                if (listBodyRef.current) {
                    listBodyRef.current.scrollTop = previousScrollTop;
                }
            });
        } catch (error) {
            console.error('Failed to load emails:', error);
        } finally {
            setLoading(false);
        }
    }, [PAGE_SIZE, accountId, folder, isMyProcessed, isMyTasks]);

    useEffect(() => {
        setSelectedId(null);
        setEmails([]);
        setTotalCount(0);
        if (listBodyRef.current) {
            listBodyRef.current.scrollTop = 0;
        }
    }, [accountId, folder, isMyProcessed, isMyTasks, isSearchMode]);

    useEffect(() => {
        // Only load from folder if not in search mode
        if (!isSearchMode) {
            loadFirstPage();
        }
    }, [isSearchMode, loadFirstPage, lastUpdate]);

    useEffect(() => {
        if (displayEmails.length === 0) return;
        if (selectedId) return;
        if (externalSelectedId) return;

        const nextSelectedId = displayEmails[0].id.toString();
        setSelectedId(nextSelectedId);
        onSelectEmail(nextSelectedId);
    }, [displayEmails, onSelectEmail, selectedId, externalSelectedId]);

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
    const totalText = isSearchMode
        ? `${searchResults?.count || 0} 封邮件`
        : `${unreadCount} 封未读 / 共 ${(isMyTasks || isMyProcessed) ? displayEmails.length : totalCount} 封`;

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

            <div className="mail-list-body" ref={listBodyRef}>
                {displayEmails.map(email => (
                    <button
                        key={email.id}
                        className={`mail-item mail-row ${selectedId === email.id.toString() ? 'selected active' : ''} ${!email.isRead ? 'unread' : ''}`}
                        onClick={() => handleSelect(email.id)}
                    >
                        <div className="row-dot">
                            <div className="dot" />
                        </div>
                        <div className="row-content">
                            <div className="row-line1">
                                <span className="row-from" title={email.fromName || email.from || '未知发件人'}>
                                    {email.fromName || email.from || '未知发件人'}
                                </span>
                                <span className="row-time">{formatTime(email.receivedAt)}</span>
                            </div>
                            <div className="row-line2">
                                <span className="row-subject">{email.subject || '(无主题)'}</span>
                                <div className="row-tags">
                                    {getRowTags(email).map(tag => (
                                        <span key={tag.key} className={`tag rtag ${tag.className}`}>
                                            {tag.label}
                                        </span>
                                    ))}
                                </div>
                            </div>
                        </div>
                    </button>
                ))}

                {displayEmails.length === 0 && (
                    <div className="empty-list">
                        <p>{isSearchMode ? '未找到匹配的邮件' : '暂无邮件'}</p>
                    </div>
                )}

                {isSearchMode && displayEmails.length > 0 && displayEmails.length < (searchResults?.count || 0) && (
                    <div className="empty-list">
                        <button
                            type="button"
                            className="mail-item"
                            onClick={onLoadMoreSearchResults}
                            disabled={searchLoadingMore}
                            style={{ justifyContent: 'center' }}
                        >
                            {searchLoadingMore
                                ? '加载中...'
                                : `加载更多（已显示 ${displayEmails.length}/${searchResults?.count || 0}）`}
                        </button>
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
