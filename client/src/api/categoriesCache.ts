import { API_BASE_URL, getAuthHeaders } from './shared';
import type { EmailCategory } from './types/mail';

interface CachedCategory extends EmailCategory {
    color?: string | null;
}

const CATEGORIES_CACHE_TTL_MS = 5 * 60 * 1000;

let cachedCategories: CachedCategory[] | null = null;
let cachedAt = 0;
let cachedToken: string | null = null;
let inFlightToken: string | null = null;
let inFlightPromise: Promise<CachedCategory[]> | null = null;

export function invalidateCategoriesCache(): void {
    cachedCategories = null;
    cachedAt = 0;
    cachedToken = null;
    inFlightToken = null;
    inFlightPromise = null;
}

export async function getCachedCategories(force = false): Promise<CachedCategory[]> {
    const token = typeof localStorage !== 'undefined' ? localStorage.getItem('token') : null;
    if (cachedToken !== null && token !== cachedToken) {
        invalidateCategoriesCache();
    }

    const now = Date.now();
    if (!force && cachedCategories !== null && now - cachedAt < CATEGORIES_CACHE_TTL_MS) {
        return cachedCategories;
    }

    if (!force && inFlightPromise && inFlightToken === token) {
        return inFlightPromise;
    }

    inFlightToken = token;
    let request: Promise<CachedCategory[]> | null = null;
    request = (async (): Promise<CachedCategory[]> => {
        try {
            const response = await fetch(`${API_BASE_URL}/categories`, {
                headers: getAuthHeaders(),
            });
            if (!response.ok) {
                const error = await response.json().catch(() => ({}));
                throw new Error((error as { error?: string }).error || '获取问题类型失败');
            }
            const data = (await response.json()) as CachedCategory[];
            cachedCategories = Array.isArray(data) ? data : [];
            cachedAt = Date.now();
            cachedToken = token;
            return cachedCategories;
        } finally {
            if (inFlightPromise === request) {
                inFlightPromise = null;
                inFlightToken = null;
            }
        }
    })();

    inFlightPromise = request;
    return request;
}
