import type { PageParams } from '../api/mail';
import type { EmailListItem, EmailPatch, EmailsPage } from '../api/types/mail';

export type LoadKind = 'initial' | 'refresh' | 'append';
export type PatchHandler = (patch: EmailPatch) => void;

export function hasNext(page: EmailsPage) {
    return page.nextCursor === undefined ? page.results.length < page.count : Boolean(page.nextCursor);
}

export function nextPage(page: EmailsPage) {
    return page.nextCursor ? { cursor: page.nextCursor, offset: 0 } : { offset: page.results.length };
}

export function mergeRows(previous: EmailListItem[], incoming: EmailListItem[]) {
    const rows = new Map(previous.map(row => [row.id, row]));
    for (const row of incoming) if (!rows.has(row.id)) rows.set(row.id, row);
    return [...rows.values()];
}

// Publish only a complete range. A failed second chunk must leave the old range intact.
export async function fetchRange<T extends EmailsPage>(
    size: number,
    fetchPage: (params: PageParams, previous?: T) => Promise<T>,
    signal: AbortSignal,
): Promise<T> {
    let page = await fetchPage({ limit: Math.min(size, 1000), offset: 0 });
    while (page.results.length < size && hasNext(page) && !signal.aborted) {
        const chunk = await fetchPage({ limit: Math.min(1000, size - page.results.length), ...nextPage(page) }, page);
        const results = mergeRows(page.results, chunk.results);
        if (results.length === page.results.length) throw new Error('邮件分页未返回新记录');
        page = { ...chunk, results };
    }
    return page;
}
