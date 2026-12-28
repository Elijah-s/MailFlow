import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type MailAccount, type SearchParams, type SearchResult } from '../../api/client';
import {
    isAbortError,
    parseActiveAccountContext,
    resolveInboxFolderForAccount,
} from './folderHelpers';
import type { SearchFilters, SearchMode } from './types';
import { fetchRange, hasNext, mergeRows, nextPage, type LoadKind, type PatchHandler } from '../mailPages';

const SEARCH_PAGE_SIZE = 100;

function createEmptySearchFilters(): SearchFilters {
    return {
        subject: '',
        from: '',
        to: '',
        dateFrom: '',
        dateTo: '',
        hasAttachment: false,
        unreadOnly: false,
        assignedTo: '',
        replyStatus: '',
        handlingStatus: '',
    };
}

function hasSearchCriteria(query: string, filters: SearchFilters) {
    return Boolean(
        query.trim()
        || filters.subject
        || filters.from
        || filters.to
        || filters.dateFrom
        || filters.dateTo
        || filters.hasAttachment
        || filters.unreadOnly
        || filters.assignedTo
        || filters.replyStatus
        || filters.handlingStatus
    );
}

function createSearchSignature(params: SearchParams, requestKind: 'base' | 'append') {
    return JSON.stringify({
        requestKind,
        params: Object.fromEntries(
            Object.entries(params)
                .filter(([, value]) => value !== undefined)
                .sort(([left], [right]) => left.localeCompare(right))
        ),
    });
}

function createSearchBaseSignature(params: SearchParams) {
    return createSearchSignature({ ...params, offset: undefined, cursor: undefined }, 'base');
}

interface SubmittedSearch {
    query: string;
    filters: SearchFilters;
    mode: SearchMode;
    params: SearchParams;
    scope: string;
}
interface UseShellMailSearchOptions {
    accounts: MailAccount[];
    activeFolder: string;
    canViewPersonnel?: boolean;
}

