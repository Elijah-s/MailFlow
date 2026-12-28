import { Component, createRef, useState, useEffect, useCallback, useLayoutEffect, useRef, type RefObject, type ReactNode } from 'react';
import type { PageParams } from '../api/mail';
import type { EmailsPage } from '../api/types/mail';
import { fetchRange, hasNext, mergeRows, nextPage, type LoadKind, type PatchHandler } from './mailPages';
import { Search as SearchIcon } from 'lucide-react';
import { api } from '../api/client';
import type { EmailListItem, SearchResult } from '../api/client';
import MailListRow from './MailListRow';
import MailListViewport from './MailListViewport';
import './MailList.css';

const emptyRows: EmailListItem[] = [];

// Capture the first visible row before React changes the DOM, including updates from search props.
class AnchoredRows extends Component<{ children: ReactNode; virtual: boolean; viewport: RefObject<MailListViewport | null> }> {
    private transferId: number | null = null;
    private body = createRef<HTMLDivElement>();

    getSnapshotBeforeUpdate(prev: {virtual:boolean}) {
        const body = this.body.current!;
        const active = document.activeElement;
        this.transferId = prev.virtual !== this.props.virtual && active instanceof HTMLElement && body.contains(active)
            && active.dataset.emailId ? Number(active.dataset.emailId) : null;
        if (body.querySelector('.mail-window')) return [];
        const top = body.getBoundingClientRect().top;
        const rows = [...body.querySelectorAll<HTMLElement>('[data-email-id]')];
        const first = rows.findIndex(row => row.getBoundingClientRect().bottom > top);
        if (first < 0) return [];
        return [rows[first], rows[first + 1], rows[first - 1]].filter(Boolean).map(row => ({
            row, offset: row.getBoundingClientRect().top - top,
        }));
    }

    componentDidUpdate(_props: unknown, _state: unknown, anchors: ReturnType<AnchoredRows['getSnapshotBeforeUpdate']>) {
        const body = this.body.current!;
        if (this.transferId !== null) {
            if (this.props.virtual) this.props.viewport.current?.restoreFocus(this.transferId);
            else body.querySelector<HTMLElement>('[data-email-id="'+this.transferId+'"]')?.focus({preventScroll:true});
            this.transferId = null;
        }
        const anchor = anchors.find(({ row }) => body.contains(row));
        if (anchor) body.scrollTop += anchor.row.getBoundingClientRect().top - body.getBoundingClientRect().top - anchor.offset;
    }

    render() {
        return <div className="mail-list-body" ref={this.body}>{this.props.children}</div>;
    }
}

