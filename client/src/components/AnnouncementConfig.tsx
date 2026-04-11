import { useState, useEffect } from 'react';
import { Save, Plus, Trash2, Loader, AlertCircle, Check, Eye, EyeOff, GripVertical } from 'lucide-react';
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
                className="btn-drag-handle"
                {...attributes}
                {...listeners}
            >
                <GripVertical size={14} />
            </button>
            <input
                type="text"
                value={item}
                onChange={(e) => onUpdate(sectionIndex, index, e.target.value)}
                placeholder="输入更新项..."
            />
            <button className="btn-remove-item" onClick={() => onRemove(sectionIndex, index)}>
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
            updated[sectionIndex].items = arrayMove(items, oldIndex, newIndex);
            setSections(updated);
        }
    };

    useEffect(() => {
        loadAnnouncement();
    }, []);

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
    };

    const removeSection = (index: number) => {
        setSections(sections.filter((_, i) => i !== index));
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
    };

    const removeItem = (sectionIndex: number, itemIndex: number) => {
        const updated = [...sections];
        updated[sectionIndex].items = updated[sectionIndex].items.filter((_, i) => i !== itemIndex);
        setSections(updated);
    };

    const updateItem = (sectionIndex: number, itemIndex: number, value: string) => {
        const updated = [...sections];
        updated[sectionIndex].items[itemIndex] = value;
        setSections(updated);
    };

    if (loading) {
        return (
            <div className="announcement-config">
                <div className="config-loading">
                    <Loader size={24} className="spinning" /> 加载中...
                </div>
            </div>
        );
    }

    return (
        <div className="announcement-config">
            <header className="config-header">
                <div className="header-left">
                    <h2>📢 公告管理</h2>
                    {updatedAt && (
                        <span className="last-updated">
                            上次更新: {new Date(updatedAt).toLocaleString('zh-CN')}
                        </span>
                    )}
                </div>
                <div className="header-actions">
                    <button
                        className={`btn-toggle ${enabled ? 'active' : ''}`}
                        onClick={() => setEnabled(!enabled)}
                    >
                        {enabled ? <Eye size={16} /> : <EyeOff size={16} />}
                        {enabled ? '公告已启用' : '公告已禁用'}
                    </button>
                    <button className="btn-save" onClick={handleSave} disabled={saving}>
                        {saving ? <Loader size={16} className="spinning" /> : <Save size={16} />}
                        保存
                    </button>
                </div>
            </header>

            {error && (
                <div className="config-error">
                    <AlertCircle size={16} /> {error}
                </div>
            )}

            {success && (
                <div className="config-success">
                    <Check size={16} /> 保存成功！
                </div>
            )}

            <div className="config-body">
                <div className="form-group">
                    <label>公告标题</label>
                    <input
                        type="text"
                        value={title}
                        onChange={(e) => setTitle(e.target.value)}
                        placeholder="例如: 本周系统更新日志"
                    />
                </div>

                <div className="rules-section">
                    <h3>弹出规则</h3>
                    <div className="rules-grid">
                        <div className="form-group">
                            <label>弹出频率</label>
                            <select value={popupRule} onChange={(e) => setPopupRule(e.target.value as 'daily' | 'session' | 'always' | 'once')}>
                                <option value="daily">每日一次</option>
                                <option value="session">每次登录</option>
                                <option value="always">始终弹出</option>
                                <option value="once">仅一次（永久）</option>
                            </select>
                        </div>
                        <div className="form-group" style={{ gridColumn: 'span 2' }}>
                            <label>有效期</label>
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
                </div>

                <div className="sections-container">
                    <div className="sections-header">
                        <h3>分类内容</h3>
                        <button className="btn-add-section" onClick={addSection}>
                            <Plus size={14} /> 添加分类
                        </button>
                    </div>

                    {sections.map((section, sIndex) => (
                        <div className="section-card" key={sIndex}>
                            <div className="section-header">
                                <input
                                    type="text"
                                    value={section.category}
                                    onChange={(e) => updateSection(sIndex, 'category', e.target.value)}
                                    placeholder="分类名称"
                                    className="section-title-input"
                                />
                                <select
                                    value={section.icon}
                                    onChange={(e) => updateSection(sIndex, 'icon', e.target.value)}
                                >
                                    <option value="plus">➕ 新功能</option>
                                    <option value="palette">🎨 优化</option>
                                    <option value="wrench">🔧 修复</option>
                                </select>
                                <button className="btn-remove" onClick={() => removeSection(sIndex)}>
                                    <Trash2 size={14} />
                                </button>
                            </div>
                            <div className="section-items">
                                <button className="btn-add-item" onClick={() => addItem(sIndex)}>
                                    <Plus size={12} /> 添加条目
                                </button>
                                <DndContext
                                    sensors={sensors}
                                    collisionDetection={closestCenter}
                                    onDragEnd={handleDragEnd(sIndex)}
                                >
                                    <SortableContext
                                        items={section.items.map((_, i) => `item-${sIndex}-${i}`)}
                                        strategy={verticalListSortingStrategy}
                                    >
                                        {section.items.map((item, iIndex) => (
                                            <SortableItem
                                                key={`item-${sIndex}-${iIndex}`}
                                                id={`item-${sIndex}-${iIndex}`}
                                                item={item}
                                                index={iIndex}
                                                sectionIndex={sIndex}
                                                onUpdate={updateItem}
                                                onRemove={removeItem}
                                            />
                                        ))}
                                    </SortableContext>
                                </DndContext>
                            </div>
                        </div>
                    ))}
                </div>
            </div>
        </div>
    );
}