export function useShellMailSearch({ accounts, activeFolder, canViewPersonnel = true }: UseShellMailSearchOptions) {
    const [searchQuery, setSearchQuery] = useState('');
    const [searchMode, setSearchMode] = useState<SearchMode>('keyword');
    const [showSearchFilters, setShowSearchFilters] = useState(false);
    const [searchResults, setSearchResults] = useState<SearchResult | null>(null);
    const [isSearching, setIsSearching] = useState(false);
    const [searchError, setSearchError] = useState<LoadKind | null>(null);
    const [submitted, setSubmitted] = useState<SubmittedSearch | null>(null);
    const resultsRef = useRef<SearchResult | null>(null);
    const publish = useCallback((result: SearchResult | null) => {
        resultsRef.current = result;
        setSearchResults(result);
    }, []);
    const [isSearchingMore, setIsSearchingMore] = useState(false);
    const [searchFilters, setSearchFilters] = useState<SearchFilters>(createEmptySearchFilters);
    const [searchDropdownPos, setSearchDropdownPos] = useState<{ top: number; left: number } | null>(null);
    const [filterAgents, setFilterAgents] = useState<{ id: number; displayName: string }[]>([]);

    const searchContainerRef = useRef<HTMLDivElement>(null);
    const searchTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const searchAbortControllerRef = useRef<AbortController | null>(null);
    const searchRequestIdRef = useRef(0);
    const searchRequestSignatureRef = useRef<string | null>(null);
    const searchBaseSignatureRef = useRef<string | null>(null);
    const searchScopeRef = useRef(activeFolder);

    // Load historical & active handlers for assignee search filter dropdown
    useEffect(() => {
        if (!canViewPersonnel) {
            setFilterAgents([]);
            return;
        }
        const controller = new AbortController();
        const loader = typeof api.getHandlers === 'function' ? api.getHandlers : api.getAgents;
        loader({ signal: controller.signal })
            .then(list => {
                if (!controller.signal.aborted) setFilterAgents(list);
            })
            .catch(err => {
                if (!controller.signal.aborted && !isAbortError(err)) {
                    console.error(err);
                }
            });
        return () => {
            controller.abort();
        };
    }, [canViewPersonnel]);

    // Close search filters dropdown when clicking outside
    useEffect(() => {
        const handleClickOutside = (event: MouseEvent) => {
            if (searchContainerRef.current && !searchContainerRef.current.contains(event.target as Node)) {
                setShowSearchFilters(false);
            }
        };
        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, []);

    // Compute fixed position for search dropdown to escape sidebar overflow:hidden
    useEffect(() => {
        if (showSearchFilters && searchContainerRef.current) {
            const rect = searchContainerRef.current.getBoundingClientRect();
            setSearchDropdownPos({ top: rect.bottom + 4, left: rect.left });
        } else {
            setSearchDropdownPos(null);
        }
    }, [showSearchFilters]);

    const clearSearchTimer = useCallback(() => {
        if (!searchTimeoutRef.current) return;
        clearTimeout(searchTimeoutRef.current);
        searchTimeoutRef.current = null;
    }, []);

    const invalidateSearchRequest = useCallback(() => {
        clearSearchTimer();
        searchAbortControllerRef.current?.abort();
        searchAbortControllerRef.current = null;
        searchRequestIdRef.current += 1;
        searchRequestSignatureRef.current = null;
    }, [clearSearchTimer]);

    useEffect(() => () => {
        clearSearchTimer();
        searchAbortControllerRef.current?.abort();
        searchAbortControllerRef.current = null;
        searchRequestIdRef.current += 1;
        searchRequestSignatureRef.current = null;
        searchBaseSignatureRef.current = null;
    }, [clearSearchTimer]);

    const buildSearchParams = useCallback((query: string, filters: SearchFilters, mode: SearchMode = searchMode): SearchParams => {
        const params: SearchParams = {
            mode,
            limit: SEARCH_PAGE_SIZE,
            offset: 0,
        };
        const accountContext = parseActiveAccountContext(activeFolder);
        const hasWorkflowFilters = Boolean(filters.replyStatus || filters.handlingStatus || filters.assignedTo);

        if (query.trim()) params.q = query.trim();
        if (filters.subject) params.subject = filters.subject;
        if (filters.from) params.from = filters.from;
        if (filters.to) params.to = filters.to;
        if (filters.dateFrom) params.dateFrom = filters.dateFrom;
        if (filters.dateTo) params.dateTo = filters.dateTo;
        if (filters.hasAttachment) params.hasAttachment = true;
        if (filters.unreadOnly) params.isRead = false;
        if (filters.assignedTo) params.assignedTo = filters.assignedTo;
        if (filters.replyStatus === 'replied') params.isReplied = true;
        if (filters.replyStatus === 'unreplied') params.isReplied = false;
        if (filters.handlingStatus) params.handlingStatus = filters.handlingStatus;

        if (accountContext) {
            if (accountContext.accountId !== null) {
                params.accountId = accountContext.accountId;
            }
            params.folder = accountContext.folderName;

            // Workflow filters are defined around inbox processing, so keep them scoped to the current account's inbox.
            if (hasWorkflowFilters && accountContext.accountId !== null) {
                params.folder = resolveInboxFolderForAccount(accounts, accountContext.accountId);
            }
        }

        return params;
    }, [accounts, activeFolder, searchMode]);

    const runSearch = useCallback(async (criteria: SubmittedSearch, kind: LoadKind) => {
        const previous = resultsRef.current;
        const append = kind === 'append';
        const baseSignature = createSearchBaseSignature(criteria.params);
        if (kind !== 'initial' && searchBaseSignatureRef.current !== baseSignature) return;
        if (append && (!previous || !hasNext(previous))) return;
        if (kind === 'initial') {
            clearSearchTimer();
            publish(null);
            setSubmitted(criteria);
            searchBaseSignatureRef.current = baseSignature;
        }
        searchAbortControllerRef.current?.abort();
        const controller = new AbortController();
        searchAbortControllerRef.current = controller;
        const requestId = ++searchRequestIdRef.current;
        const size = kind === 'refresh' ? Math.max(SEARCH_PAGE_SIZE, previous?.results.length ?? 0) : SEARCH_PAGE_SIZE;
        const params = { ...criteria.params, ...(append && previous ? nextPage(previous) : { limit: Math.min(1000, size) }) };
        const signature = createSearchSignature(params, append ? 'append' : 'base');
        searchRequestSignatureRef.current = signature;
        setSearchError(null);
        setIsSearchingMore(append);
        setIsSearching(!append);
        const current = () => searchRequestIdRef.current === requestId
            && searchRequestSignatureRef.current === signature && searchBaseSignatureRef.current === baseSignature;
        const fetchPage = (page: SearchParams, prior?: SearchResult) => api.searchEmails({ ...criteria.params, ...page }, { signal: controller.signal, previous: prior });
        try {
            const result = kind === 'refresh' ? await fetchRange(size, fetchPage, controller.signal) : await fetchPage(params, append && previous ? previous : undefined);
            if (!current()) return;
            publish(append && resultsRef.current
                ? { ...result, results: mergeRows(resultsRef.current.results, result.results) } : result);
        } catch (error) {
            if (!current() || isAbortError(error)) return;
            console.error('Search failed');
            setSearchError(kind);
        } finally {
            if (current()) {
                searchAbortControllerRef.current = null;
                setIsSearchingMore(false);
                setIsSearching(false);
            }
        }
    }, [clearSearchTimer, publish]);

    const clearResults = useCallback(() => {
        invalidateSearchRequest();
        searchBaseSignatureRef.current = null;
        setSubmitted(null);
        publish(null);
        setSearchError(null);
        setIsSearching(false);
        setIsSearchingMore(false);
    }, [invalidateSearchRequest, publish]);

    const executeSearch = useCallback((query: string, filters: SearchFilters, mode = searchMode) => {
        if (!hasSearchCriteria(query, filters)) return clearResults();
        void runSearch({ query, filters, mode, scope: activeFolder, params: buildSearchParams(query, filters, mode) }, 'initial');
    }, [activeFolder, buildSearchParams, clearResults, runSearch, searchMode]);

    useEffect(() => {
        if (searchScopeRef.current === activeFolder) return;
        searchScopeRef.current = activeFolder;
        const pending = searchTimeoutRef.current !== null;
        invalidateSearchRequest();
        if (pending) executeSearch(searchQuery, searchFilters);
        else if (submitted) executeSearch(submitted.query, submitted.filters, submitted.mode);
    }, [activeFolder, executeSearch, invalidateSearchRequest, searchFilters, searchQuery, submitted]);

    const refreshActiveSearch = useCallback(() => {
        if (submitted?.scope === activeFolder) void runSearch(submitted, 'refresh');
    }, [activeFolder, runSearch, submitted]);

    const patchSearch: PatchHandler = patch => {
        const page = resultsRef.current;
        if (!submitted || submitted.scope !== activeFolder) return;
        const row = page?.results.find(item => item.id === patch.id);
        const params = submitted.params;
        if (page && row) {
            publish({ ...page, results: page.results.map(item => item === row ? { ...item, ...patch } : item) });
        }
        if ((params.isRead !== undefined && patch.isRead !== undefined && row?.isRead !== patch.isRead)
            || (params.assignedTo && patch.assignedTo !== undefined)
            || ((params.handlingStatus || params.isReplied !== undefined) && patch.handlingStatus !== undefined)
            || (params.folder && patch.folder !== undefined)
            || (searchAbortControllerRef.current && !isSearchingMore)) refreshActiveSearch();
    };

    const handleLoadMoreSearchResults = () => {
        if (submitted && !isSearching && !isSearchingMore) void runSearch(submitted, 'append');
    };
    const retrySearch = () => {
        if (submitted && searchError) void runSearch(submitted, searchError);
    };

    // Debounced search on query change
    const handleSearchQueryChange = (value: string) => {
        setSearchQuery(value);
        invalidateSearchRequest();
        setIsSearching(false);
        setIsSearchingMore(false);
        if (!hasSearchCriteria(value, searchFilters)) return clearResults();
        searchTimeoutRef.current = setTimeout(() => {
            searchTimeoutRef.current = null;
            void executeSearch(value, searchFilters);
        }, 300);
    };

    const handleSearchModeChange = (mode: SearchMode) => {
        if (mode === searchMode) return;
        setSearchMode(mode);
        invalidateSearchRequest();
        setIsSearching(false);
        setIsSearchingMore(false);
        if (hasSearchCriteria(searchQuery, searchFilters)) {
            executeSearch(searchQuery, searchFilters, mode);
        }
    };

    const handleFilterChange = (key: keyof SearchFilters, value: string | boolean) => {
        setSearchFilters(prev => ({ ...prev, [key]: value }));
    };

    const handleApplyFilters = () => {
        void executeSearch(searchQuery, searchFilters);
        setShowSearchFilters(false);
    };

    const handleResetFilters = () => {
        setSearchFilters(createEmptySearchFilters());
    };

    const resetSearchState = useCallback(() => {
        clearResults();
        setSearchQuery('');
        setSearchFilters(createEmptySearchFilters());
        setShowSearchFilters(false);
    }, [clearResults]);

    const syncSearchScope = useCallback((nextScope: string) => {
        searchScopeRef.current = nextScope;
    }, []);

    const handleClearSearch = () => {
        resetSearchState();
    };

    const hasActiveFilters = Boolean(
        searchFilters.subject || searchFilters.from || searchFilters.to ||
        searchFilters.dateFrom || searchFilters.dateTo ||
        searchFilters.hasAttachment || searchFilters.unreadOnly ||
        searchFilters.assignedTo || searchFilters.replyStatus || searchFilters.handlingStatus
    );

    return {
        searchQuery,
        searchMode,
        showSearchFilters,
        setShowSearchFilters,
        searchResults: submitted?.scope === activeFolder ? searchResults : null,
        searchActive: submitted !== null,
        searchError: submitted?.scope === activeFolder ? searchError : null,
        retrySearch,
        patchSearch,
        isSearching,
        isSearchingMore,
        searchFilters,
        searchContainerRef,
        searchDropdownPos,
        filterAgents,
        hasActiveFilters,
        refreshActiveSearch,
        handleLoadMoreSearchResults,
        handleSearchQueryChange,
        handleSearchModeChange,
        handleFilterChange,
        handleApplyFilters,
        handleResetFilters,
        resetSearchState,
        syncSearchScope,
        handleClearSearch,
    };
}
