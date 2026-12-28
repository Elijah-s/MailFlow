import { useState, useEffect, useRef } from 'react';
import { Tag, ChevronDown, Check } from 'lucide-react';
import { getCachedCategories } from '../api/categoriesCache';
// Uses shared custom-dropdown styles from index.css

interface Category {
    id: number;
    name: string;
    displayName: string;
    color?: string | null;
    icon?: string | null;
}

interface CategorySelectorProps {
    value?: string | null;
    onChange: (category: string) => void;
    ticketId?: number;
    disabled?: boolean;
    categories?: Category[];
}

export default function CategorySelector({
    value,
    onChange,
    disabled,
    categories: providedCategories,
}: CategorySelectorProps) {
    const hasProvidedCategories = providedCategories !== undefined;
    const [fetchedCategories, setFetchedCategories] = useState<Category[]>([]);
    const [loading, setLoading] = useState(!hasProvidedCategories);
    const [showDropdown, setShowDropdown] = useState(false);
    const dropdownRef = useRef<HTMLDivElement>(null);

    const categories = hasProvidedCategories ? providedCategories : fetchedCategories;

    useEffect(() => {
        if (hasProvidedCategories) return;

        let cancelled = false;
        getCachedCategories()
            .then(data => {
                if (!cancelled) {
                    setFetchedCategories(data);
                }
            })
            .catch(error => {
                if (!cancelled) {
                    console.error('Failed to load categories:', error);
                }
            })
            .finally(() => {
                if (!cancelled) {
                    setLoading(false);
                }
            });

        return () => {
            cancelled = true;
        };
    }, [hasProvidedCategories]);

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

    const handleSelectCategory = async (categoryName: string) => {
        onChange(categoryName);
        setShowDropdown(false);
    };

    const selectedCategory = categories.find(c => c.name === value);

    return (
        <div className="custom-dropdown-container" ref={dropdownRef}>
            <button
                className={`custom-select-trigger ${value ? 'active' : ''} ${disabled ? 'readonly' : ''}`}
                onClick={() => !disabled && setShowDropdown(!showDropdown)}
                disabled={(!hasProvidedCategories && loading) || disabled}
                style={{ height: '32px' }}
            >
                <Tag size={14} />
                {selectedCategory && (
                    <span
                        className="custom-color-dot"
                        style={{ backgroundColor: selectedCategory.color || '#808080' }}
                    />
                )}
                <span className="custom-select-label">
                    {selectedCategory ? selectedCategory.displayName : '选择问题类型'}
                </span>
                <ChevronDown size={14} className={`chevron ${showDropdown ? 'rotated' : ''}`} />
            </button>

            {showDropdown && (
                <div className="custom-dropdown-menu">
                    <div className="custom-dropdown-header">问题分类</div>
                    <div className="custom-dropdown-list">
                        {categories.map(category => (
                            <button
                                key={category.id}
                                className={`custom-dropdown-item ${value === category.name ? 'selected' : ''}`}
                                onClick={() => handleSelectCategory(category.name)}
                            >
                                <span
                                    className="custom-color-dot"
                                    style={{ backgroundColor: category.color || '#808080' }}
                                />
                                <span>{category.displayName}</span>
                                {value === category.name && <Check size={14} className="custom-check-icon" />}
                            </button>
                        ))}
                    </div>
                </div>
            )}
        </div>
    );
}
