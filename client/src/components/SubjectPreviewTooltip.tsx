import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import './SubjectPreviewTooltip.css';

interface SubjectPreviewTooltipProps {
    text: string;
    className?: string;
    children: ReactNode;
}

interface TooltipPosition {
    x: number;
    y: number;
}

interface VisibleTooltip extends TooltipPosition {
    text: string;
}

const TOOLTIP_WIDTH = 520;
const TOOLTIP_OFFSET = 8;
const VIEWPORT_PADDING = 16;
const HIDE_DELAY_MS = 180; // long enough for mouse to cross the gap to the tooltip

/**
 * Anchored, interactive tooltip for showing the full subject text.
 *
 * Differences from a naive tooltip:
 *   1. Always shows on hover (no scrollWidth/clientWidth gate). The trigger
 *      may not appear truncated visually but the user still needs to read /
 *      copy the full text.
 *   2. Positioned just below the trigger element (not at the cursor) so the
 *      gap is small and the user can move into the tooltip without losing it.
 *   3. Mouse can enter the tooltip to select / copy without it disappearing.
 *      A short hide-delay covers the trigger→tooltip transition.
 */
export default function SubjectPreviewTooltip({ text, className, children }: SubjectPreviewTooltipProps) {
    const triggerRef = useRef<HTMLSpanElement>(null);
    const hideTimerRef = useRef<number | null>(null);
    const [tooltip, setTooltip] = useState<VisibleTooltip | null>(null);

    const cancelHide = useCallback(() => {
        if (hideTimerRef.current !== null) {
            window.clearTimeout(hideTimerRef.current);
            hideTimerRef.current = null;
        }
    }, []);

    const scheduleHide = useCallback(() => {
        cancelHide();
        hideTimerRef.current = window.setTimeout(() => {
            setTooltip(null);
            hideTimerRef.current = null;
        }, HIDE_DELAY_MS);
    }, [cancelHide]);

    const showAtTrigger = useCallback(() => {
        if (!text.trim()) return;
        cancelHide();
        const el = triggerRef.current;
        if (!el) return;

        const rect = el.getBoundingClientRect();
        const maxWidth = Math.min(TOOLTIP_WIDTH, window.innerWidth - VIEWPORT_PADDING * 2);
        // Anchor: tooltip's left edge aligns with trigger's left, but clamp to viewport.
        const x = Math.max(VIEWPORT_PADDING, Math.min(rect.left, window.innerWidth - maxWidth - VIEWPORT_PADDING));
        const y = rect.bottom + TOOLTIP_OFFSET;
        setTooltip({ x, y, text });
    }, [text, cancelHide]);

    // Cleanup on unmount
    useEffect(() => () => cancelHide(), [cancelHide]);

    return (
        <>
            <span
                ref={triggerRef}
                className={className}
                aria-label={text}
                onMouseEnter={showAtTrigger}
                onMouseLeave={scheduleHide}
            >
                {children}
            </span>
            {tooltip && tooltip.text === text && createPortal(
                <div
                    className="subject-preview-tooltip"
                    style={{ left: tooltip.x, top: tooltip.y, maxWidth: TOOLTIP_WIDTH }}
                    role="tooltip"
                    onMouseEnter={cancelHide}
                    onMouseLeave={scheduleHide}
                >
                    {tooltip.text}
                </div>,
                document.body
            )}
        </>
    );
}
