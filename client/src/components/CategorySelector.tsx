import { useState, useEffect, useRef } from 'react';
import { Tag, ChevronDown } from 'lucide-react';
import './CategorySelector.css';

interface Category {
    id: number;
    name: string;
    displayName: string;
    color?: string;
    icon?: string;
}

interface CategorySelectorProps {
    value?: string | null;
    onChange: (category: string) => void;
    ticketId?: number;
    disabled?: boolean;
}

export default function CategorySelector({ value, onChange, disabled }: CategorySelectorProps) {
    const [categories, setCategories] = useState<Category[]>([]);
    const [loading, setLoading] = useState(false);
    const [showDropdown, setShowDropdown] = useState(false);
    const dropdownRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        loadCategories();
    }, []);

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

    const loadCategories = async () => {
        try {
            setLoading(true);
            const token = localStorage.getItem('token');
            const response = await fetch('/api/categories', {
                headers: {
                    'Authorization': `Bearer ${token}`,
                },
            });
            if (!response.ok) throw new Error('Failed to fetch categories');
            const data = await response.json();
            setCategories(data);
        } catch (error) {
            console.error('Failed to load categories:', error);
        } finally {
            setLoading(false);
        }
    };

    const handleSelectCategory = async (categoryName: string) => {
        onChange(categoryName);
        setShowDropdown(false);
    };

    const selectedCategory = categories.find(c => c.name === value);

    return (
        <div className="category-selector" ref={dropdownRef}>
            <button
                className={`category-selector-trigger ${value ? 'has-value' : ''} ${disabled ? 'readonly' : ''}`}
                onClick={() => !disabled && setShowDropdown(!showDropdown)}
                disabled={loading || disabled}
            >
                <Tag size={16} />
                <span className="category-label">
                    {selectedCategory ? selectedCategory.displayName : '选择问题类型'}
                </span>
                {selectedCategory && (
                    <span
                        className="category-color-dot"
                        style={{ backgroundColor: selectedCategory.color || '#808080' }}
                    />
                )}
                <ChevronDown size={14} className={showDropdown ? 'rotated' : ''} />
            </button>

            {showDropdown && (
                <div className="category-dropdown">
                    <div className="category-dropdown-header">问题分类</div>
                    <div className="category-list">
                        {categories.map(category => (
                            <button
                                key={category.id}
                                className={`category-item ${value === category.name ? 'active' : ''}`}
                                onClick={() => handleSelectCategory(category.name)}
                            >
                                <span
                                    className="category-color-dot"
                                    style={{ backgroundColor: category.color || '#808080' }}
                                />
                                <span className="category-name">{category.displayName}</span>
                                {value === category.name && (
                                    <span className="category-check">✓</span>
                                )}
                            </button>
                        ))}
                    </div>
                </div>
            )}
        </div>
    );
}
