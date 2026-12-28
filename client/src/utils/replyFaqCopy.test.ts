import { describe, expect, it } from 'vitest';
import type { ReplyFaqItem } from '../api/client';
import {
    buildDefaultCopyReplacements,
    buildFaqCopyPlan,
    buildReplacementPreviewSegments,
    normalizeCopyReplacementRules,
} from './replyFaqCopy';

function makeFaq(overrides: Partial<ReplyFaqItem> & { id: number; title: string; body: string }): ReplyFaqItem {
    return {
        accountId: 1,
        category: '退款',
        bodyZh: null,
        keywords: [],
        sortOrder: 0,
        enabled: true,
        metadata: {},
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        account: null,
        creator: null,
        updater: null,
        ...overrides,
    };
}

describe('replyFaqCopy helpers', () => {
    it('builds safe default replacements and skips public email domains and short codes', () => {
        const rules = buildDefaultCopyReplacements(
            { email: 'contact@alpha.example.com', externalCode: 'ALPHA' },
            { email: 'support@beta.example.com', externalCode: 'BETA' },
        );
        expect(rules).toEqual([
            { from: 'ALPHA', to: 'BETA' },
            { from: 'contact@alpha.example.com', to: 'support@beta.example.com' },
            { from: 'alpha.example.com', to: 'beta.example.com' },
        ]);

        // Public email domain & <3-char externalCode must NOT be auto-filled
        const safeRules = buildDefaultCopyReplacements(
            { email: 'help@gmail.com', externalCode: 'AI' },
            { email: 'support@beta.example.com', externalCode: 'BETA' },
        );
        expect(safeRules).toEqual([]);
    });

    it('dedupes duplicate rules keeping last and applies single-pass longest-first literal replacements', () => {
        const normalized = normalizeCopyReplacementRules([
            { from: 'ALPHA', to: 'OLD' },
            { from: 'alpha', to: 'BETA' },
            { from: '   ', to: 'ignored' },
        ]);
        expect(normalized).toEqual([{ from: 'alpha', to: 'BETA' }]);

        const segments = buildReplacementPreviewSegments(
            '访问 https://alpha.example.com 或联系 contact@alpha.example.com ($10)',
            [
                { from: 'alpha.example.com', to: 'beta.example.com' },
                { from: 'contact@alpha.example.com', to: 'support@beta.example.com' },
                { from: '$10', to: '$&20' },
            ],
        );
        expect(segments.map(s => s.text).join('')).toBe(
            '访问 https://beta.example.com 或联系 support@beta.example.com ($&20)',
        );
    });

    it('simulates duplicates, intra-batch collisions, bodyZh preview, URL warnings, and validation errors', () => {
        const sourceItems = [
            makeFaq({
                id: 1,
                title: 'ALPHA 退款',
                body: 'english body',
                bodyZh: '请联系 https://alpha.example.com/user-center 里的 ALPHA 客服',
                keywords: ['ALPHA'],
            }),
            makeFaq({
                id: 2,
                title: 'BETA 退款',
                body: '和第一条替换后撞名',
            }),
            makeFaq({
                id: 3,
                title: '已有标题',
                body: '和目标业务线撞名',
            }),
            makeFaq({
                id: 4,
                title: 'ALPHA',
                body: '正文正常',
            }),
        ];
        const targetItems = [
            makeFaq({ id: 99, accountId: 13, title: '已有标题', body: 'target' }),
        ];

        const skipPlan = buildFaqCopyPlan(
            sourceItems,
            new Set([1, 2, 3]),
            [
                { from: 'ALPHA', to: 'BETA' },
                { from: 'alpha.example.com', to: 'beta.example.com' },
            ],
            targetItems,
            'skip',
        );

        expect(skipPlan.selectedCount).toBe(3);
        expect(skipPlan.willCreateCount).toBe(1);
        expect(skipPlan.willSkipCount).toBe(2); // #2 intra-batch collision + #3 target collision
        expect(skipPlan.urlWarningCount).toBe(1);
        expect(skipPlan.previewById.get(1)?.replacedDisplayBody).toBe(
            '请联系 https://beta.example.com/user-center 里的 BETA 客服',
        );
        expect(skipPlan.ruleHitFaqCounts.get('alpha')).toBe(1);

        // Keep mode creates all 3 with unique suffix
        const keepPlan = buildFaqCopyPlan(
            sourceItems,
            new Set([1, 2, 3]),
            [{ from: 'ALPHA', to: 'BETA' }],
            targetItems,
            'keep',
        );
        expect(keepPlan.willCreateCount).toBe(3);
        expect(keepPlan.previewById.get(2)?.finalTitle).toBe('BETA 退款 (副本)');
        expect(keepPlan.previewById.get(3)?.finalTitle).toBe('已有标题 (副本)');

        // Removing entire title triggers validationError
        const emptyTitlePlan = buildFaqCopyPlan(
            sourceItems,
            new Set([4]),
            [{ from: 'ALPHA', to: '' }],
            targetItems,
            'skip',
        );
        expect(emptyTitlePlan.invalidItems).toHaveLength(1);
        expect(emptyTitlePlan.invalidItems[0].validationError).toBe('替换后标题为空');
    });
});
