// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ComponentProps } from 'react';

import type { Agent } from '../api/client';
import AssignmentDialog from './AssignmentDialog';

const agents: Agent[] = [
    {
        id: 1,
        displayName: '甲主管',
        username: 'lead_a',
        group: { id: '10', name: '客服二组', kind: 'customer_service' },
        position: 'leader',
        todayAssignedCount: 8,
    },
    {
        id: 2,
        displayName: '安专员',
        username: 'agent_b',
        group: { id: '9', name: '客服一组', kind: 'customer_service' },
        position: 'member',
        todayAssignedCount: 3,
    },
    {
        id: 3,
        displayName: '白专员',
        username: 'agent_c',
        group: { id: '9', name: '客服一组', kind: 'customer_service' },
        position: 'member',
        todayAssignedCount: 3,
    },
    {
        id: 27,
        displayName: '支持专员',
        username: 'support27',
        group: { id: '2', name: '支持组', kind: 'support' },
        position: null,
        todayAssignedCount: 1,
    },
];

afterEach(cleanup);

function renderDialog(overrides: Partial<ComponentProps<typeof AssignmentDialog>> = {}) {
    const props: ComponentProps<typeof AssignmentDialog> = {
        agents,
        currentAssigneeId: 1,
        currentAssigneeName: '甲主管',
        loading: false,
        error: null,
        actionTarget: null,
        onAssign: vi.fn(),
        onUnassign: vi.fn(),
        onClose: vi.fn(),
        ...overrides,
    };
    return { props, ...render(<AssignmentDialog {...props} />) };
}

describe('AssignmentDialog', () => {
    it('shows workload, group kind distinction without duplication, and sorts lower assignment counts first', () => {
        renderDialog();

        expect(screen.getByText('指派邮件')).toBeTruthy();
        expect(screen.getByText('可指派人员')).toBeTruthy();
        expect(screen.getByText('候选人今日指派')).toBeTruthy();
        expect(screen.getByText('15')).toBeTruthy();
        expect(screen.getByText('客服组 · 客服二组')).toBeTruthy();
        // Group named "支持组" should display "支持组" once, not "支持组 · 支持组"
        expect(screen.getByText('支持组')).toBeTruthy();
        expect(screen.queryByText('支持组 · 支持组')).toBeNull();
        expect(screen.getByText('甲')).toBeTruthy();
        expect(screen.queryByText('@lead_a')).toBeNull();
        const list = screen.getByLabelText('可指派人员列表');
        const buttons = within(list).getAllByRole('button');
        expect(buttons[0].getAttribute('aria-label')).toContain('支持专员');
        expect(buttons[1].getAttribute('aria-label')).toContain('安专员');
        expect(buttons[2].getAttribute('aria-label')).toContain('白专员');
        expect(buttons[3].getAttribute('aria-label')).toContain('甲主管');
        expect(buttons[3].hasAttribute('disabled')).toBe(true);
    });

    it('shows every candidate without a search control and supports unassign even when current assignee name is missing', () => {
        renderDialog({ currentAssigneeId: 99, currentAssigneeName: undefined });

        expect(screen.getByText('负责人 #99')).toBeTruthy();
        expect(screen.getByText('取消当前指派')).toBeTruthy();
        expect(screen.queryByRole('searchbox')).toBeNull();
    });

    it('assigns with one click and supports canceling the current assignment', () => {
        const { props } = renderDialog();

        fireEvent.click(screen.getByLabelText('指派给 支持专员（支持组），今日已指派 1 件'));
        expect(props.onAssign).toHaveBeenCalledWith(agents[3]);

        fireEvent.click(screen.getByText('取消当前指派'));
        expect(props.onUnassign).toHaveBeenCalledTimes(1);
    });

    it('shows loading, errors and empty feedback', () => {
        const { rerender } = renderDialog({ loading: true });
        expect(screen.getByText('正在加载可指派人员...')).toBeTruthy();

        rerender(
            <AssignmentDialog
                agents={agents}
                currentAssigneeId={null}
                loading={false}
                error="该人员当前无法接收指派，请重新选择"
                actionTarget={null}
                onAssign={vi.fn()}
                onUnassign={vi.fn()}
                onClose={vi.fn()}
            />
        );
        expect(screen.getByRole('alert').textContent).toContain('该人员当前无法接收指派');
        rerender(
            <AssignmentDialog
                agents={[]}
                currentAssigneeId={null}
                loading={false}
                error={null}
                actionTarget={null}
                onAssign={vi.fn()}
                onUnassign={vi.fn()}
                onClose={vi.fn()}
            />
        );
        expect(screen.getByText('暂无可指派人员')).toBeTruthy();
    });
});
