import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { X } from 'lucide-react';
import './SettingsPage.css';

export interface SettingsTab<T extends string> { value: T; label: string; count?: number }

/** Page-level text tabs: an underline marks the active one. */
export function SettingsTabs<T extends string>({ tabs, value, onChange, label }: { tabs: SettingsTab<T>[]; value: T; onChange: (value: T) => void; label: string }) {
    return <div className="sp-tabs" role="tablist" aria-label={label}>
        {tabs.map(tab => <button key={tab.value} type="button" role="tab" aria-selected={tab.value === value} className="sp-tab" onClick={() => onChange(tab.value)}>
            {tab.label}{tab.count !== undefined && <span className="sp-tab-count">{tab.count}</span>}
        </button>)}
    </div>;
}

/** Right-hand sheet for forms. Esc and the close button call onClose; the first field gets focus. */
export function SideSheet({ title, meta, onClose, footer, children, width = 600 }: { title: ReactNode; meta?: ReactNode; onClose: () => void; footer?: ReactNode; children: ReactNode; width?: number }) {
    const panelRef = useRef<HTMLDivElement | null>(null);
    const closeRef = useRef(onClose);
    useEffect(() => { closeRef.current = onClose; }, [onClose]);
    useEffect(() => {
        const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') closeRef.current(); };
        document.addEventListener('keydown', onKey);
        panelRef.current?.querySelector<HTMLElement>('input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled])')?.focus();
        return () => document.removeEventListener('keydown', onKey);
    }, []);
    return <div className="sp-sheet-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
        <div ref={panelRef} className="sp-sheet" role="dialog" aria-modal="true" aria-label={typeof title === 'string' ? title : undefined} style={{ width: `min(${width}px, 100vw)` }}>
            <header className="sp-sheet-head">
                <div><h3>{title}</h3>{meta && <p>{meta}</p>}</div>
                <button type="button" className="sp-icon-btn" title="关闭" aria-label="关闭" onClick={onClose}><X size={16} /></button>
            </header>
            <div className="sp-sheet-body">{children}</div>
            {footer && <footer className="sp-sheet-foot">{footer}</footer>}
        </div>
    </div>;
}

/** Label above the control, optional hint below. */
export function Field({ label, hint, required, children, wide }: { label: ReactNode; hint?: ReactNode; required?: boolean; children: ReactNode; wide?: boolean }) {
    return <label className={`sp-field${wide ? ' is-wide' : ''}`}>
        <span className="sp-field-label">{label}{required && <em aria-hidden="true">*</em>}</span>
        {children}
        {hint && <small className="sp-field-hint">{hint}</small>}
    </label>;
}

/** Titled group of fields inside a sheet or page, separated by a hairline. */
export function FieldGroup({ title, meta, children }: { title: ReactNode; meta?: ReactNode; children: ReactNode }) {
    return <section className="sp-group">
        <header className="sp-group-head"><h4>{title}</h4>{meta && <span>{meta}</span>}</header>
        <div className="sp-group-grid">{children}</div>
    </section>;
}

export type StatusTone = 'ok' | 'off' | 'warn' | 'error' | 'info';
export function StatusDot({ tone, children }: { tone: StatusTone; children: ReactNode }) {
    return <span className={`sp-status is-${tone}`}><i aria-hidden="true" />{children}</span>;
}
