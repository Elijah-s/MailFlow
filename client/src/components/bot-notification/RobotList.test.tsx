// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { BotNotificationBusinessLine, BotNotificationRobot } from '../../api/client';
import RobotList from './RobotList';

const businessLines: BotNotificationBusinessLine[] = [
    { id: 101, externalCode: 'ALPHA', displayName: 'Acme', operational: true },
];

const robots: BotNotificationRobot[] = [
    {
        id: '42',
        name: '运营通知群',
        note: '晚班值守',
        enabled: true,
        aiEnabled: true,
        configVersion: '7',
        activationEpoch: '2',
        analysisEpoch: '3',
        credentialVersion: '5',
        eligibleFromWindow: '2026-09-07T12:00:00.000Z',
        analysisEligibleFromWindow: '2026-09-07T12:00:00.000Z',
        testCooldownUntil: null,
        updatedAt: '2026-09-07T10:30:00.000Z',
        deletedAt: null,
        webhook: { configured: true, masked: 'https://hooks.example.com/services/****abcd' },
        signingSecretConfigured: true,
        credentialState: 'invalid',
        savedVersion: {
            baseEnabled: true,
            id: '88',
            configVersion: '7',
            effectiveFromWindow: '2026-09-07T12:00:00.000Z',
            scope: { mode: 'selected', accountIds: [101] },
            message: { bodyTemplate: '业务线：{{businessLine}}\n邮件数量：{{count}}' },
            analysis: {
                threshold: 15,
                primary: { providerId: 'provider-a', model: 'model-a' },
                fallback: { providerId: null, model: null },
                messageTemplate: '分析：{{analysisConclusion}}',
            },
        },
        activeVersion: null,
        effectiveAt: '2026-09-07T12:00:00.000Z',
        lastDelivery: null,
        lastTest: null,
    },
];

afterEach(cleanup);

describe('RobotList', () => {
    it('renders row-level credential errors and invokes exact robot actions', () => {
        const onConfigure = vi.fn();
        const onCopy = vi.fn();
        const onDelete = vi.fn();

        render(<RobotList
            robots={robots}
            businessLines={businessLines}
            loading={false}
            error={null}
            nextCursor={null}
            total={1}
            filters={{ q: '', status: 'all', businessLineId: null }}
            onFiltersChange={() => undefined}
            onApplyFilters={() => undefined}
            onNextPage={() => undefined}
            onRefresh={() => undefined}
            onCreate={() => undefined}
            onConfigure={onConfigure}
            onCopy={onCopy}
            onDelete={onDelete}
        />);

        expect(screen.getByText('运营通知群')).toBeTruthy();
        expect(screen.getByText('凭据异常')).toBeTruthy();

        fireEvent.click(screen.getByRole('button', { name: '配置运营通知群' }));
        fireEvent.click(screen.getByRole('button', { name: '复制运营通知群' }));
        fireEvent.click(screen.getByRole('button', { name: '删除运营通知群' }));

        expect(onConfigure).toHaveBeenCalledWith(robots[0]);
        expect(onCopy).toHaveBeenCalledWith(robots[0]);
        expect(onDelete).toHaveBeenCalledWith(robots[0]);
    });
});
