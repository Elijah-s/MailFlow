import { useEffect, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';

const STORAGE_KEY = 'knowledge-floating-size';
const MIN_WIDTH = 320;
const MIN_HEIGHT = 360;
const MARGIN = 16;

type Edge = 'left' | 'top' | 'corner';
interface Size { width: number; height: number }

function clamp(size: Size): Size {
    return {
        width: Math.round(Math.min(Math.max(size.width, MIN_WIDTH), window.innerWidth - MARGIN * 2)),
        height: Math.round(Math.min(Math.max(size.height, MIN_HEIGHT), window.innerHeight - MARGIN * 2)),
    };
}

function readSize(): Size | null {
    try {
        const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
        return saved && Number.isFinite(saved.width) && Number.isFinite(saved.height) ? clamp(saved) : null;
    } catch { return null; }
}

/** Bottom-right floating knowledge window; its left and top edges drag to resize freely. */
export default function KnowledgeFloating({ children }: { children: ReactNode }) {
    const [size, setSize] = useState<Size | null>(readSize);

    useEffect(() => {
        if (!size) return;
        const onResize = () => setSize(current => current && clamp(current));
        window.addEventListener('resize', onResize);
        return () => window.removeEventListener('resize', onResize);
    }, [size]);

    const startResize = (edge: Edge) => (event: ReactPointerEvent<HTMLDivElement>) => {
        event.preventDefault();
        const box = event.currentTarget.parentElement!.getBoundingClientRect();
        const start = { x: event.clientX, y: event.clientY, width: box.width, height: box.height };
        let latest: Size = { width: box.width, height: box.height };
        const move = (e: PointerEvent) => {
            latest = clamp({
                width: edge === 'top' ? start.width : start.width + (start.x - e.clientX),
                height: edge === 'left' ? start.height : start.height + (start.y - e.clientY),
            });
            setSize(latest);
        };
        const stop = () => {
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', stop);
            document.body.classList.remove('knowledge-resizing');
            try { localStorage.setItem(STORAGE_KEY, JSON.stringify(latest)); } catch { /* storage unavailable */ }
        };
        document.body.classList.add('knowledge-resizing');
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', stop);
    };

    return <div className="knowledge-floating" style={size ? { width: size.width, height: size.height } : undefined}>
        {children}
        <div className="knowledge-resize knowledge-resize-left" aria-hidden="true" onPointerDown={startResize('left')} />
        <div className="knowledge-resize knowledge-resize-top" aria-hidden="true" onPointerDown={startResize('top')} />
        <div className="knowledge-resize knowledge-resize-corner" aria-hidden="true" onPointerDown={startResize('corner')} />
    </div>;
}
