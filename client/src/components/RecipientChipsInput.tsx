import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { api } from '../api/client';
import { extractBareRecipient, isValidRecipientEmail } from '../utils/recipientEmail';

export interface RecipientChipsInputHandle {
    flush: () => string[];
}

interface RecipientChipsInputProps {
    id: string;
    label: string;
    recipients: string[];
    onChange: (next: string[]) => void;
    placeholder?: string;
    disabled?: boolean;
    autoFocus?: boolean;
}

export const RecipientChipsInput = forwardRef<RecipientChipsInputHandle, RecipientChipsInputProps>(({
    id,
    label,
    recipients,
    onChange,
    placeholder = '输入邮箱后按回车或逗号添加',
    disabled = false,
    autoFocus = false,
}, ref) => {
    const [inputValue, setInputValue] = useState('');
    const [suggestions, setSuggestions] = useState<string[]>([]);
    const [showDropdown, setShowDropdown] = useState(false);
    const [highlightedIndex, setHighlightedIndex] = useState(-1);
    const inputRef = useRef<HTMLInputElement>(null);
    const containerRef = useRef<HTMLDivElement>(null);

    const commitTokens = (raw: string): string[] => {
        const parts = raw
            .split(/[,;\n\r\t]+/)
            .map(extractBareRecipient)
            .filter(Boolean);
        if (parts.length === 0) return recipients;

        const existingLower = new Set(recipients.map(item => item.toLowerCase()));
        const additions: string[] = [];
        for (const addr of parts) {
            const key = addr.toLowerCase();
            if (!existingLower.has(key)) {
                existingLower.add(key);
                additions.push(addr);
            }
        }
        const merged = additions.length > 0 ? [...recipients, ...additions] : recipients;
        if (additions.length > 0) {
            onChange(merged);
        }
        setInputValue('');
        setShowDropdown(false);
        setHighlightedIndex(-1);
        return merged;
    };

    useImperativeHandle(ref, () => ({
        flush: () => (inputValue.trim() ? commitTokens(inputValue) : recipients),
    }));

    const removeRecipient = (index: number) => {
        const next = recipients.filter((_, idx) => idx !== index);
        onChange(next);
        inputRef.current?.focus();
    };

    // Debounced autocomplete against preset addresses
    useEffect(() => {
        const q = inputValue.trim();
        if (!q || disabled) return;
        let cancelled = false;
        const timer = window.setTimeout(async () => {
            try {
                const results = await api.searchPresetAddresses(q);
                if (cancelled) return;
                const selectedLower = new Set(recipients.map(r => r.toLowerCase()));
                const filtered = results
                    .map(extractBareRecipient)
                    .filter(addr => addr && !selectedLower.has(addr.toLowerCase()))
                    .slice(0, 8);
                setSuggestions(filtered);
                setShowDropdown(filtered.length > 0);
                setHighlightedIndex(-1);
            } catch {
                if (cancelled) return;
                setSuggestions([]);
                setShowDropdown(false);
            }
        }, 180);
        return () => {
            cancelled = true;
            window.clearTimeout(timer);
        };
    }, [inputValue, recipients, disabled]);

    const dropdownVisible = showDropdown && !disabled && Boolean(inputValue.trim()) && suggestions.length > 0;

    useEffect(() => {
        const handleOutside = (event: MouseEvent) => {
            if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
                setShowDropdown(false);
            }
        };
        document.addEventListener('mousedown', handleOutside);
        return () => document.removeEventListener('mousedown', handleOutside);
    }, []);

    const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
        if (dropdownVisible) {
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                setHighlightedIndex(prev => (prev < suggestions.length - 1 ? prev + 1 : 0));
                return;
            }
            if (e.key === 'ArrowUp') {
                e.preventDefault();
                setHighlightedIndex(prev => (prev > 0 ? prev - 1 : suggestions.length - 1));
                return;
            }
            if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && highlightedIndex >= 0) {
                e.preventDefault();
                e.stopPropagation();
                commitTokens(suggestions[highlightedIndex]);
                return;
            }
            if (e.key === 'Escape') {
                e.preventDefault();
                setShowDropdown(false);
                return;
            }
        }

        if ((e.key === 'Enter' && !e.metaKey && !e.ctrlKey) || e.key === ',' || e.key === ';' || e.key === 'Tab') {
            if (inputValue.trim()) {
                e.preventDefault();
                e.stopPropagation();
                commitTokens(inputValue);
            }
            return;
        }

        if (e.key === 'Backspace' && !inputValue && recipients.length > 0) {
            e.preventDefault();
            onChange(recipients.slice(0, -1));
        }
    };

    const handlePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
        const pasted = e.clipboardData.getData('text');
        if (pasted && /[,;\n\r\t]/.test(pasted)) {
            e.preventDefault();
            commitTokens(pasted);
        }
    };

    const handleBlur = () => {
        if (inputValue.trim()) {
            commitTokens(inputValue);
        }
    };

    return (
        <div
            ref={containerRef}
            className="compose-chips-wrap"
            onClick={() => inputRef.current?.focus()}
        >
            <div className="compose-chips-list">
                {recipients.map((addr, idx) => {
                    const valid = isValidRecipientEmail(addr);
                    return (
                        <span
                            key={`${addr.toLowerCase()}-${idx}`}
                            className={`compose-chip ${valid ? '' : 'is-invalid'}`}
                            title={valid ? addr : `邮箱格式有误：${addr}`}
                        >
                            <span className="compose-chip-text">{addr}</span>
                            {!disabled && (
                                <button
                                    type="button"
                                    className="compose-chip-remove"
                                    aria-label={`移除 ${addr}`}
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        removeRecipient(idx);
                                    }}
                                >
                                    <X size={12} />
                                </button>
                            )}
                        </span>
                    );
                })}
                <input
                    ref={inputRef}
                    id={id}
                    type="text"
                    className="compose-chips-input"
                    aria-label={label}
                    value={inputValue}
                    onChange={e => {
                        const val = e.target.value;
                        setInputValue(val);
                        if (!val.trim()) {
                            setSuggestions([]);
                            setShowDropdown(false);
                            setHighlightedIndex(-1);
                        }
                    }}
                    onKeyDown={handleKeyDown}
                    onPaste={handlePaste}
                    onBlur={handleBlur}
                    placeholder={recipients.length === 0 ? placeholder : ''}
                    disabled={disabled}
                    autoFocus={autoFocus}
                    autoComplete="off"
                />
            </div>

            {dropdownVisible && (
                <div className="compose-address-dropdown" role="listbox" aria-label={`${label}联想列表`}>
                    {suggestions.map((addr, index) => (
                        <button
                            key={addr}
                            type="button"
                            role="option"
                            aria-selected={index === highlightedIndex}
                            className={`compose-address-option ${index === highlightedIndex ? 'is-highlighted' : ''}`}
                            onMouseDown={(e) => {
                                e.preventDefault();
                                commitTokens(addr);
                            }}
                            onMouseEnter={() => setHighlightedIndex(index)}
                        >
                            {addr}
                        </button>
                    ))}
                </div>
            )}
        </div>
    );
});

RecipientChipsInput.displayName = 'RecipientChipsInput';
