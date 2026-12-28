// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { BotNotificationBusinessLine } from '../../api/client';
import BusinessLineSelector from './BusinessLineSelector';

const businessLines: BotNotificationBusinessLine[] = [
    { id: 101, externalCode: 'ALPHA', displayName: 'Acme', operational: true },
    { id: 102, externalCode: 'OLD', displayName: 'OldLine', operational: false },
    { id: 103, externalCode: 'OFF', displayName: 'OffLine', operational: false },
];

afterEach(cleanup);

describe('BusinessLineSelector', () => {
    it('allows removing selected inactive or removed business lines but blocks adding inactive ones', () => {
        const onSelectedAccountIdsChange = vi.fn();

        render(<BusinessLineSelector
            mode="selected"
            selectedAccountIds={[101, 102, 999]}
            businessLines={businessLines}
            disabled={false}
            error={null}
            onModeChange={() => undefined}
            onSelectedAccountIdsChange={onSelectedAccountIdsChange}
        />);

        const selectedInactive = screen.getByLabelText(/OLD/) as HTMLInputElement;
        const selectedRemoved = screen.getByLabelText(/#999/) as HTMLInputElement;
        const unselectedInactive = screen.getByLabelText(/OFF/) as HTMLInputElement;

        expect(selectedInactive.checked).toBe(true);
        expect(selectedInactive.disabled).toBe(false);
        expect(selectedRemoved.checked).toBe(true);
        expect(selectedRemoved.disabled).toBe(false);
        expect(unselectedInactive.checked).toBe(false);
        expect(unselectedInactive.disabled).toBe(true);
        expect(screen.getAllByText(/不可用/).length).toBeGreaterThanOrEqual(2);

        fireEvent.click(selectedInactive);
        expect(onSelectedAccountIdsChange).toHaveBeenLastCalledWith([101, 999]);

        fireEvent.click(selectedRemoved);
        expect(onSelectedAccountIdsChange).toHaveBeenLastCalledWith([101, 102]);
    });
});
