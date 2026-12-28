// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';

import CategoryStatsTable, { type CategoryStatsRow, type CategoryStatsTotal } from './CategoryStatsTable';

afterEach(cleanup);

function makeRow(overrides: Partial<CategoryStatsRow> = {}): CategoryStatsRow {
    return {
        category: 'refund',
        displayName: '退款',
        current: 4,
        previous: 2,
        changeRate: '+100.00%',
        ...overrides,
    };
}

describe('CategoryStatsTable', () => {
    it('shows overall people and repeat counts on the total row', () => {
        const total: CategoryStatsTotal = {
            current: 20,
            previous: 10,
            changeRate: '+25.00%',
            overall: {
                current: { uniqueSenders: 12, repeatSenderCount: 3, extraRepeatEmails: 5 },
                previous: { uniqueSenders: 7, repeatSenderCount: 1, extraRepeatEmails: 1 },
            },
        };

        render(<CategoryStatsTable rows={[makeRow()]} total={total} showShare />);

        const totalRow = screen.getByText('合计').closest('tr');
        expect(totalRow).toBeTruthy();
        expect(within(totalRow as HTMLElement).getByText('20')).toBeTruthy();
        expect(within(totalRow as HTMLElement).getByText('12')).toBeTruthy();
        expect(within(totalRow as HTMLElement).getByText('7')).toBeTruthy();
        expect(within(totalRow as HTMLElement).getByText('3 人，多出 5 封')).toBeTruthy();
        expect(within(totalRow as HTMLElement).getByText('100%')).toBeTruthy();
    });

    it('shows dashes on the total row when overall dedupe is missing', () => {
        const total: CategoryStatsTotal = {
            current: 20,
            previous: 10,
            changeRate: '+25.00%',
            overall: null,
        };

        render(<CategoryStatsTable rows={[makeRow()]} total={total} />);

        const totalRow = screen.getByText('合计').closest('tr') as HTMLElement;
        expect(within(totalRow).getAllByText('—')).toHaveLength(3);
    });

    it('shows dashes for people and repeat cells when a category has no dedupe stats', () => {
        const total: CategoryStatsTotal = {
            current: 20,
            previous: 10,
            changeRate: '+25.00%',
        };

        render(<CategoryStatsTable rows={[makeRow()]} total={total} />);

        const row = screen.getByText('退款').closest('tr') as HTMLElement;
        expect(within(row).getAllByText('—')).toHaveLength(3);
    });

    it('shows only the retention note under the type name', () => {
        const row = makeRow({
            retentionStats: {
                totalUsers: 5,
                directDisputeUsers: 1,
                retainableUsers: 4,
                retainedUsers: 3,
                lostUsers: 1,
                retentionRate: '75.0%',
            },
        });

        render(<CategoryStatsTable rows={[row]} total={{ current: 20, previous: 10, changeRate: '+25.00%' }} />);

        expect(screen.getByText(/挽留口径：5 位用户 \/ 4 封/)).toBeTruthy();
        expect(screen.getByText(/首封即争议的 1 人不计入/)).toBeTruthy();
        expect(screen.queryByText(/去重口径/)).toBeNull();
        expect(screen.queryByText(/统计概览/)).toBeNull();
    });

    it('expands and collapses a limited table', () => {
        const rows = Array.from({ length: 12 }, (_, index) => makeRow({
            category: `category-${index}`,
            displayName: `类型${String(index + 1).padStart(2, '0')}`,
        }));

        render(<CategoryStatsTable rows={rows} total={{ current: 40, previous: 20, changeRate: '+100.00%' }} limit={10} />);

        expect(screen.getAllByRole('row')).toHaveLength(12);
        expect(screen.queryByText('类型11')).toBeNull();

        fireEvent.click(screen.getByRole('button', { name: '展开全部（共 12 类）' }));

        expect(screen.getAllByRole('row')).toHaveLength(14);
        expect(screen.getByText('类型11')).toBeTruthy();

        fireEvent.click(screen.getByRole('button', { name: '收起' }));

        expect(screen.getAllByRole('row')).toHaveLength(12);
        expect(screen.queryByText('类型11')).toBeNull();
    });
});
