import { useCallback, useEffect, useRef, useState } from 'react';

export function useReplyEditorDrag(isMinimized: boolean) {
    const [isDragging, setIsDragging] = useState(false);
    const [position, setPosition] = useState({ x: 0, y: 0 });
    const [dragOffset, setDragOffset] = useState({ x: 0, y: 0 });
    const modalRef = useRef<HTMLDivElement>(null);

    const handleDragStart = useCallback((e: React.MouseEvent) => {
        if (isMinimized) return;
        const target = e.target as HTMLElement;
        // Only drag from header
        if (!target.closest('.reply-editor-header')) return;

        e.preventDefault();
        setIsDragging(true);
        const rect = modalRef.current?.getBoundingClientRect();
        if (rect) {
            setDragOffset({
                x: e.clientX - rect.left - rect.width / 2,
                y: e.clientY - rect.top - rect.height / 2,
            });
        }
    }, [isMinimized]);

    useEffect(() => {
        if (!isDragging) return;

        const handleMouseMove = (e: MouseEvent) => {
            const modalHeight = modalRef.current?.offsetHeight || 500;
            const modalWidth = modalRef.current?.offsetWidth || 600;

            // Calculate raw position (relative to viewport center)
            let newX = e.clientX - dragOffset.x - window.innerWidth / 2;
            let newY = e.clientY - dragOffset.y - window.innerHeight / 2;

            // The modal's top edge position = window.innerHeight/2 + newY - modalHeight/2
            // To keep header (top edge) visible (at least 20px from top of viewport):
            const minY = 20 - window.innerHeight / 2 + modalHeight / 2;

            // Modal's bottom edge should stay at least 40px above viewport bottom
            const maxY = window.innerHeight / 2 - 40 - modalHeight / 2;

            // Horizontal: keep at least 150px of modal visible
            const minX = -window.innerWidth / 2 + 150 - modalWidth / 2;
            const maxX = window.innerWidth / 2 - 150 + modalWidth / 2;

            newX = Math.max(minX, Math.min(maxX, newX));
            newY = Math.max(minY, Math.min(maxY, newY));

            setPosition({ x: newX, y: newY });
        };

        const handleMouseUp = () => {
            setIsDragging(false);
        };

        window.addEventListener('mousemove', handleMouseMove);
        window.addEventListener('mouseup', handleMouseUp);

        return () => {
            window.removeEventListener('mousemove', handleMouseMove);
            window.removeEventListener('mouseup', handleMouseUp);
        };
    }, [isDragging, dragOffset]);

    return {
        isDragging,
        position,
        modalRef,
        handleDragStart,
    };
}
