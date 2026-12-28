// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import KnowledgeDock from './KnowledgeDock';

afterEach(() => { cleanup(); localStorage.clear(); });

describe('KnowledgeDock', () => {
    it('resizes from the left edge within the clamp and persists on pointerup', () => {
        const onWidthChange = vi.fn();
        render(<KnowledgeDock width={400} onWidthChange={onWidthChange}><div>panel</div></KnowledgeDock>);
        fireEvent.pointerDown(screen.getByTestId('knowledge-dock-resize'), { clientX: 1000 });
        fireEvent(window, new MouseEvent('pointermove', { clientX: 950 }));
        expect(onWidthChange).toHaveBeenLastCalledWith(450);
        fireEvent(window, new MouseEvent('pointermove', { clientX: 0 }));
        expect(onWidthChange).toHaveBeenLastCalledWith(640);
        fireEvent(window, new MouseEvent('pointermove', { clientX: 2000 }));
        expect(onWidthChange).toHaveBeenLastCalledWith(340);
        fireEvent(window, new MouseEvent('pointerup'));
        expect(localStorage.getItem('knowledge-dock-width')).toBe('340');
    });
});
