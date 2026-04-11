import { useState, useEffect, useRef } from 'react';
import { Clock, ChevronDown, Check, CheckCircle, AlertCircle, Pause } from 'lucide-react';
// Shared styles from index.css are used instead of local css
// import './StatusSelector.css';

interface StatusSelectorProps {
    value?: string | null;
    onChange: (status: string) => void;
    disabled?: boolean;
}

const STATUS_OPTIONS = [
    { value: 'replied_closed', label: '回复-完结', color: '#2E8B57', icon: CheckCircle },
    { value: 'replied_followup', label: '回复-跟进', color: '#C5A059', icon: Clock },
    { value: 'pending_verification', label: '等待核实', color: '#4682B4', icon: AlertCircle },
    { value: 'on_hold', label: '挂起', color: '#808080', icon: Pause },
];

export default function StatusSelector({ value, onChange, disabled }: StatusSelectorProps) {
    const [showDropdown, setShowDropdown] = useState(false);
    const dropdownRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        const handleClickOutside = (event: MouseEvent) => {
            if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
                setShowDropdown(false);
            }
        };

        if (showDropdown) {
            document.addEventListener('mousedown', handleClickOutside);
        }

        return () => {
            document.removeEventListener('mousedown', handleClickOutside);
        };
    }, [showDropdown]);

    const handleSelectStatus = (statusValue: string) => {
        onChange(statusValue);
        setShowDropdown(false);
    };

    const selectedStatus = STATUS_OPTIONS.find(s => s.value === value);

    return (
        <div className="custom-dropdown-container" ref={dropdownRef}>
            <button
                className={`custom-select-trigger ${value ? 'active' : ''} ${disabled ? 'readonly' : ''}`}
                onClick={() => !disabled && setShowDropdown(!showDropdown)}
                disabled={disabled}
                style={{ height: '32px' }} /* Override height for MailDetail header compact look */
            >
                {/* Show Icon or Default Clock */}
                {selectedStatus ? (
                    <selectedStatus.icon size={14} style={{ color: selectedStatus.color }} />
                ) : (
                    <Clock size={14} />
                )}

                <span className="custom-select-label">
                    {selectedStatus ? selectedStatus.label : '选择处理状态'}
                </span>

                <ChevronDown size={14} className={`chevron ${showDropdown ? 'rotated' : ''}`} />
            </button>

            {showDropdown && (
                <div className="custom-dropdown-menu">
                    <div className="custom-dropdown-header">处理状态</div>
                    <div className="custom-dropdown-list">
                        {STATUS_OPTIONS.map(status => (
                            <button
                                key={status.value}
                                className={`custom-dropdown-item ${value === status.value ? 'selected' : ''}`}
                                onClick={() => handleSelectStatus(status.value)}
                            >
                                <status.icon size={14} style={{ color: status.color }} />
                                <span>{status.label}</span>
                                {value === status.value && <Check size={14} className="custom-check-icon" />}
                            </button>
                        ))}
                    </div>
                </div>
            )}
        </div>
    );
}
