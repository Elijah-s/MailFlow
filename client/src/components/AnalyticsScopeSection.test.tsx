// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import AnalyticsScopeSection from './AnalyticsScopeSection';
import { api, type AnalyticsScopesOverview } from '../api/client';

const sampleOverview: AnalyticsScopesOverview = {
    accounts: [
        { id: 1, email: 'alpha@example.com', externalCode: 'ALPHA', isActive: true },
        { id: 3, email: 'beta@example.com', externalCode: 'BETA', isActive: true },
    ],
    groups: [
        { id: 1, key: 'customer_service_default', name: '客服默认组', kind: 'customer_service', memberCount: 16, accountIds: [] },
        { id: 3, key: 'operations', name: '运营组', kind: 'operations', memberCount: 10, accountIds: [1] },
    ],
    users: [
        {
            id: 20,
            username: 'ops_alice',
            displayName: 'Alice',
            employeeId: 'E1001',
            primaryGroupId: 3,
            primaryGroupName: '运营组',
            directAccountIds: [],
            inheritedAccountIds: [1],
            effectiveAccountIds: [1],
        },
    ],
};

describe('AnalyticsScopeSection', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        vi.spyOn(api, 'getAnalyticsScopes').mockResolvedValue(sampleOverview);
    });

    afterEach(() => {
        cleanup();
    });

    it('loads overview and allows superadmin to save group and user mailbox scopes', async () => {
        const updateGroupSpy = vi.spyOn(api, 'updateGroupAnalyticsScopes').mockResolvedValue({
            success: true,
            groupId: 3,
            accountIds: [1, 3],
        });
        const updateUserSpy = vi.spyOn(api, 'updateUserAnalyticsScopes').mockResolvedValue({
            success: true,
            userId: 20,
            accountIds: [3],
        });

        render(<AnalyticsScopeSection />);

        expect(await screen.findByText('运营组', { selector: 'strong' })).toBeTruthy();
        expect(screen.getByText('Alice')).toBeTruthy();

        const opsRow = screen.getByText('运营组', { selector: 'strong' }).closest('tr') as HTMLElement;
        const betaCheckbox = opsRow.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[1];
        fireEvent.click(betaCheckbox);
        const saveOpsBtn = opsRow.querySelector<HTMLButtonElement>('button.analytics-scope-save')!;
        expect(saveOpsBtn.disabled).toBe(false);
        fireEvent.click(saveOpsBtn);

        await waitFor(() => {
            expect(updateGroupSpy).toHaveBeenCalledWith(3, [1, 3]);
        });

        const aliceRow = screen.getByText('Alice').closest('tr') as HTMLElement;
        const aliceBetaCheckbox = aliceRow.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[1];
        fireEvent.click(aliceBetaCheckbox);
        const saveAliceBtn = aliceRow.querySelector<HTMLButtonElement>('button.analytics-scope-save')!;
        fireEvent.click(saveAliceBtn);

        await waitFor(() => {
            expect(updateUserSpy).toHaveBeenCalledWith(20, [3]);
        });
    });

    it('preserves unsaved drafts on other rows when saving a single row', async () => {
        const updatedOverview: AnalyticsScopesOverview = {
            ...sampleOverview,
            groups: [
                sampleOverview.groups[0],
                { ...sampleOverview.groups[1], accountIds: [1, 3] },
            ],
        };
        vi.spyOn(api, 'getAnalyticsScopes')
            .mockResolvedValueOnce(sampleOverview)
            .mockResolvedValueOnce(updatedOverview);
        vi.spyOn(api, 'updateGroupAnalyticsScopes').mockResolvedValue({
            success: true,
            groupId: 3,
            accountIds: [1, 3],
        });

        render(<AnalyticsScopeSection />);
        expect(await screen.findByText('运营组', { selector: 'strong' })).toBeTruthy();

        const csRow = screen.getByText('客服默认组', { selector: 'strong' }).closest('tr') as HTMLElement;
        const opsRow = screen.getByText('运营组', { selector: 'strong' }).closest('tr') as HTMLElement;

        // Edit both groups, then save only 运营组
        const csMbmCheckbox = csRow.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[0];
        const opsBetaCheckbox = opsRow.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[1];
        fireEvent.click(csMbmCheckbox);
        fireEvent.click(opsBetaCheckbox);
        expect(csMbmCheckbox.checked).toBe(true);

        const saveOpsBtn = opsRow.querySelector<HTMLButtonElement>('button.analytics-scope-save')!;
        fireEvent.click(saveOpsBtn);

        await waitFor(() => {
            expect(screen.getByText(/已更新「运营组」/)).toBeTruthy();
        });

        // 客服默认组 unsaved checkbox draft must still be checked and its Save button still enabled!
        const csRowAfter = screen.getByText('客服默认组', { selector: 'strong' }).closest('tr') as HTMLElement;
        const csMbmAfter = csRowAfter.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[0];
        const saveCsBtnAfter = csRowAfter.querySelector<HTMLButtonElement>('button.analytics-scope-save')!;
        expect(csMbmAfter.checked).toBe(true);
        expect(saveCsBtnAfter.disabled).toBe(false);
    });
});
