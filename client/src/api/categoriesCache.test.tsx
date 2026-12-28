// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import { getCachedCategories, invalidateCategoriesCache } from './categoriesCache';
import CategorySelector from '../components/CategorySelector';

const MOCK_CATEGORIES = [
    { id: 1, name: 'billing', displayName: '账单与退款', color: '#3b82f6' },
    { id: 2, name: 'technical', displayName: '技术支持', color: '#10b981' },
];

beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('token', 'test-token');
    invalidateCategoriesCache();
});

afterEach(() => {
    cleanup();
    invalidateCategoriesCache();
    vi.unstubAllGlobals();
    localStorage.clear();
});

describe('categoriesCache and CategorySelector deduplication', () => {
    it('deduplicates concurrent getCachedCategories calls and caches results until invalidated', async () => {
        const fetchMock = vi.fn(async () => ({
            ok: true,
            json: async () => MOCK_CATEGORIES,
        }) as Response);
        vi.stubGlobal('fetch', fetchMock);

        const [first, second, third] = await Promise.all([
            getCachedCategories(),
            getCachedCategories(),
            getCachedCategories(),
        ]);

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(first).toEqual(MOCK_CATEGORIES);
        expect(second).toEqual(MOCK_CATEGORIES);
        expect(third).toEqual(MOCK_CATEGORIES);

        // Subsequent call hits TTL cache
        const fourth = await getCachedCategories();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fourth).toEqual(MOCK_CATEGORIES);

        // Invalidation forces a fresh request
        invalidateCategoriesCache();
        await getCachedCategories();
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('mounts many CategorySelector rows with at most 1 HTTP request when categories prop is omitted', async () => {
        const fetchMock = vi.fn(async () => ({
            ok: true,
            json: async () => MOCK_CATEGORIES,
        }) as Response);
        vi.stubGlobal('fetch', fetchMock);

        const rows = Array.from({ length: 25 }, (_, idx) => idx);
        const { getAllByText } = render(
            <div>
                {rows.map(idx => (
                    <CategorySelector key={idx} value="billing" onChange={() => {}} />
                ))}
            </div>,
        );

        await waitFor(() => {
            expect(getAllByText('账单与退款')).toHaveLength(25);
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('triggers 0 HTTP requests when categories prop is provided by parent', () => {
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);

        const { getByText } = render(
            <CategorySelector value="technical" categories={MOCK_CATEGORIES} onChange={() => {}} />,
        );

        expect(getByText('技术支持')).toBeTruthy();
        expect(fetchMock).not.toHaveBeenCalled();
    });
});
