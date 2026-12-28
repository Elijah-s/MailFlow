// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { BotNotificationRobot } from '../../api/client';
import RobotDeleteDialog from './RobotDeleteDialog';

const robot = {
    id: '42',
    name: '运营通知群',
    note: '晚班值守',
    configVersion: '7',
} as BotNotificationRobot;

afterEach(cleanup);

describe('RobotDeleteDialog', () => {
    it('shows the exact robot target and cancels without side effects', () => {
        const onCancel = vi.fn();
        const onConfirm = vi.fn();

        render(<RobotDeleteDialog robot={robot} busy={false} onCancel={onCancel} onConfirm={onConfirm} />);

        expect(screen.getByText('运营通知群')).toBeTruthy();
        expect(screen.getByText('ID 42 · v7')).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: '取消删除' }));

        expect(onCancel).toHaveBeenCalledTimes(1);
        expect(onConfirm).not.toHaveBeenCalled();
    });

    it('confirms soft delete for only the selected robot', () => {
        const onConfirm = vi.fn();

        render(<RobotDeleteDialog robot={robot} busy={false} onCancel={vi.fn()} onConfirm={onConfirm} />);
        fireEvent.click(screen.getByRole('button', { name: '确认删除运营通知群' }));

        expect(onConfirm).toHaveBeenCalledWith(robot);
    });
});
