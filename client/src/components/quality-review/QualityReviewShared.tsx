import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, X } from 'lucide-react';
import type { DropdownOption } from './qualityReviewTypes';
import { RESULT_LABELS, SOURCE_LABELS, STATUS_LABELS } from './qualityReviewLabels';

export function QualityReviewDropdown({
    value,
    options,
    placeholder,
    header,
    disabled = false,
    clearLabel = '清空筛选',
    onClear,
    onChange,
}: {
    value: string;
    options: DropdownOption[];
    placeholder: string;
    header: string;
    disabled?: boolean;
    clearLabel?: string;
    onClear?: () => void;
    onChange: (value: string) => void;
}) {
    const [open, setOpen] = useState(false);
    const dropdownRef = useRef<HTMLDivElement>(null);
    const selected = options.find(option => option.value === value);

    useEffect(() => {
        if (!open) return undefined;
        const handleClickOutside = (event: MouseEvent) => {
            if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
                setOpen(false);
            }
        };
        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, [open]);

    return (
        <div className="custom-dropdown-container qr-dropdown" ref={dropdownRef}>
            <button
                type="button"
                className={`custom-select-trigger ${value ? 'active' : ''}`}
                onClick={() => !disabled && setOpen(current => !current)}
                disabled={disabled}
            >
                {selected?.color ? <span className="custom-color-dot" style={{ backgroundColor: selected.color }} /> : selected?.icon}
                <span className="custom-select-label">{selected?.label || placeholder}</span>
                <ChevronDown size={14} className={`chevron ${open ? 'rotated' : ''}`} />
            </button>
            {value && onClear && !disabled && (
                <button
                    type="button"
                    className="qr-dropdown-clear"
                    onClick={() => {
                        onClear();
                        setOpen(false);
                    }}
                    aria-label={clearLabel}
                    title={clearLabel}
                >
                    <X size={13} />
                </button>
            )}
            {open && !disabled && (
                <div className="custom-dropdown-menu">
                    <div className="custom-dropdown-header">{header}</div>
                    <div className="custom-dropdown-list">
                        {options.map(option => (
                            <button
                                type="button"
                                key={option.value || '__empty'}
                                className={`custom-dropdown-item ${value === option.value ? 'selected' : ''}`}
                                onClick={() => {
                                    onChange(option.value);
                                    setOpen(false);
                                }}
                            >
                                {option.color ? <span className="custom-color-dot" style={{ backgroundColor: option.color }} /> : option.icon}
                                <span>{option.label}</span>
                                {value === option.value && <Check size={14} className="custom-check-icon" />}
                            </button>
                        ))}
                    </div>
                </div>
            )}
        </div>
    );
}

export function CaseStatusBadge({ status }: { status: string }) {
    return <span className={`qr-badge status-${status}`}>{STATUS_LABELS[status] || status}</span>;
}

export function SourceBadge({ source }: { source: string }) {
    return <span className={`qr-badge source source-${source}`}>{SOURCE_LABELS[source] || source}</span>;
}

export function ResultBadge({ result }: { result?: string | null }) {
    if (!result) return <span className="qr-muted-cell">未判定</span>;
    return <span className={`qr-badge result-${result}`}>{RESULT_LABELS[result] || result}</span>;
}

export function DirectionBadge({ direction }: { direction?: string }) {
    const isOutgoing = direction === 'outgoing';
    return <span className={`qr-direction ${isOutgoing ? 'outgoing' : 'incoming'}`}>{isOutgoing ? '客服回复' : '客户来信'}</span>;
}

export function EmptyState({ children }: { children: React.ReactNode }) {
    return <div className="qr-empty">{children}</div>;
}
