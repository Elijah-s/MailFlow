import { useState, useEffect, useRef } from 'react';
import { Save, Plus, Trash2, Loader, AlertCircle, Check, Eye, EyeOff, GripVertical, ChevronDown } from 'lucide-react';
import {
    DndContext,
    closestCenter,
    KeyboardSensor,
    PointerSensor,
    useSensor,
    useSensors,
} from '@dnd-kit/core';
import type { DragEndEvent } from '@dnd-kit/core';
import {
    arrayMove,
    SortableContext,
    sortableKeyboardCoordinates,
    useSortable,
    verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import DateRangePicker from './DateRangePicker';
import './AnnouncementConfig.css';

interface Section {
    category: string;
    icon: string;
    items: string[];
}

interface Announcement {
    enabled: boolean;
    title: string;
    popupRule: 'daily' | 'session' | 'always' | 'once';
    startDate: string | null;
    endDate: string | null;
    sections: Section[];
    updatedAt: string | null;
}

const ITEMS_PER_PAGE = 5;

const POPUP_RULE_OPTIONS: Array<{ value: Announcement['popupRule']; label: string }> = [
    { value: 'daily', label: '每日一次' },
    { value: 'session', label: '每次登录' },
    { value: 'always', label: '始终弹出' },
    { value: 'once', label: '仅一次（永久）' },
];

const getPopupRuleLabel = (value: Announcement['popupRule']) => {
    return POPUP_RULE_OPTIONS.find(option => option.value === value)?.label || '每日一次';
};

// Sortable Item Component
interface SortableItemProps {
    id: string;
    item: string;
    index: number;
    sectionIndex: number;
    onUpdate: (sectionIndex: number, itemIndex: number, value: string) => void;
    onRemove: (sectionIndex: number, itemIndex: number) => void;
}

function SortableItem({ id, item, index, sectionIndex, onUpdate, onRemove }: SortableItemProps) {
    const {
        attributes,
        listeners,
        setNodeRef,
        transform,
        transition,
        isDragging,
    } = useSortable({ id });

    const style = {
        transform: CSS.Transform.toString(transform),
        transition,
        opacity: isDragging ? 0.5 : 1,
    };

    return (
        <div ref={setNodeRef} style={style} className="item-row">
            <button
                type="button"
                className="sp-icon-btn btn-drag-handle"
                {...attributes}
                {...listeners}
            >
                <GripVertical size={14} />
            </button>
            <textarea
                className="sp-textarea"
                value={item}
                onChange={(e) => onUpdate(sectionIndex, index, e.target.value)}
                placeholder="输入更新项..."
                rows={Math.min(8, Math.max(1, item.split('\n').length))}
                aria-label={`更新项 ${index + 1}`}
            />
            <button type="button" className="sp-icon-btn is-danger btn-remove-item" title="删除条目" aria-label={`删除更新项 ${index + 1}`} onClick={() => onRemove(sectionIndex, index)}>
                <Trash2 size={12} />
            </button>
        </div>
    );
}

export default function AnnouncementConfig() {
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [success, setSuccess] = useState(false);

    const [enabled, setEnabled] = useState(true);
    const [title, setTitle] = useState('');
    const [popupRule, setPopupRule] = useState<'daily' | 'session' | 'always' | 'once'>('daily');
    const [startDate, setStartDate] = useState<string>('');
    const [endDate, setEndDate] = useState<string>('');
    const [sections, setSections] = useState<Section[]>([]);
    const [updatedAt, setUpdatedAt] = useState<string | null>(null);
    const [itemPages, setItemPages] = useState<Record<number, number>>({});
    const [showPopupRuleMenu, setShowPopupRuleMenu] = useState(false);
    const popupRuleRef = useRef<HTMLDivElement>(null);

    // Drag and drop sensors
    const sensors = useSensors(
        useSensor(PointerSensor),
        useSensor(KeyboardSensor, {
            coordinateGetter: sortableKeyboardCoordinates,
        })
    );

    // Handle drag end for reordering items
    const handleDragEnd = (sectionIndex: number) => (event: DragEndEvent) => {
        const { active, over } = event;
        if (over && active.id !== over.id) {
            const updated = [...sections];
            const items = updated[sectionIndex].items;
            const oldIndex = items.findIndex((_, i) => `item-${sectionIndex}-${i}` === active.id);
            const newIndex = items.findIndex((_, i) => `item-${sectionIndex}-${i}` === over.id);
            if (oldIndex < 0 || newIndex < 0) return;
            updated[sectionIndex].items = arrayMove(items, oldIndex, newIndex);
            setSections(updated);
        }
    };

    const getTotalPages = (itemCount: number) => Math.max(1, Math.ceil(itemCount / ITEMS_PER_PAGE));

    const getSectionPage = (sectionIndex: number, itemCount: number) => {
        const totalPages = getTotalPages(itemCount);
        const page = itemPages[sectionIndex] || 1;
        return Math.min(Math.max(page, 1), totalPages);
    };

    const setSectionPage = (sectionIndex: number, page: number, itemCount: number) => {
        const totalPages = getTotalPages(itemCount);
        const nextPage = Math.min(Math.max(page, 1), totalPages);
        setItemPages(prev => ({ ...prev, [sectionIndex]: nextPage }));
    };

    useEffect(() => {
        loadAnnouncement();
    }, []);

    useEffect(() => {
        const handleClickOutside = (event: MouseEvent) => {
            if (popupRuleRef.current && !popupRuleRef.current.contains(event.target as Node)) {
                setShowPopupRuleMenu(false);
            }
        };

        if (showPopupRuleMenu) {
            document.addEventListener('mousedown', handleClickOutside);
        }

        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, [showPopupRuleMenu]);

    const loadAnnouncement = async () => {
        try {
            setLoading(true);
            const token = localStorage.getItem('token');
            const response = await fetch('/api/announcement', {
                headers: {
                    'Authorization': `Bearer ${token}`,
                },
            });
            if (!response.ok) throw new Error('Failed to load');
            const data: Announcement = await response.json();
            setEnabled(data.enabled);
            setTitle(data.title);
            setPopupRule(data.popupRule || 'daily');
            setStartDate(data.startDate || '');
            setEndDate(data.endDate || '');
            setSections(data.sections || []);
            setItemPages({});
            setUpdatedAt(data.updatedAt);
        } catch {
            setError('加载公告失败');
        } finally {
            setLoading(false);
        }
    };

    const handleSave = async () => {
        try {
            setSaving(true);
            setError(null);
            setSuccess(false);

            const token = localStorage.getItem('token');
            const response = await fetch('/api/announcement', {
                method: 'PUT',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`
                },
                body: JSON.stringify({
                    enabled,
                    title,
                    popupRule,
                    startDate: startDate || null,
                    endDate: endDate || null,
                    sections
                })
            });

            if (!response.ok) throw new Error('Save failed');
            setSuccess(true);
            setTimeout(() => setSuccess(false), 3000);
            loadAnnouncement();
        } catch {
            setError('保存失败');
        } finally {
            setSaving(false);
        }
    };

    const addSection = () => {
        setSections([...sections, { category: '新分类', icon: 'plus', items: [''] }]);
        setItemPages(prev => ({ ...prev, [sections.length]: 1 }));
    };

    const removeSection = (index: number) => {
        setSections(sections.filter((_, i) => i !== index));
        setItemPages(prev => {
            const next: Record<number, number> = {};
            Object.entries(prev).forEach(([key, page]) => {
                const sectionIndex = Number(key);
                if (sectionIndex < index) next[sectionIndex] = page;
                if (sectionIndex > index) next[sectionIndex - 1] = page;
            });
            return next;
        });
    };

    const updateSection = (index: number, field: keyof Section, value: string | string[]) => {
        const updated = [...sections];
        updated[index] = { ...updated[index], [field]: value };
        setSections(updated);
    };

    const addItem = (sectionIndex: number) => {
        const updated = [...sections];
        updated[sectionIndex].items.unshift(''); // 添加到开头（倒序）
        setSections(updated);
        setSectionPage(sectionIndex, 1, updated[sectionIndex].items.length);
    };

    const removeItem = (sectionIndex: number, itemIndex: number) => {
        const updated = [...sections];
        updated[sectionIndex].items = updated[sectionIndex].items.filter((_, i) => i !== itemIndex);
        setSections(updated);
        const currentPage = itemPages[sectionIndex] || 1;
        setSectionPage(sectionIndex, currentPage, updated[sectionIndex].items.length);
    };

    const updateItem = (sectionIndex: number, itemIndex: number, value: string) => {
        const updated = [...sections];
        updated[sectionIndex].items[itemIndex] = value;
        setSections(updated);
    };

    if (loading) {
        return (
            <div className="announcement-config">
                <div className="sp-empty config-loading">
                    <Loader size={24} className="spinning" /> 加载中...
                </div>
            </div>
        );
    }

    return (
        <div className="announcement-config">
            <header className="announcement-head">
                <div className="header-left">
                    <h3>公告管理</h3>
                    {updatedAt && (
                        <span className="last-updated">
                            上次更新: {new Date(updatedAt).toLocaleString('zh-CN')}
                        </span>
                    )}
                </div>
                <div className="header-actions">
                    <button
                        type="button"
                        className={`sp-btn btn-toggle ${enabled ? 'active' : ''}`}
                        onClick={() => setEnabled(!enabled)}
                    >
                        {enabled ? <Eye size={16} /> : <EyeOff size={16} />}
                        {enabled ? '公告已启用' : '公告已禁用'}
                    </button>
                    <button type="button" className="sp-btn is-primary" onClick={handleSave} disabled={saving}>
                        {saving ? <Loader size={16} className="spinning" /> : <Save size={16} />}
                        保存
                    </button>
                </div>
            </header>

            {error && (
                <div className="sp-notice is-error" role="alert">
                    <AlertCircle size={16} /> {error}
                </div>
            )}

            {success && (
                <div className="sp-notice is-ok" role="status">
                    <Check size={16} /> 保存成功！
                </div>
            )}

            <div className="config-body">
                <div className="announcement-top-grid">
                    <div className="sp-field title-field">
                        <label className="sp-field-label">公告标题</label>
                        <input
                            className="sp-input"
                            type="text"
                            value={title}
                            onChange={(e) => setTitle(e.target.value)}
                            placeholder="例如: 系统更新日志"
                        />
                    </div>

                    <div className="sp-field rule-field">
                        <label className="sp-field-label">弹出频率</label>
                        <div className="popup-rule-dropdown" ref={popupRuleRef}>
                            <button
                                type="button"
                                className={`popup-rule-trigger ${showPopupRuleMenu ? 'open' : ''}`}
                                onClick={() => setShowPopupRuleMenu(open => !open)}
                                aria-haspopup="listbox"
                                aria-expanded={showPopupRuleMenu}
                            >
                                <span>{getPopupRuleLabel(popupRule)}</span>
                                <ChevronDown size={14} />
                            </button>
                            {showPopupRuleMenu && (
                                <div className="popup-rule-menu" role="listbox">
                                    {POPUP_RULE_OPTIONS.map(option => (
                                        <button
                                            key={option.value}
                                            type="button"
                                            role="option"
                                            aria-selected={popupRule === option.value}
                                            className={`popup-rule-option ${popupRule === option.value ? 'selected' : ''}`}
                                            onClick={() => {
                                                setPopupRule(option.value);
                                                setShowPopupRuleMenu(false);
                                            }}
                                        >
                                            {option.label}
                                            {popupRule === option.value && <Check size={13} />}
                                        </button>
                                    ))}
                                </div>
                            )}
                        </div>
                    </div>

                    <div className="sp-field date-field">
                        <label className="sp-field-label">有效期</label>
                        <DateRangePicker
                            startDate={startDate || ''}
                            endDate={endDate || ''}
                            onChange={(start, end) => {
                                setStartDate(start);
                                setEndDate(end);
                            }}
                        />
                    </div>
                </div>

                <div className="sections-container">
                    <div className="sections-header">
                        <h3>分类内容</h3>
                        <button type="button" className="sp-btn" onClick={addSection}>
                            <Plus size={14} /> 添加分类
                        </button>
                    </div>

                    {sections.map((section, sIndex) => {
                        const totalItems = section.items.length;
                        const totalPages = getTotalPages(totalItems);
                        const currentPage = getSectionPage(sIndex, totalItems);
                        const startIndex = (currentPage - 1) * ITEMS_PER_PAGE;
                        const visibleItems = section.items.slice(startIndex, startIndex + ITEMS_PER_PAGE);
                        const endIndex = Math.min(startIndex + visibleItems.length, totalItems);

                        return (
                            <div className="announcement-section" key={sIndex}>
                                <div className="section-header">
                                    <input
                                        type="text"
                                        value={section.category}
                                        onChange={(e) => updateSection(sIndex, 'category', e.target.value)}
                                        placeholder="分类名称"
                                        className="sp-input section-title-input"
                                    />
                                    <select
                                        className="sp-select"
                                        value={section.icon}
                                        onChange={(e) => updateSection(sIndex, 'icon', e.target.value)}
                                    >
                                        <option value="plus">新功能</option>
                                        <option value="palette">优化</option>
                                        <option value="wrench">修复</option>
                                    </select>
                                    <button type="button" className="sp-icon-btn is-danger" title="删除分类" aria-label={`删除分类 ${section.category}`} onClick={() => removeSection(sIndex)}>
                                        <Trash2 size={14} />
                                    </button>
                                </div>
                                <div className="section-items">
                                    <button type="button" className="sp-btn is-ghost btn-add-item" onClick={() => addItem(sIndex)}>
                                        <Plus size={12} /> 添加条目
                                    </button>
                                    <DndContext
                                        sensors={sensors}
                                        collisionDetection={closestCenter}
                                        onDragEnd={handleDragEnd(sIndex)}
                                    >
                                        <SortableContext
                                            items={visibleItems.map((_, localIndex) => `item-${sIndex}-${startIndex + localIndex}`)}
                                            strategy={verticalListSortingStrategy}
                                        >
                                            {visibleItems.map((item, localIndex) => {
                                                const itemIndex = startIndex + localIndex;
                                                return (
                                                    <SortableItem
                                                        key={`item-${sIndex}-${itemIndex}`}
                                                        id={`item-${sIndex}-${itemIndex}`}
                                                        item={item}
                                                        index={itemIndex}
                                                        sectionIndex={sIndex}
                                                        onUpdate={updateItem}
                                                        onRemove={removeItem}
                                                    />
                                                );
                                            })}
                                        </SortableContext>
                                    </DndContext>
                                    {totalItems > ITEMS_PER_PAGE && (
                                        <div className="items-pagination">
                                            <span className="items-page-summary">
                                                {startIndex + 1}-{endIndex} / {totalItems}
                                            </span>
                                            <div className="items-page-controls">
                                                <button
                                                    type="button"
                                                    className="sp-btn items-page-btn"
                                                    disabled={currentPage <= 1}
                                                    onClick={() => setSectionPage(sIndex, currentPage - 1, totalItems)}
                                                >
                                                    上一页
                                                </button>
                                                <span className="items-page-index">
                                                    {currentPage} / {totalPages}
                                                </span>
                                                <button
                                                    type="button"
                                                    className="sp-btn items-page-btn"
                                                    disabled={currentPage >= totalPages}
                                                    onClick={() => setSectionPage(sIndex, currentPage + 1, totalItems)}
                                                >
                                                    下一页
                                                </button>
                                            </div>
                                        </div>
                                    )}
                                </div>
                            </div>
                        );
                    })}
                </div>
            </div>
        </div>
    );
}
