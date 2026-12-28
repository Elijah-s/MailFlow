import { useEffect, useRef, useState, type RefObject } from 'react';
import {
    Calendar,
    Check,
    CheckCircle2,
    ChevronDown,
    ClipboardList,
    Search,
    SlidersHorizontal,
    X,
} from 'lucide-react';
import type { MailAccount, SearchResult } from '../../api/client';
import { getAccountTabLabel } from '../../utils/accountDisplay';
import DateRangePicker from '../DateRangePicker';
import MailList from '../MailList';
import type { LoadKind, PatchHandler } from '../mailPages';
import { getFolderIcon, getFolderTabLabel } from './folderHelpers';
import type { SearchFilters, SearchMode } from './types';

interface FilterDropdownOption {
    value: string;
    label: string;
}

interface FilterDropdownProps {
    value: string;
    onChange: (value: string) => void;
    options: FilterDropdownOption[];
    placeholder?: string;
}

function FilterDropdown({ value, onChange, options, placeholder }: FilterDropdownProps) {
    const [isOpen, setIsOpen] = useState(false);
    const dropdownRef = useRef<HTMLDivElement>(null);

    const selectedOption = options.find(opt => opt.value === value);
    const displayLabel = selectedOption?.label || placeholder || '选择';

    // 点击外部关闭
    useEffect(() => {
        const handleClickOutside = (event: MouseEvent) => {
            if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
                setIsOpen(false);
            }
        };
        if (isOpen) {
            document.addEventListener('mousedown', handleClickOutside);
        }
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, [isOpen]);

    return (
        <div className="filter-dropdown" ref={dropdownRef}>
            <button
                type="button"
                className={`filter-dropdown-trigger ${isOpen ? 'open' : ''}`}
                onClick={() => setIsOpen(!isOpen)}
            >
                <span className="filter-dropdown-label">{displayLabel}</span>
                <ChevronDown size={14} className={`filter-dropdown-arrow ${isOpen ? 'open' : ''}`} />
            </button>
            {isOpen && (
                <div className="filter-dropdown-menu">
                    <div className="filter-dropdown-header">选择{placeholder?.replace('选择', '') || '选项'}</div>
                    {options.map(option => (
                        <button
                            key={option.value}
                            type="button"
                            className={`filter-dropdown-item ${value === option.value ? 'selected' : ''}`}
                            onClick={() => {
                                onChange(option.value);
                                setIsOpen(false);
                            }}
                        >
                            <span className="filter-dropdown-item-label">{option.label}</span>
                            {value === option.value && <Check size={16} className="filter-dropdown-check" />}
                        </button>
                    ))}
                </div>
            )}
        </div>
    );
}

interface ShellMailSidebarProps {
    sidebarCollapsed: boolean;
    accounts: MailAccount[];
    activeMailScope: string;
    activeFolder: string;
    activeAccount: MailAccount | null;
    activeAccountId: number | null | undefined;
    activeMailFolder: string | undefined;
    visibleFolders: string[];
    canViewMyWork: boolean;
    onSelectAllMail: () => void;
    onSelectAccountTab: (account: MailAccount) => void;
    onSelectFolder: (folderId: string) => void;
    onSelectEmail: (emailId: string, meta?: { userInitiated?: boolean }) => void;
    refreshTrigger: number;
    selectedEmailId: string | null;
    searchContainerRef: RefObject<HTMLDivElement | null>;
    searchMode: SearchMode;
    searchQuery: string;
    showSearchFilters: boolean;
    searchDropdownPos: { top: number; left: number } | null;
    searchFilters: SearchFilters;
    filterAgents: { id: number; displayName: string }[];
    hasActiveFilters: boolean;
    searchResults: SearchResult | null;
    searchActive: boolean;
    searchError: LoadKind | null;
    retrySearch: () => void;
    listPatchRef: RefObject<PatchHandler | null>;
    currentUserId: number;
    isSearching: boolean;
    isSearchingMore: boolean;
    onSearchModeChange: (mode: SearchMode) => void;
    onSearchQueryChange: (value: string) => void;
    onClearSearch: () => void;
    onToggleSearchFilters: () => void;
    onCloseSearchFilters: () => void;
    onFilterChange: (key: keyof SearchFilters, value: string | boolean) => void;
    onResetFilters: () => void;
    onApplyFilters: () => void;
    onLoadMoreSearchResults: () => void;
}

