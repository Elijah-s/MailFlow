// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import type { BotNotificationTemplateVariable } from '../../api/client';
import NotificationTemplateEditor from './NotificationTemplateEditor';

afterEach(cleanup);

const original = { key: 'summary', token: '{{summary}}', label: '汇总', required: true, example: '示例' };
const alternative = { key: 'details', token: '{{details}}', label: '明细', required: false, example: '示例' };

function editor(variables: BotNotificationTemplateVariable[]) {
    return <NotificationTemplateEditor id="template" title="消息" description="" value="{{summary}}"
        defaultValue="{{summary}}" variables={variables} characterLimit={2000} disabled={false}
        error={null} onChange={vi.fn()} />;
}

it('derives alternative badges from arbitrary metadata keys and responds to metadata changes', () => {
    const withAlternatives = { ...original, requiredAlternatives: ['details'] };
    const view = render(editor([withAlternatives, alternative]));
    for (const label of ['汇总', '明细']) {
        const button = screen.getByRole('button', { name: `插入${label}变量` });
        expect(within(button).getByLabelText('必填组，任选其一')).toBeTruthy();
        expect(button.title).toContain('汇总 / 明细');
    }

    view.rerender(editor([original, alternative]));
    expect(within(screen.getByRole('button', { name: '插入汇总变量' })).getByLabelText('必填')).toBeTruthy();
    expect(within(screen.getByRole('button', { name: '插入明细变量' })).queryByLabelText(/必填/)).toBeNull();
});
