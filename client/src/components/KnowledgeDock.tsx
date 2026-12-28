import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import { clampDockWidth, writeDockWidth } from '../utils/knowledgeLayout';

interface KnowledgeDockProps { width: number; onWidthChange: (width: number) => void; children: ReactNode }

/** Full-height right column for the knowledge panel; its left edge drags to resize. */
export default function KnowledgeDock({ width, onWidthChange, children }: KnowledgeDockProps) {
    const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
        event.preventDefault();
        const start = { x: event.clientX, width };
        let latest = width;
        const move = (e: PointerEvent) => {
            latest = clampDockWidth(start.width + (start.x - e.clientX));
            onWidthChange(latest);
        };
        const stop = () => {
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', stop);
            document.body.classList.remove('knowledge-resizing');
            writeDockWidth(latest);
        };
        document.body.classList.add('knowledge-resizing');
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', stop);
    };

    return <aside className="knowledge-dock" style={{ width }}>
        {children}
        <div className="knowledge-dock-resize" data-testid="knowledge-dock-resize" aria-hidden="true" onPointerDown={startResize} />
    </aside>;
}
