import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, ArrowUpRight, AtSign, Check, CheckCircle, ChevronDown, Clock, FileText, Loader2, Pause, RefreshCw, Search, StickyNote, Tag, User, X } from 'lucide-react';
import { getCachedCategories } from '../../api/categoriesCache';
import CategorySelector from '../CategorySelector';
import DateRangePicker from '../DateRangePicker';
import StatusSelector from '../StatusSelector';
import { EmailCopyCell } from './EmailCopyCell';
import { isHandledByReplyProcess } from './helpers';
import type { Category, HandlingStatus, Ticket } from './types';

export function TicketsModule({ accountId, canManage }: { accountId: number | null; canManage: boolean }) {
    const [tickets, setTickets] = useState<Ticket[]>([]);
    const [categories, setCategories] = useState<Category[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);

    // Custom Dropdown State
    const [showCategoryDropdown, setShowCategoryDropdown] = useState(false);
    const categoryDropdownRef = useRef<HTMLDivElement>(null);

    // Custom Handling Status Dropdown State (Email Handling Status)
    const [showHandlingStatusDropdown, setShowHandlingStatusDropdown] = useState(false);
    const handlingStatusDropdownRef = useRef<HTMLDivElement>(null);

    // Agent Dropdown State
    const [showAgentDropdown, setShowAgentDropdown] = useState(false);
    const agentDropdownRef = useRef<HTMLDivElement>(null);

    // Notes Dropdown State
    const [showNotesDropdown, setShowNotesDropdown] = useState(false);
    const notesDropdownRef = useRef<HTMLDivElement>(null);

    // Click outside handler for dropdowns
    useEffect(() => {
        const handleClickOutside = (event: MouseEvent) => {
            if (categoryDropdownRef.current && !categoryDropdownRef.current.contains(event.target as Node)) {
                setShowCategoryDropdown(false);
            }
            if (handlingStatusDropdownRef.current && !handlingStatusDropdownRef.current.contains(event.target as Node)) {
                setShowHandlingStatusDropdown(false);
            }
            if (agentDropdownRef.current && !agentDropdownRef.current.contains(event.target as Node)) {
                setShowAgentDropdown(false);
            }
            if (notesDropdownRef.current && !notesDropdownRef.current.contains(event.target as Node)) {
                setShowNotesDropdown(false);
            }
        };

        if (showCategoryDropdown || showHandlingStatusDropdown || showAgentDropdown || showNotesDropdown) {
            document.addEventListener('mousedown', handleClickOutside);
        }

        return () => {
            document.removeEventListener('mousedown', handleClickOutside);
        };
    }, [showCategoryDropdown, showHandlingStatusDropdown, showAgentDropdown, showNotesDropdown]);

    // Filters
    const [categoryFilter, setCategoryFilter] = useState<string>('');
    const [handlingStatusFilter, setHandlingStatusFilter] = useState<string>('');
    const [dateFromFilter, setDateFromFilter] = useState<string>('');
    const [dateToFilter, setDateToFilter] = useState<string>('');
    const [assignedToFilter, setAssignedToFilter] = useState<string>('');
    const [senderFilter, setSenderFilter] = useState<string>('');
    const [contentFilter, setContentFilter] = useState<string>('');
    const [hasNotesFilter, setHasNotesFilter] = useState<string>(''); // '' = all, 'yes' = has notes, 'no' = no notes

    // Agents list for dropdown
    const [agents, setAgents] = useState<{ id: number; displayName: string }[]>([]);

    // Pagination
    const [page, setPage] = useState(1);
    const [pageSize, setPageSize] = useState(15);
    const [total, setTotal] = useState(0);
    const [totalPages, setTotalPages] = useState(0);

    // Email preview on hover
    const [hoveredTicket, setHoveredTicket] = useState<Ticket | null>(null);
    const [tooltipPosition, setTooltipPosition] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
    const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const leaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const tooltipRef = useRef<HTMLDivElement>(null);

    // Translation state for preview
    const [translatedPreview, setTranslatedPreview] = useState<string | null>(null);
    const [isTranslating, setIsTranslating] = useState(false);
    const previewTranslationCacheRef = useRef<Map<number, string>>(new Map());
    const ticketsAbortRef = useRef<AbortController | null>(null);
    const prevFilterKeyRef = useRef<string | null>(null);

    const filterKey = JSON.stringify([
        categoryFilter,
        handlingStatusFilter,
        dateFromFilter,
        dateToFilter,
        assignedToFilter,
        senderFilter,
        contentFilter,
        hasNotesFilter,
        pageSize,
        accountId,
    ]);

    const fetchTickets = useCallback(async (targetPage = page) => {
        ticketsAbortRef.current?.abort();
        const controller = new AbortController();
        ticketsAbortRef.current = controller;

        setLoading(true);
        setError(null);
        try {
            const token = localStorage.getItem('token');
            const params = new URLSearchParams();
            if (categoryFilter) params.set('category', categoryFilter);
            if (handlingStatusFilter) params.set('handlingStatus', handlingStatusFilter);
            if (dateFromFilter) params.set('startDate', dateFromFilter);
            if (dateToFilter) params.set('endDate', dateToFilter);
            if (assignedToFilter) params.set('assignedTo', assignedToFilter);
            if (senderFilter) params.set('from', senderFilter);
            if (contentFilter) params.set('content', contentFilter);
            if (hasNotesFilter) params.set('hasNotes', hasNotesFilter);
            if (accountId !== null) params.set('accountId', String(accountId));
            params.set('page', String(targetPage));
            params.set('limit', String(pageSize));

            const response = await fetch(`/api/tickets?${params}`, {
                headers: { 'Authorization': `Bearer ${token}` },
                signal: controller.signal,
            });
            if (controller.signal.aborted) return;
            if (!response.ok) throw new Error('获取工单列表失败');
            const data = await response.json();
            if (controller.signal.aborted) return;

            setTickets(data.tickets);
            setTotal(data.total);
            setTotalPages(data.totalPages);
        } catch (err) {
            if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) return;
            setError(err instanceof Error ? err.message : '未知错误');
        } finally {
            if (!controller.signal.aborted) {
                setLoading(false);
            }
        }
    }, [
        accountId,
        assignedToFilter,
        categoryFilter,
        contentFilter,
        dateFromFilter,
        dateToFilter,
        handlingStatusFilter,
        hasNotesFilter,
        page,
        pageSize,
        senderFilter,
    ]);

    useEffect(() => {
        let cancelled = false;
        const controller = new AbortController();

        getCachedCategories()
            .then(data => {
                if (!cancelled) setCategories(data);
            })
            .catch(err => {
                if (!cancelled) console.error('Failed to fetch categories:', err);
            });

        const fetchAgents = async () => {
            try {
                // Use /api/handlers for ticket filter (includes all users except excluded ones)
                const token = localStorage.getItem('token');
                const response = await fetch('/api/handlers', {
                    headers: { 'Authorization': `Bearer ${token}` },
                    signal: controller.signal,
                });
                if (response.ok && !controller.signal.aborted) {
                    const data = await response.json();
                    if (!controller.signal.aborted) setAgents(data);
                }
            } catch (err) {
                if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) return;
                console.error('Failed to fetch handlers:', err);
            }
        };

        void fetchAgents();
        return () => {
            cancelled = true;
            controller.abort();
        };
    }, []);

    // Cleanup timers and in-flight ticket requests on unmount
    useEffect(() => {
        return () => {
            ticketsAbortRef.current?.abort();
            if (hoverTimerRef.current) {
                clearTimeout(hoverTimerRef.current);
                hoverTimerRef.current = null;
            }
            if (leaveTimerRef.current) {
                clearTimeout(leaveTimerRef.current);
                leaveTimerRef.current = null;
            }
        };
    }, []);

    // Fetch data when page or filters change without double-fetching on filter-driven page resets
    useEffect(() => {
        if (prevFilterKeyRef.current !== null && prevFilterKeyRef.current !== filterKey) {
            prevFilterKeyRef.current = filterKey;
            if (page !== 1) {
                setPage(1);
                return;
            }
        } else {
            prevFilterKeyRef.current = filterKey;
        }

        if (accountId !== null) {
            void fetchTickets(page);
        }
    }, [accountId, fetchTickets, filterKey, page]);

    const updateTicket = async (ticketId: number, payload: Record<string, string | number | boolean | null>) => {
        const token = localStorage.getItem('token');
        const response = await fetch(`/api/tickets/${ticketId}`, {
            method: 'PATCH',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify(payload),
        });
        if (!response.ok) throw new Error('更新工单失败');
    };

    const handleRowCategoryChange = async (ticket: Ticket, nextCategory: string) => {
        setError(null);
        try {
            await updateTicket(ticket.id, { category: nextCategory });
            setTickets(prev => prev.map(t => (
                t.id === ticket.id
                    ? { ...t, category: nextCategory, email: t.email ? { ...t.email, category: nextCategory } : t.email }
                    : t
            )));
        } catch (err) {
            console.error(err);
            setError(err instanceof Error ? err.message : '更新分类失败');
        }
    };

    const handleRowHandlingStatusChange = async (ticket: Ticket, nextStatus: string) => {
        setError(null);
        try {
            await updateTicket(ticket.id, { handlingStatus: nextStatus });
            setTickets(prev => prev.map(t => (
                t.id === ticket.id
                    ? { ...t, email: t.email ? { ...t.email, handlingStatus: nextStatus as HandlingStatus } : t.email }
                    : t
            )));
        } catch (err) {
            console.error(err);
            setError(err instanceof Error ? err.message : '更新处理状态失败');
        }
    };

    const getHandlingStatusName = (value: string | null | undefined) => {
        const map: Record<string, string> = {
            replied_closed: '回复-完结',
            replied_followup: '回复-跟进',
            pending_verification: '等待核实',
            on_hold: '挂起',
        };
        return value ? (map[value] || value) : '未设置';
    };

    const getCategoryName = (categoryName: string) => {
        const category = categories.find(c => c.name === categoryName);
        return category?.displayName || categoryName || '未分类';
    };

    const formatDate = (dateString: string) => {
        const date = new Date(dateString);
        return date.toLocaleDateString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    };

    // Translate preview when hoveredTicket changes (with AbortController + in-memory cache)
    useEffect(() => {
        const preview = hoveredTicket?.email?.preview;
        const emailId = hoveredTicket?.email?.id;
        if (!preview || !emailId) {
            setTranslatedPreview(null);
            setIsTranslating(false);
            return;
        }

        const cached = previewTranslationCacheRef.current.get(emailId);
        if (cached !== undefined) {
            setTranslatedPreview(cached);
            setIsTranslating(false);
            return;
        }

        const controller = new AbortController();

        const translatePreview = async () => {
            setIsTranslating(true);
            setTranslatedPreview(null);

            try {
                const token = localStorage.getItem('token');
                const previewText = preview.substring(0, 1200);

                const response = await fetch('/api/translate', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${token}`,
                    },
                    body: JSON.stringify({
                        text: previewText,
                        emailId,
                    }),
                    signal: controller.signal,
                });

                if (controller.signal.aborted) return;

                if (response.ok) {
                    const data = await response.json();
                    if (controller.signal.aborted) return;

                    // Handle structured translation response: { translation: [...segments...], isStructured: true }
                    if (data.translation) {
                        let translatedText = '';
                        if (Array.isArray(data.translation)) {
                            // Structured format: extract all translated texts
                            translatedText = data.translation
                                .map((seg: { translated?: string }) => seg.translated || '')
                                .join('\n\n');
                        } else if (typeof data.translation === 'string') {
                            translatedText = data.translation;
                        }

                        if (translatedText) {
                            previewTranslationCacheRef.current.set(emailId, translatedText);
                            setTranslatedPreview(translatedText);
                        }
                    }
                } else {
                    const errorText = await response.text();
                    console.error('[Translation] API error:', errorText);
                }
            } catch (error) {
                if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) return;
                console.error('[Translation] Failed:', error);
            } finally {
                if (!controller.signal.aborted) {
                    setIsTranslating(false);
                }
            }
        };

        void translatePreview();
        return () => { controller.abort(); };
    }, [hoveredTicket]);

    // Email preview hover handlers
    const handleSubjectMouseEnter = (e: React.MouseEvent<HTMLDivElement>, ticket: Ticket) => {
        // Cancel any pending hide
        if (leaveTimerRef.current) {
            clearTimeout(leaveTimerRef.current);
            leaveTimerRef.current = null;
        }
        if (hoverTimerRef.current) {
            clearTimeout(hoverTimerRef.current);
        }
        // Capture rect immediately since React synthetic events are recycled
        const rect = e.currentTarget.getBoundingClientRect();
        hoverTimerRef.current = setTimeout(() => {
            // Position tooltip: to the right of table, or overlay if not enough space
            const tooltipWidth = 580;
            const tooltipHeight = 500;
            const viewportWidth = window.innerWidth;
            const viewportHeight = window.innerHeight;
            const margin = 20;

            // Try to position to the right of the clicked row
            let left = rect.right + margin;
            if (left + tooltipWidth > viewportWidth - margin) {
                // Not enough space on right, position in center-right area
                left = Math.max(margin, viewportWidth - tooltipWidth - margin);
            }

            // Vertically center relative to the row, but keep in viewport
            let top = rect.top - (tooltipHeight / 2) + (rect.height / 2);
            top = Math.max(margin, Math.min(top, viewportHeight - tooltipHeight - margin));

            setTooltipPosition({ top, left });
            setHoveredTicket(ticket);
            console.log('[Preview] Showing preview for ticket:', ticket.id, 'email:', ticket.email?.id);
        }, 300);
    };

    const handleSubjectMouseLeave = () => {
        if (hoverTimerRef.current) {
            clearTimeout(hoverTimerRef.current);
            hoverTimerRef.current = null;
        }
        // Delay hiding to allow mouse to travel to tooltip
        leaveTimerRef.current = setTimeout(() => {
            setHoveredTicket(null);
        }, 150);
    };

    const handleTooltipMouseEnter = () => {
        // Cancel pending hide when mouse enters tooltip
        if (leaveTimerRef.current) {
            clearTimeout(leaveTimerRef.current);
            leaveTimerRef.current = null;
        }
    };

    const handleTooltipMouseLeave = () => {
        // Hide tooltip when mouse leaves
        setHoveredTicket(null);
    };

    const handleViewEmailDetail = (emailId: number) => {
        // Navigate to mail module with emailId param - Shell will auto-select the email
        setHoveredTicket(null); // Close tooltip
        window.open(`/?emailId=${emailId}`, '_blank', 'noopener,noreferrer');
    };

    return (
        <div className="content-wrapper">
            <header className="content-header">
                <div>
                    <h1>邮件工单</h1>
                    <p className="subtitle">工单管理与跟踪</p>
                </div>
                <div className="header-actions">
                    <button className="btn-refresh" onClick={() => void fetchTickets()} disabled={loading}>
                        <RefreshCw size={16} className={loading ? 'spin' : ''} />
                        刷新
                    </button>
                </div>
            </header>

            {/* Filters */}
            <div className="filters-bar">
                {/* Handling Status Filter (处理状态) */}
                <div className="filter-group" ref={handlingStatusDropdownRef}>
                    <div className="custom-dropdown-container">
                        <button
                            className={`custom-select-trigger ${handlingStatusFilter ? 'active' : ''}`}
                            onClick={() => setShowHandlingStatusDropdown(!showHandlingStatusDropdown)}
                        >
                            <Clock size={14} style={{ color: handlingStatusFilter ? 'var(--text-primary)' : 'var(--text-muted)' }} />
                            <span className="custom-select-label">
                                {handlingStatusFilter ? getHandlingStatusName(handlingStatusFilter) : '状态'}
                            </span>
                            <ChevronDown size={14} className={`chevron ${showHandlingStatusDropdown ? 'rotated' : ''}`} />
                        </button>

                        {showHandlingStatusDropdown && (
                            <div className="custom-dropdown-menu">
                                <div className="custom-dropdown-header">选择状态</div>
                                <div className="custom-dropdown-list">
                                    <button
                                        className={`custom-dropdown-item ${!handlingStatusFilter ? 'selected' : ''}`}
                                        onClick={() => {
                                            setHandlingStatusFilter('');
                                            setShowHandlingStatusDropdown(false);
                                        }}
                                    >
                                        <span>全部</span>
                                        {!handlingStatusFilter && <Check size={14} className="custom-check-icon" />}
                                    </button>
                                    {[
                                        { value: 'replied_closed', label: '回复-完结', icon: CheckCircle, className: 'status-resolved' },
                                        { value: 'replied_followup', label: '回复-跟进', icon: Clock, className: 'status-progress' },
                                        { value: 'pending_verification', label: '等待核实', icon: AlertCircle, className: 'status-info' },
                                        { value: 'on_hold', label: '挂起', icon: Pause, className: 'status-closed' }
                                    ].map(item => (
                                        <button
                                            key={item.value}
                                            className={`custom-dropdown-item ${handlingStatusFilter === item.value ? 'selected' : ''}`}
                                            onClick={() => {
                                                setHandlingStatusFilter(item.value);
                                                setShowHandlingStatusDropdown(false);
                                            }}
                                        >
                                            <item.icon size={14} className={item.className} />
                                            <span>{item.label}</span>
                                            {handlingStatusFilter === item.value && <Check size={14} className="custom-check-icon" />}
                                        </button>
                                    ))}
                                </div>
                            </div>
                        )}
                    </div>
                </div>

                <div className="filter-group" ref={categoryDropdownRef}>
                    <div className="custom-dropdown-container">
                        <button
                            className={`custom-select-trigger ${categoryFilter ? 'active' : ''}`}
                            onClick={() => setShowCategoryDropdown(!showCategoryDropdown)}
                        >
                            <Tag size={14} style={{ color: categoryFilter ? 'var(--text-primary)' : 'var(--text-muted)' }} />

                            {/* Color Dot if specific category selected */}
                            {categoryFilter && (() => {
                                const cat = categories.find(c => c.name === categoryFilter);
                                return cat ? (
                                    <span
                                        className="custom-color-dot"
                                        style={{ backgroundColor: cat.color || '#808080' }}
                                    />
                                ) : null;
                            })()}

                            <span className="custom-select-label">
                                {categoryFilter ? getCategoryName(categoryFilter) : '全部类型'}
                            </span>

                            <ChevronDown
                                size={14}
                                className={`chevron ${showCategoryDropdown ? 'rotated' : ''}`}
                            />
                        </button>

                        {showCategoryDropdown && (
                            <div className="custom-dropdown-menu">
                                <div className="custom-dropdown-header">选择问题分类</div>
                                <div className="custom-dropdown-list">
                                    <button
                                        className={`custom-dropdown-item ${!categoryFilter ? 'selected' : ''}`}
                                        onClick={() => {
                                            setCategoryFilter('');
                                            setShowCategoryDropdown(false);
                                        }}
                                    >
                                        <Tag size={14} style={{ opacity: 0.5 }} />
                                        <span>全部类型</span>
                                        {!categoryFilter && <Check size={14} className="custom-check-icon" />}
                                    </button>

                                    {categories.map(cat => (
                                        <button
                                            key={cat.id}
                                            className={`custom-dropdown-item ${categoryFilter === cat.name ? 'selected' : ''}`}
                                            onClick={() => {
                                                setCategoryFilter(cat.name);
                                                setShowCategoryDropdown(false);
                                            }}
                                        >
                                            <span
                                                className="custom-color-dot"
                                                style={{ backgroundColor: cat.color || '#808080' }}
                                            />
                                            <span>{cat.displayName}</span>
                                            {categoryFilter === cat.name && <Check size={14} className="custom-check-icon" />}
                                        </button>
                                    ))}
                                </div>
                            </div>
                        )}
                    </div>
                </div>

                {/* Agent Filter (客服) */}
                <div className="filter-group" ref={agentDropdownRef}>
                    <div className="custom-dropdown-container">
                        <button
                            className={`custom-select-trigger ${assignedToFilter ? 'active' : ''}`}
                            onClick={() => setShowAgentDropdown(!showAgentDropdown)}
                        >
                            <User size={14} style={{ color: assignedToFilter ? 'var(--text-primary)' : 'var(--text-muted)' }} />
                            <span className="custom-select-label">
                                {assignedToFilter
                                    ? agents.find(a => a.id.toString() === assignedToFilter)?.displayName || '处理人'
                                    : '全部处理人'}
                            </span>
                            <ChevronDown
                                size={14}
                                className={`chevron ${showAgentDropdown ? 'rotated' : ''}`}
                            />
                        </button>

                        {showAgentDropdown && (
                            <div className="custom-dropdown-menu">
                                <div className="custom-dropdown-header">选择处理人</div>
                                <div className="custom-dropdown-list">
                                    <button
                                        className={`custom-dropdown-item ${!assignedToFilter ? 'selected' : ''}`}
                                        onClick={() => {
                                            setAssignedToFilter('');
                                            setShowAgentDropdown(false);
                                        }}
                                    >
                                        <User size={14} style={{ opacity: 0.5 }} />
                                        <span>全部处理人</span>
                                        {!assignedToFilter && <Check size={14} className="custom-check-icon" />}
                                    </button>

                                    {agents.map(agent => (
                                        <button
                                            key={agent.id}
                                            className={`custom-dropdown-item ${assignedToFilter === agent.id.toString() ? 'selected' : ''}`}
                                            onClick={() => {
                                                setAssignedToFilter(agent.id.toString());
                                                setShowAgentDropdown(false);
                                            }}
                                        >
                                            <User size={14} />
                                            <span>{agent.displayName}</span>
                                            {assignedToFilter === agent.id.toString() && <Check size={14} className="custom-check-icon" />}
                                        </button>
                                    ))}
                                </div>
                            </div>
                        )}
                    </div>
                </div>

                {/* Sender Filter (发件人) */}
                <div className="filter-group filter-input-group">
                    <AtSign size={14} className="filter-icon" />
                    <input
                        type="text"
                        className="filter-input"
                        placeholder="搜索发件人..."
                        value={senderFilter}
                        onChange={(e) => setSenderFilter(e.target.value)}
                    />
                    {senderFilter && (
                        <button className="filter-clear-btn" onClick={() => setSenderFilter('')}>
                            <X size={12} />
                        </button>
                    )}
                </div>

                {/* Content Filter (内容) */}
                <div className="filter-group filter-input-group">
                    <Search size={14} className="filter-icon" />
                    <input
                        type="text"
                        className="filter-input"
                        placeholder="搜索内容..."
                        value={contentFilter}
                        onChange={(e) => setContentFilter(e.target.value)}
                    />
                    {contentFilter && (
                        <button className="filter-clear-btn" onClick={() => setContentFilter('')}>
                            <X size={12} />
                        </button>
                    )}
                </div>

                {/* Date Range Filter (日期) */}
                <div className="filter-group filter-date-group ticket-date-filter">
                    <DateRangePicker
                        startDate={dateFromFilter}
                        endDate={dateToFilter}
                        onChange={(start, end) => {
                            setDateFromFilter(start);
                            setDateToFilter(end);
                        }}
                        align="right"
                        variant="compact"
                    />
                </div>

                {/* Notes Filter (备注) */}
                <div className="filter-group" ref={notesDropdownRef}>
                    <div className="custom-dropdown-container">
                        <button
                            className={`custom-select-trigger ${hasNotesFilter ? 'active' : ''}`}
                            onClick={() => setShowNotesDropdown(!showNotesDropdown)}
                        >
                            <StickyNote size={14} style={{ color: hasNotesFilter ? 'var(--text-primary)' : 'var(--text-muted)' }} />
                            <span className="custom-select-label">
                                {hasNotesFilter === 'yes' ? '有备注' : hasNotesFilter === 'no' ? '无备注' : '备注'}
                            </span>
                            <ChevronDown size={14} className={`chevron ${showNotesDropdown ? 'rotated' : ''}`} />
                        </button>

                        {showNotesDropdown && (
                            <div className="custom-dropdown-menu">
                                <div className="custom-dropdown-header">筛选备注</div>
                                <div className="custom-dropdown-list">
                                    <button
                                        className={`custom-dropdown-item ${!hasNotesFilter ? 'selected' : ''}`}
                                        onClick={() => {
                                            setHasNotesFilter('');
                                            setShowNotesDropdown(false);
                                        }}
                                    >
                                        <span>全部</span>
                                        {!hasNotesFilter && <Check size={14} className="custom-check-icon" />}
                                    </button>
                                    <button
                                        className={`custom-dropdown-item ${hasNotesFilter === 'yes' ? 'selected' : ''}`}
                                        onClick={() => {
                                            setHasNotesFilter('yes');
                                            setShowNotesDropdown(false);
                                        }}
                                    >
                                        <CheckCircle size={14} className="status-resolved" />
                                        <span>有备注</span>
                                        {hasNotesFilter === 'yes' && <Check size={14} className="custom-check-icon" />}
                                    </button>
                                    <button
                                        className={`custom-dropdown-item ${hasNotesFilter === 'no' ? 'selected' : ''}`}
                                        onClick={() => {
                                            setHasNotesFilter('no');
                                            setShowNotesDropdown(false);
                                        }}
                                    >
                                        <AlertCircle size={14} className="status-info" />
                                        <span>无备注</span>
                                        {hasNotesFilter === 'no' && <Check size={14} className="custom-check-icon" />}
                                    </button>
                                </div>
                            </div>
                        )}
                    </div>
                </div>

                <div className="filter-stats">
                    共 <strong>{total}</strong> 条工单
                </div>
            </div>

            {/* Tickets Table */}
            {error ? (
                <div className="error-state">
                    <AlertCircle size={24} />
                    <p>{error}</p>
                    <button onClick={() => void fetchTickets()}>重试</button>
                </div>
            ) : loading ? (
                <div className="loading-state">
                    <RefreshCw size={24} className="spin" />
                    <p>加载中...</p>
                </div>
            ) : tickets.length === 0 ? (
                <div className="empty-state">
                    <FileText size={48} />
                    <p>暂无工单数据</p>
                </div>
            ) : (
                <div className="tickets-table-container">
                    <table className="tickets-table">
                        <thead>
                            <tr>
                                <th>ID</th>
                                <th>邮件主题</th>
                                <th>发件人</th>
                                <th>分类</th>
                                <th>状态</th>
                                <th>处理人</th>
                                <th>时间</th>
                            </tr>
                        </thead>
                        <tbody>
                            {tickets.map(ticket => (
                                <tr key={ticket.id}>
                                    <td className="col-id">#{ticket.id}</td>
                                    <td className="col-subject">
                                        <div
                                            className="subject-with-badge"
                                            onMouseEnter={(e) => handleSubjectMouseEnter(e, ticket)}
                                            onMouseLeave={handleSubjectMouseLeave}
                                        >
                                            <span>{ticket.email?.subject || '(No Subject)'}</span>
                                            {!ticket.email?.isForwarded && ['replied_closed', 'replied_followup'].includes(ticket.email?.handlingStatus || '') && (
                                                <span className="replied-badge"><Check size={12} aria-hidden /> 已回复</span>
                                            )}
                                            {ticket.email?.isForwarded && (
                                                <span className="forwarded-badge"><ArrowUpRight size={12} aria-hidden /> 已转发</span>
                                            )}
                                            {/* 等待核实 */}
                                            {!ticket.email?.isForwarded && ticket.email?.handlingStatus === 'pending_verification' && (
                                                <span className="pending-badge"><Clock size={12} aria-hidden /> 等待核实</span>
                                            )}
                                            {/* 搁置 */}
                                            {!ticket.email?.isForwarded && ticket.email?.handlingStatus === 'on_hold' && (
                                                <span className="onhold-badge"><Pause size={12} aria-hidden /> 搁置</span>
                                            )}
                                            {!ticket.email?.isForwarded && !ticket.email?.handlingStatus && isHandledByReplyProcess(ticket.email) && (
                                                <span className="replied-badge"><Check size={12} aria-hidden /> 已处理</span>
                                            )}
                                            {(ticket.email?.hasNotes || ticket.email?.notes?.trim() || ticket.email?.senderNotePreview?.trim()) && (
                                                <span className="notes-badge"><StickyNote size={12} aria-hidden /> 已备注</span>
                                            )}
                                        </div>
                                    </td>
                                    <td className="col-from">
                                        <EmailCopyCell rawFrom={ticket.email?.from} />
                                    </td>
                                    <td className="col-category">
                                        <CategorySelector
                                            value={ticket.category || null}
                                            onChange={(next) => handleRowCategoryChange(ticket, next)}
                                            disabled={!canManage}
                                            categories={categories}
                                        />
                                    </td>
                                    <td className="col-status">
                                        <StatusSelector
                                            value={ticket.email?.handlingStatus || null}
                                            onChange={(next) => handleRowHandlingStatusChange(ticket, next)}
                                            disabled={!canManage}
                                        />
                                    </td>
                                    <td className="col-assignee">
                                        {ticket.handler ? (
                                            <span className="assignee-name">
                                                {ticket.handler.displayName}
                                            </span>
                                        ) : (
                                            <span className="unassigned">未分配</span>
                                        )}
                                    </td>
                                    <td className="col-date">
                                        {formatDate(ticket.receivedAt)}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}

            {/* Pagination Footer */}
            {!loading && !error && tickets.length > 0 && (
                <div className="pagination-footer">
                    <div className="pagination-info">
                        共 <strong>{total}</strong> 条记录，第 {page} / {totalPages} 页
                    </div>

                    <div className="pagination-controls">
                        <select
                            className="page-size-select"
                            value={pageSize}
                            onChange={(e) => setPageSize(Number(e.target.value))}
                        >
                            <option value={15}>15条/页</option>
                            <option value={30}>30条/页</option>
                            <option value={50}>50条/页</option>
                            <option value={100}>100条/页</option>
                        </select>

                        <button
                            className="btn-page"
                            disabled={page <= 1}
                            onClick={() => setPage(p => p - 1)}
                        >
                            上一页
                        </button>

                        <button
                            className="btn-page"
                            disabled={page >= totalPages}
                            onClick={() => setPage(p => p + 1)}
                        >
                            下一页
                        </button>
                    </div>
                </div>
            )}

            {/* Email Preview Tooltip */}
            {hoveredTicket && (
                <div
                    ref={tooltipRef}
                    className="email-preview-tooltip"
                    style={{
                        position: 'fixed',
                        top: tooltipPosition.top,
                        left: tooltipPosition.left,
                    }}
                    onMouseEnter={handleTooltipMouseEnter}
                    onMouseLeave={handleTooltipMouseLeave}
                >
                    <div className="preview-header">
                        <span className="preview-subject">{hoveredTicket.email?.subject || '(No Subject)'}</span>
                    </div>
                    <div className="preview-meta">
                        <div className="meta-row">
                            <span className="meta-label">发件人：</span>
                            <span className="meta-value">{hoveredTicket.email?.from || '-'}</span>
                        </div>
                        <div className="meta-row">
                            <span className="meta-label">时间：</span>
                            <span className="meta-value">{hoveredTicket.email?.receivedAt ? formatDate(hoveredTicket.email.receivedAt) : '-'}</span>
                        </div>
                        {hoveredTicket.email?.senderNotePreview?.trim() && (
                            <div className="meta-row notes-row">
                                <span className="meta-label">客户备注：</span>
                                <span className="meta-value notes-value">{hoveredTicket.email.senderNotePreview}</span>
                            </div>
                        )}
                        {hoveredTicket.email?.notes?.trim() && (
                            <div className="meta-row notes-row">
                                <span className="meta-label">本封备注：</span>
                                <span className="meta-value notes-value">{hoveredTicket.email.notes}</span>
                            </div>
                        )}
                    </div>
                    <div className="preview-body">
                        <div className="preview-original">
                            <span className="preview-label">原文</span>
                            <div className="preview-text">
                                {(hoveredTicket.email?.preview || '暂无预览').substring(0, 1200)}
                                {(hoveredTicket.email?.preview?.length || 0) > 1200 && '...'}
                            </div>
                        </div>
                        <div className="preview-translation">
                            <span className="preview-label">中文翻译</span>
                            <div className="preview-text">
                                {isTranslating ? (
                                    <span className="translating-hint"><Loader2 className="spinning" size={12} aria-hidden /> 翻译中...</span>
                                ) : translatedPreview ? (
                                    String(translatedPreview).substring(0, 1200)
                                ) : (
                                    <span className="translating-hint">无翻译</span>
                                )}
                            </div>
                        </div>
                    </div>
                    <div className="preview-actions">
                        <button
                            className="preview-view-btn"
                            onClick={() => hoveredTicket.email?.id && handleViewEmailDetail(hoveredTicket.email.id)}
                        >
                            查看详情
                        </button>
                    </div>
                </div>
            )}
        </div>
    );
}
