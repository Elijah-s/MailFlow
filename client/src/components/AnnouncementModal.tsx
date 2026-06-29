import { useState, useEffect, useCallback } from 'react';
import { Sparkles, Check, Plus, Palette, Wrench, Loader } from 'lucide-react';
import './AnnouncementModal.css';
import {
    dismissAnnouncement,
    isAnnouncementDismissed,
    normalizePopupRule,
    type AnnouncementPopupRule,
} from '../utils/announcementDismissal';

interface Section {
    category: string;
    icon: string;
    items: string[];
}

interface Announcement {
    enabled: boolean;
    title: string;
    popupRule: AnnouncementPopupRule;
    startDate: string | null;
    endDate: string | null;
    sections: Section[];
    updatedAt: string | null;
}

interface AnnouncementModalProps {
    isOpen: boolean;
    onClose: () => void;
    forceShow?: boolean; // When true, skip dismiss check (for manual opening)
}

const getIconForCategory = (icon: string) => {
    switch (icon) {
        case 'plus': return <Plus size={14} />;
        case 'palette': return <Palette size={14} />;
        case 'wrench': return <Wrench size={14} />;
        default: return <Plus size={14} />;
    }
};

const getVisibleItems = (items: string[]) => items.filter(item => item.trim().length > 0);

const parseAnnouncementItem = (item: string) => {
    const match = item.trim().match(/^(\d{1,4}[./-]\d{1,2}(?:[./-]\d{1,2})?)\s+([\s\S]*)$/);
    if (!match) {
        return { date: '', content: item };
    }
    return { date: match[1], content: match[2] };
};

// Check if announcement should be shown based on rules
const shouldShowAnnouncement = (announcement: Announcement): boolean => {
    const { popupRule, startDate, endDate } = announcement;
    const today = new Date().toISOString().split('T')[0];

    // Check date range
    if (startDate && today < startDate) return false;
    if (endDate && today > endDate) return false;

    return !isAnnouncementDismissed(popupRule);
};

export const AnnouncementModal: React.FC<AnnouncementModalProps> = ({ isOpen, onClose, forceShow = false }) => {
    const [dontShowAgain, setDontShowAgain] = useState(false);
    const [announcement, setAnnouncement] = useState<Announcement | null>(null);
    const [loading, setLoading] = useState(true);
    const [visible, setVisible] = useState(false);

    const handleClose = useCallback(() => {
        if (announcement) {
            if (dontShowAgain) {
                dismissAnnouncement(announcement.popupRule);
            } else if (announcement.popupRule !== 'always' && announcement.popupRule !== 'session') {
                dismissAnnouncement(announcement.popupRule);
            }
        }
        onClose();
    }, [announcement, dontShowAgain, onClose]);

    // Enter / Escape 键关闭 modal
    useEffect(() => {
        if (!isOpen) return;
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Enter' || e.key === 'Escape') {
                e.preventDefault();
                handleClose();
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [isOpen, handleClose]);

    useEffect(() => {
        if (!isOpen) {
            // Reset state when modal closes
            // eslint-disable-next-line react-hooks/set-state-in-effect
            setVisible(false);
            setLoading(true);
            setAnnouncement(null);
            return;
        }

        // Fetch announcement data
        fetch('/api/announcement')
            .then(res => res.json())
            .then((raw: Announcement) => {
                const data: Announcement = {
                    ...raw,
                    popupRule: normalizePopupRule(raw.popupRule),
                };
                setAnnouncement(data);
                setLoading(false);

                // Check if should show (skip dismiss check if forceShow is true)
                const hasContent = data.enabled && data.sections?.length > 0;
                const show = forceShow
                    ? hasContent
                    : hasContent && shouldShowAnnouncement(data);
                setVisible(show);

                // If shouldn't show, close silently after a short delay
                if (!show) {
                    setTimeout(() => onClose(), 100);
                }
            })
            .catch(() => {
                setLoading(false);
                setVisible(false);
                onClose();
            });
    }, [isOpen, onClose, forceShow]);

    // Early return if not open
    if (!isOpen) return null;

    // Loading state
    if (loading) {
        return (
            <div className="announcement-overlay">
                <div className="announcement-modal">
                    <div className="config-loading">
                        <Loader size={24} className="spinning" /> 加载中...
                    </div>
                </div>
            </div>
        );
    }

    // Don't render if not visible
    if (!visible || !announcement) {
        return null;
    }

    // Get checkbox label based on rule
    const getCheckboxLabel = () => {
        switch (announcement.popupRule) {
            case 'daily': return '今日不再弹出';
            case 'session': return '本次登录不再弹出';
            case 'once': return '不再显示此公告';
            default: return '关闭';
        }
    };

    return (
        <div className="announcement-overlay" onClick={handleClose}>
            <div className="announcement-modal announcement-modal-large" onClick={e => e.stopPropagation()}>
                <div className="announcement-header">
                    <div className="announcement-icon-wrapper">
                        <Sparkles size={18} />
                    </div>
                    <div>
                        <h3 className="announcement-title">{announcement.title || '系统更新公告'}</h3>
                    </div>
                </div>

                <div className="announcement-content announcement-scrollable">
                    {announcement.sections.map((section, sIndex) => {
                        const visibleItems = getVisibleItems(section.items);
                        if (visibleItems.length === 0) return null;

                        return (
                            <section className="update-category" key={sIndex}>
                                <h4 className="category-title">
                                    <span className="category-title-main">
                                        {getIconForCategory(section.icon)} {section.category}
                                    </span>
                                    <span className="category-count">{visibleItems.length} 项</span>
                                </h4>
                                <ul className="update-items">
                                    {visibleItems.map((item, iIndex) => {
                                        const parsed = parseAnnouncementItem(item);
                                        return (
                                            <li key={`${sIndex}-${iIndex}`}>
                                                {parsed.date && <span className="update-item-date">{parsed.date}</span>}
                                                <p className="update-item-text">{parsed.content}</p>
                                            </li>
                                        );
                                    })}
                                </ul>
                            </section>
                        );
                    })}
                </div>

                <div className="announcement-footer">
                    {announcement.popupRule !== 'always' && (
                        <div
                            className={`checkbox-wrapper ${dontShowAgain ? 'checked' : ''}`}
                            onClick={() => setDontShowAgain(!dontShowAgain)}
                        >
                            <div className="custom-checkbox">
                                {dontShowAgain && <Check size={12} strokeWidth={4} />}
                            </div>
                            <span>{getCheckboxLabel()}</span>
                        </div>
                    )}

                    <button className="btn-close-announcement" onClick={handleClose}>
                        知道了
                    </button>
                </div>
            </div>
        </div>
    );
};