interface MailListProps {
    searchActive?: boolean;
    searchError?: LoadKind | null;
    retrySearch?: () => void;
    listPatchRef?: RefObject<PatchHandler | null>;
    currentUserId?: number;
    onSelectEmail: (emailId: string, meta?: { userInitiated?: boolean }) => void;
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
    searchActive, searchError, retrySearch, listPatchRef, currentUserId,
    onLoadMoreSearchResults,
    searchLoadingMore = false,
    isMyTasks = false,
    isMyProcessed = false,
    externalSelectedId = null,
}: MailListProps) {
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [page, setPage] = useState<EmailsPage | null>(null);
    const pageRef = useRef<EmailsPage | null>(null);
    const [busy, setBusy] = useState<LoadKind | null>(null);
    const [failure, setFailure] = useState<LoadKind | null>(null);
    const controllerRef = useRef<AbortController | null>(null);
    const isSearchMode = searchActive ?? searchResults !== null;
    const displayed = isSearchMode ? searchResults : page;
    const displayEmails = displayed?.results ?? emptyRows;
    const error = isSearchMode ? searchError : failure;
    const scope = JSON.stringify([accountId, folder, isMyTasks, isMyProcessed, isSearchMode, currentUserId]);
    const publish = useCallback((value: EmailsPage | null) => {
        pageRef.current = value;
        setPage(value);
    }, []);
    const load = useCallback(async (kind: LoadKind) => {
        const previous = pageRef.current;
        if (kind === 'append' && (!previous || !hasNext(previous) || controllerRef.current)) return;
        controllerRef.current?.abort();
        const controller = new AbortController();
        controllerRef.current = controller;
        const { signal } = controller;
        const fetchPage = (params: PageParams, prior?: EmailsPage) => {
            const options = { signal, previous: prior };
            if (isMyTasks) return api.getMyTasksPage(params, options);
            if (isMyProcessed) return api.getMyProcessedPage(params, options);
            return api.getEmailsPage({ accountId, folder, ...params }, options);
        };
        setBusy(kind);
        setFailure(null);
        try {
            const append = kind === 'append' && previous;
            const size = Math.max(100, previous?.results.length ?? 0);
            const result = append ? await fetchPage({ limit: 100, ...nextPage(previous) }, previous)
                : kind === 'refresh' ? await fetchRange(size, fetchPage, signal) : await fetchPage({ limit: size, offset: 0 });
            if (signal.aborted) return;
            publish(append && pageRef.current
                ? { ...result, results: mergeRows(pageRef.current.results, result.results) } : result);
        } catch {
            if (!signal.aborted) setFailure(kind);
        } finally {
            if (!signal.aborted) {
                controllerRef.current = null;
                setBusy(null);
            }
        }
    }, [accountId, folder, isMyProcessed, isMyTasks, publish]);

    useLayoutEffect(() => {
        setSelectedId(null);
        publish(null);
        setFailure(null);
        setBusy(null);
        return () => {
            controllerRef.current?.abort();
            controllerRef.current = null;
        };
    }, [scope, publish]);

    useEffect(() => {
        if (!isSearchMode) void load(pageRef.current ? 'refresh' : 'initial');
    }, [scope, isSearchMode, load, lastUpdate]);

    useLayoutEffect(() => {
        if (!listPatchRef || isSearchMode) return;
        listPatchRef.current = patch => {
            const current = pageRef.current;
            const row = current?.results.find(item => item.id === patch.id);
            const queue = isMyTasks || isMyProcessed;
            if (!current || !row) {
                if (patch.folder !== undefined || (queue && (patch.assignedTo !== undefined || patch.isReplied !== undefined))
                    || controllerRef.current) void load(current ? 'refresh' : 'initial');
                return;
            }
            const updated = { ...row, ...patch };
            const remove = (queue && patch.assignedTo !== undefined && patch.assignedTo !== (currentUserId ?? row.assignedTo))
                || (isMyTasks && (updated.isReplied || updated.status === 'resolved'))
                || (isMyProcessed && updated.isReplied === false)
                || (!queue && Boolean(folder) && updated.folder !== row.folder);
            const readChanged = Boolean(row.isRead) !== Boolean(updated.isRead);
            if (!remove && !readChanged && Object.keys(patch).length === 2 && patch.isRead !== undefined) return;
            const unreadDelta = Number(!remove && !updated.isRead) - Number(!row.isRead);
            publish({
                ...current,
                results: remove ? current.results.filter(item => item !== row) : current.results.map(item => item === row ? updated : item),
                count: Math.max(0, current.count - Number(remove)),
                unreadCount: current.unreadCount === undefined ? undefined : Math.max(0, current.unreadCount + unreadDelta),
            });
            if ((isMyTasks && readChanged) || controllerRef.current || (remove && current.results.length === 1 && hasNext(current))) {
                void load('refresh');
            }
        };
        return () => { listPatchRef.current = null; };
    }, [listPatchRef, currentUserId, isSearchMode, isMyTasks, isMyProcessed, folder, load, publish]);

    useEffect(() => {
        if (displayEmails.length === 0) return;
        if (selectedId) return;
        if (externalSelectedId) return;

        const nextSelectedId = displayEmails[0].id.toString();
        setSelectedId(nextSelectedId);
        onSelectEmail(nextSelectedId, { userInitiated: false });
    }, [displayEmails, onSelectEmail, selectedId, externalSelectedId]);

    const handleSelect = useCallback((id: number) => {
        const idStr = id.toString();
        setSelectedId(idStr);
        onSelectEmail(idStr, { userInitiated: true });
    }, [onSelectEmail]);

    // Get folder display name
    const getFolderTitle = () => {
        if (isSearchMode) {
            return '搜索结果';
        }
        if (isMyTasks) {
            return '我的任务';
        }
        if (isMyProcessed) return '已处理';
        if (!folder) return '邮件';
        const lowerFolder = folder.toLowerCase();
        if (lowerFolder === 'inbox') return '收件箱';
        if (['sent', 'sent mail', 'sent items', '[gmail]/sent mail', '已发送'].includes(lowerFolder)) return '已发送';
        return folder;
    };

    const renderRow = (email: EmailListItem) => <MailListRow key={email.id} email={email} select={handleSelect}
        active={(externalSelectedId ?? selectedId) === String(email.id)} folder={folder}
        isMyTasks={isMyTasks} isMyProcessed={isMyProcessed} isSearchMode={isSearchMode} />;
    const viewport = useRef<MailListViewport>(null);
    const renderRows = <MailListViewport ref={viewport} rows={displayEmails} renderRow={renderRow} />;
    const unread = displayed?.unreadCount ?? displayEmails.filter(row => !row.isRead).length;
    const totalText = !displayed ? '' : isSearchMode ? `${displayed.count} 封邮件` : `${displayed.unreadCount === undefined ? '已加载中 ' : ''}${unread} 封未读 / 共 ${displayed.count} 封`;
    const errorMessage = error === 'append' ? '加载更多失败' : error === 'refresh' ? '刷新失败'
        : isSearchMode ? '搜索失败' : '邮件加载失败';
    const loadingMore = isSearchMode ? searchLoadingMore : busy === 'append';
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

            {error && <div role="alert" className="mail-list-error">
                {errorMessage}
                <button type="button" onClick={isSearchMode ? retrySearch : () => void load(error)}>重试</button>
            </div>}
            <AnchoredRows key={scope} viewport={viewport} virtual={displayEmails.length > 200}>
                {!displayed && !error && <div className="empty-list">加载中...</div>}
                {renderRows}

                {displayed && !error && displayed.count === 0 && displayEmails.length === 0 && (
                    <div className="empty-list"><p>{isSearchMode ? '未找到匹配的邮件' : '暂无邮件'}</p></div>
                )}
                {displayed && !error && hasNext(displayed) && (
                    <div className="empty-list">
                        <button type="button" className="mail-item" style={{ justifyContent: 'center' }}
                            onClick={isSearchMode ? onLoadMoreSearchResults : () => void load('append')}
                            disabled={isSearchMode ? loadingMore : Boolean(busy)}>
                            {loadingMore ? '加载中...' : `加载更多（已显示 ${displayEmails.length}/${displayed.count}）`}
                        </button>
                    </div>
                )}
            </AnchoredRows>
        </div>
    );
}
