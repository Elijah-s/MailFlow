// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { TicketsModule } from './TicketsModule';

vi.mock('../../api/categoriesCache', () => ({ getCachedCategories: async () => [] }));

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

const cases = [
    { senderNotePreview: '客户说明', handlingStatus: 'pending_verification', badge: '等待核实' },
    { notes: '本封说明', handlingStatus: 'on_hold', badge: '搁置' },
    { senderNotePreview: '客户说明', notes: '本封说明', isForwarded: true, badge: '已转发' },
    { senderNotePreview: '   ', notes: '  ', handlingStatus: 'replied_closed', badge: '已回复' },
    { hasNotes: true, isReplied: true, badge: '已处理' },
];

it.each(cases)('shows complete SVG badges and separate note sources for $badge', async item => {
    const email = { id: 2, subject: '问询', from: 'customer@example.test', preview: 'Hello', ...item };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        if (url === '/api/translate') return new Promise<Response>(() => {});
        return Response.json(url === '/api/handlers' ? [] : { tickets: [{ id: 3, email }], total: 1, totalPages: 1 });
    }));
    const view = render(<TicketsModule accountId={1} canManage={false} />);
    const subject = await screen.findByText('问询');
    expect(screen.getByText(item.badge, { selector: '.subject-with-badge span' }).querySelector('svg')).toBeTruthy();
    const hasNotes = !!(item.hasNotes || item.notes?.trim() || item.senderNotePreview?.trim());
    expect(Boolean(screen.queryByText('已备注')?.querySelector('svg'))).toBe(hasNotes);
    fireEvent.mouseEnter(subject);
    expect((await screen.findByText('翻译中...')).querySelector('svg')).toBeTruthy();
    expect(screen.queryByText('客户备注：')?.nextElementSibling?.textContent).toBe(item.senderNotePreview?.trim() || undefined);
    expect(screen.queryByText('本封备注：')?.nextElementSibling?.textContent).toBe(item.notes?.trim() || undefined);
    expect(view.container.textContent).not.toMatch(/[📝⏳⏸✓↗]/u);
});