export default function ShellMailSidebar({
    sidebarCollapsed,
    accounts,
    activeMailScope,
    activeFolder,
    activeAccount,
    activeAccountId,
    activeMailFolder,
    visibleFolders,
    canViewMyWork,
    onSelectAllMail,
    onSelectAccountTab,
    onSelectFolder,
    onSelectEmail,
    refreshTrigger,
    selectedEmailId,
    searchContainerRef,
    searchMode,
    searchQuery,
    showSearchFilters,
    searchDropdownPos,
    searchFilters,
    filterAgents,
    hasActiveFilters,
    searchResults,
    searchActive, searchError, retrySearch, listPatchRef, currentUserId,
    isSearching,
    isSearchingMore,
    onSearchModeChange,
    onSearchQueryChange,
    onClearSearch,
    onToggleSearchFilters,
    onCloseSearchFilters,
    onFilterChange,
    onResetFilters,
    onApplyFilters,
    onLoadMoreSearchResults,
}: ShellMailSidebarProps) {
    return (
        <aside className={`sidebar-l2 ${sidebarCollapsed ? 'collapsed' : ''}`}>
            <div className="l2-mail-panel">
                <div className="mail-scope-tabs" aria-label="邮箱账号">
                    <button
                        type="button"
                        className={`mail-scope-tab ${activeMailScope === 'all' ? 'active' : ''}`}
                        onClick={onSelectAllMail}
                    >
                        全部
                    </button>
                    {accounts.map(account => (
                        <button
                            key={account.id}
                            type="button"
                            className={`mail-scope-tab ${activeMailScope === account.id.toString() ? 'active' : ''}`}
                            title={account.email}
                            onClick={() => onSelectAccountTab(account)}
                        >
                            {getAccountTabLabel(account)}
                        </button>
                    ))}
                </div>

                <div className="l2-search-container" ref={searchContainerRef}>
                    <div className="search-mode-toggle" role="group" aria-label="搜索模式">
                        <button
                            type="button"
                            className={searchMode === 'keyword' ? 'active' : ''}
                            aria-pressed={searchMode === 'keyword'}
                            onClick={() => onSearchModeChange('keyword')}
                        >
                            全文
                        </button>
                        <button
                            type="button"
                            className={searchMode === 'address' ? 'active' : ''}
                            aria-pressed={searchMode === 'address'}
                            onClick={() => onSearchModeChange('address')}
                        >
                            邮箱
                        </button>
                    </div>
                    <div className={`search-bar compact ${searchQuery || hasActiveFilters ? 'has-query' : ''}`}>
                        <Search size={15} className="search-icon" />
                        <input
                            type="text"
                            aria-label="搜索邮件"
                            placeholder={searchMode === 'address'
                                ? '搜索邮箱地址（发件、收件、抄送、密送、备注）'
                                : '搜索邮件（含发件人、收件人、抄送、正文、备注）'}
                            value={searchQuery}
                            onChange={(e) => onSearchQueryChange(e.target.value)}
                            onFocus={onCloseSearchFilters}
                        />
                        <div className="search-actions">
                            {(searchQuery || hasActiveFilters) && (
                                <button
                                    className="search-clear-btn"
                                    onClick={onClearSearch}
                                    title="清除搜索"
                                >
                                    <X size={14} />
                                </button>
                            )}
                            <button
                                className={`search-filter-btn ${hasActiveFilters ? 'active' : ''}`}
                                onClick={onToggleSearchFilters}
                                title="高级筛选"
                            >
                                <SlidersHorizontal size={14} />
                            </button>
                        </div>
                    </div>

                    {showSearchFilters && searchDropdownPos && (
                        <div
                            className="search-dropdown l2-search-dropdown"
                            style={{ position: 'fixed', top: searchDropdownPos.top, left: searchDropdownPos.left }}
                        >
                            <div className="search-dropdown-header">
                                <h4>高级搜索</h4>
                                <button
                                    className="search-dropdown-close"
                                    onClick={onCloseSearchFilters}
                                >
                                    <X size={14} />
                                </button>
                            </div>
                            <div className="search-filters">
                                <div className="search-filter-row">
                                    <span className="search-filter-label">主题</span>
                                    <input
                                        type="text"
                                        className="search-filter-input"
                                        placeholder="搜索邮件主题..."
                                        value={searchFilters.subject}
                                        onChange={(e) => onFilterChange('subject', e.target.value)}
                                    />
                                </div>
                                <div className="search-filter-row">
                                    <span className="search-filter-label">发件人</span>
                                    <input
                                        type="text"
                                        className="search-filter-input"
                                        placeholder="发件人邮箱或名称..."
                                        value={searchFilters.from}
                                        onChange={(e) => onFilterChange('from', e.target.value)}
                                    />
                                </div>
                                <div className="search-filter-row">
                                    <span className="search-filter-label">收件人</span>
                                    <input
                                        type="text"
                                        className="search-filter-input"
                                        placeholder="收件人邮箱..."
                                        value={searchFilters.to}
                                        onChange={(e) => onFilterChange('to', e.target.value)}
                                    />
                                </div>
                                <div className="search-filter-row">
                                    <span className="search-filter-label">
                                        <Calendar size={14} /> 日期
                                    </span>
                                    <div className="search-date-inputs">
                                        <DateRangePicker
                                            startDate={searchFilters.dateFrom}
                                            endDate={searchFilters.dateTo}
                                            onChange={(start, end) => {
                                                onFilterChange('dateFrom', start);
                                                onFilterChange('dateTo', end);
                                            }}
                                        />
                                    </div>
                                </div>
                                <div className="search-checkbox-row">
                                    <label className="search-checkbox-label">
                                        <input
                                            type="checkbox"
                                            checked={searchFilters.hasAttachment}
                                            onChange={(e) => onFilterChange('hasAttachment', e.target.checked)}
                                        />
                                        仅含附件
                                    </label>
                                    <label className="search-checkbox-label">
                                        <input
                                            type="checkbox"
                                            checked={searchFilters.unreadOnly}
                                            onChange={(e) => onFilterChange('unreadOnly', e.target.checked)}
                                        />
                                        仅未读
                                    </label>
                                </div>
                                <div className="search-filter-row">
                                    <span className="search-filter-label">回复/处理</span>
                                    <FilterDropdown
                                        value={searchFilters.replyStatus}
                                        onChange={(val) => onFilterChange('replyStatus', val)}
                                        options={[
                                            { value: '', label: '全部' },
                                            { value: 'replied', label: '已回复/已处理' },
                                            { value: 'unreplied', label: '未回复/未处理' },
                                        ]}
                                        placeholder="选择状态"
                                    />
                                </div>
                                <div className="search-filter-row">
                                    <span className="search-filter-label">处理状态</span>
                                    <FilterDropdown
                                        value={searchFilters.handlingStatus}
                                        onChange={(val) => onFilterChange('handlingStatus', val)}
                                        options={[
                                            { value: '', label: '全部' },
                                            { value: 'replied_closed', label: '回复-完结' },
                                            { value: 'replied_followup', label: '回复-跟进' },
                                            { value: 'pending_verification', label: '等待核实' },
                                            { value: 'on_hold', label: '挂起' },
                                        ]}
                                        placeholder="选择状态"
                                    />
                                </div>
                                <div className="search-filter-row">
                                    <span className="search-filter-label">负责人</span>
                                    <FilterDropdown
                                        value={searchFilters.assignedTo}
                                        onChange={(val) => onFilterChange('assignedTo', val)}
                                        options={[
                                            { value: '', label: '全部' },
                                            { value: 'unassigned', label: '未分配' },
                                            ...filterAgents.map(agent => ({
                                                value: String(agent.id),
                                                label: agent.displayName,
                                            })),
                                        ]}
                                        placeholder="选择负责人"
                                    />
                                </div>
                            </div>
                            <div className="search-dropdown-footer">
                                <button className="search-reset-btn" onClick={onResetFilters}>
                                    重置
                                </button>
                                <button className="search-apply-btn" onClick={onApplyFilters}>
                                    应用筛选
                                </button>
                            </div>
                        </div>
                    )}
                </div>

                {searchActive && (
                    <div className="search-results-badge l2-search-results-badge">
                        {isSearching ? (
                            <span>搜索中...</span>
                        ) : (
                            <>
                                <span>{searchResults ? `${searchResults.count} 封` : '搜索失败'}</span>
                                <button onClick={onClearSearch} title="清除搜索">
                                    <X size={12} />
                                </button>
                            </>
                        )}
                    </div>
                )}

                {canViewMyWork && (
                    <>
                        <div className="l2-section-label">我的工作</div>
                        <div className="mail-task-strip" aria-label="我的工作队列">
                            <button
                                type="button"
                                className={`mail-task-chip ${activeFolder === 'my-tasks' ? 'active' : ''}`}
                                onClick={() => onSelectFolder('my-tasks')}
                            >
                                <ClipboardList size={13} />
                                待处理
                            </button>
                            <button
                                type="button"
                                className={`mail-task-chip ${activeFolder === 'my-processed' ? 'active' : ''}`}
                                onClick={() => onSelectFolder('my-processed')}
                            >
                                <CheckCircle2 size={13} />
                                已处理
                            </button>
                        </div>
                    </>
                )}

                <div className="l2-section-label">文件夹</div>
                <div className="mail-folder-strip" aria-label="邮箱文件夹">
                    {visibleFolders.map(folderName => {
                        const folderId = activeAccount
                            ? `${activeAccount.id}-${folderName}`
                            : `all-${folderName}`;
                        const FolderIcon = getFolderIcon(folderName);
                        const isActive = activeMailFolder === folderName ||
                            (!activeAccount && activeFolder === folderId) ||
                            (!activeAccount && !activeFolder && folderName === 'INBOX');
                        return (
                            <button
                                key={folderId}
                                type="button"
                                className={`mail-folder-chip ${isActive ? 'active' : ''}`}
                                onClick={() => onSelectFolder(folderId)}
                                title={folderName}
                            >
                                <FolderIcon size={13} />
                                {getFolderTabLabel(folderName)}
                            </button>
                        );
                    })}
                </div>

                <MailList
                    className="embedded compact"
                    onSelectEmail={onSelectEmail}
                    accountId={activeMailFolder && activeAccountId ? activeAccountId : undefined}
                    folder={activeMailFolder || undefined}
                    lastUpdate={refreshTrigger}
                    searchResults={searchResults}
                    searchActive={searchActive}
                    searchError={searchError}
                    retrySearch={retrySearch}
                    listPatchRef={listPatchRef}
                    currentUserId={currentUserId}
                    onLoadMoreSearchResults={onLoadMoreSearchResults}
                    searchLoadingMore={isSearchingMore}
                    isMyTasks={activeFolder === 'my-tasks'}
                    isMyProcessed={activeFolder === 'my-processed'}
                    externalSelectedId={selectedEmailId}
                />
            </div>
        </aside>
    );
}
