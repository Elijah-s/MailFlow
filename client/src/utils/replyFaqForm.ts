import type { ReplyFaqItem, ReplyFaqUpsertPayload } from '../api/client';

export type ReplyFaqWorkspaceMode = 'idle' | 'create' | 'edit';

export interface ReplyFaqWorkspaceState {
    mode: ReplyFaqWorkspaceMode;
    selectedId: number | null;
}

export interface ReplyFaqFormState {
    title: string;
    category: string;
    body: string;
    keywords: string;
    sortOrder: string;
    enabled: boolean;
    changeSummary: string;
}

export function createEmptyReplyFaqForm(): ReplyFaqFormState {
    return {
        title: '',
        category: '',
        body: '',
        keywords: '',
        sortOrder: '0',
        enabled: true,
        changeSummary: '',
    };
}

export function getReplyFaqBody(item: ReplyFaqItem) {
    return item.bodyZh || item.body;
}

export function createReplyFaqFormFromItem(item: ReplyFaqItem): ReplyFaqFormState {
    return {
        title: item.title,
        category: item.category || '',
        body: getReplyFaqBody(item),
        keywords: item.keywords.join(', '),
        sortOrder: String(item.sortOrder ?? 0),
        enabled: item.enabled,
        changeSummary: '',
    };
}

export function createReplyFaqPayload(
    form: ReplyFaqFormState,
    accountId: number
): ReplyFaqUpsertPayload & { accountId: number } {
    return {
        accountId,
        title: form.title,
        category: form.category || null,
        body: form.body,
        bodyZh: null,
        keywords: form.keywords,
        sortOrder: Number.parseInt(form.sortOrder, 10) || 0,
        enabled: form.enabled,
        changeSummary: form.changeSummary || undefined,
    };
}

export function formatReplyFaqSnippet(text: string, maxLength = 92) {
    const normalized = String(text || '').replace(/\s+/g, ' ').trim();
    if (!normalized) return '暂无摘要';
    return normalized.length > maxLength ? `${normalized.slice(0, maxLength)}...` : normalized;
}

export function reconcileReplyFaqWorkspace(
    current: ReplyFaqWorkspaceState,
    items: Pick<ReplyFaqItem, 'id'>[],
    options: {
        preferredSelectedId?: number | null;
        initialAutoSelect?: boolean;
    } = {}
): ReplyFaqWorkspaceState {
    if (options.preferredSelectedId !== undefined) {
        const preferred = options.preferredSelectedId;
        if (preferred && items.some(item => item.id === preferred)) {
            return { mode: 'edit', selectedId: preferred };
        }
        if (preferred && current.mode === 'edit' && current.selectedId === preferred) {
            return current;
        }
        return current.mode === 'create'
            ? current
            : { mode: 'idle', selectedId: null };
    }

    if (current.mode === 'create') {
        return current;
    }

    if (current.mode === 'edit' && current.selectedId) {
        return current;
    }

    if (options.initialAutoSelect && items[0]) {
        return { mode: 'edit', selectedId: items[0].id };
    }

    return { mode: 'idle', selectedId: null };
}
