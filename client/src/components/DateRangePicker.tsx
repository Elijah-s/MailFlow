import React, { useState, useRef, useEffect } from 'react';
import { Calendar, ChevronLeft, ChevronRight, X } from 'lucide-react';
import './DateRangePicker.css';

interface DateRangePickerProps {
    startDate: string;
    endDate: string;
    onChange: (start: string, end: string) => void;
    maxDate?: string;
    align?: 'left' | 'right' | 'center';
    variant?: 'default' | 'compact';
}

export default function DateRangePicker({ startDate, endDate, onChange, maxDate, align = 'center', variant = 'default' }: DateRangePickerProps) {
    const isValidDate = (d: unknown) => d instanceof Date && !isNaN(d.getTime());

    const [isOpen, setIsOpen] = useState(false);
    const [selecting, setSelecting] = useState<'start' | 'end' | null>(null);
    const [tempStart, setTempStart] = useState(startDate);
    const [tempEnd, setTempEnd] = useState(endDate);

    // Sync props to state when props change
    useEffect(() => {
        setTempStart(startDate);
        setTempEnd(endDate);
    }, [startDate, endDate]);

    const [leftMonth, setLeftMonth] = useState(() => {
        const d = startDate ? new Date(startDate) : new Date();
        const valid = isValidDate(d) ? d : new Date();
        return { year: valid.getFullYear(), month: valid.getMonth() };
    });
    const containerRef = useRef<HTMLDivElement>(null);

    // Right month is always left month + 1
    const rightMonth = {
        year: leftMonth.month === 11 ? leftMonth.year + 1 : leftMonth.year,
        month: leftMonth.month === 11 ? 0 : leftMonth.month + 1
    };

    // Close on outside click
    useEffect(() => {
        const handleClickOutside = (e: MouseEvent) => {
            if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
                setIsOpen(false);
            }
        };
        if (isOpen) {
            document.addEventListener('mousedown', handleClickOutside);
        }
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, [isOpen]);

    // Format date for display
    const formatDisplayDate = (dateStr: string) => {
        if (!dateStr) return '选择日期';
        const d = new Date(dateStr);
        if (!isValidDate(d)) return '选择日期';
        if (variant === 'compact') {
            return `${String(d.getFullYear()).slice(2)}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;
        }
        return `${d.getFullYear()}年${String(d.getMonth() + 1).padStart(2, '0')}月${String(d.getDate()).padStart(2, '0')}日`;
    };

    // Navigate months
    const goToPrevMonth = () => {
        setLeftMonth(prev => ({
            year: prev.month === 0 ? prev.year - 1 : prev.year,
            month: prev.month === 0 ? 11 : prev.month - 1
        }));
    };

    const goToNextMonth = () => {
        setLeftMonth(prev => ({
            year: prev.month === 11 ? prev.year + 1 : prev.year,
            month: prev.month === 11 ? 0 : prev.month + 1
        }));
    };

    // Get days in month
    const getDaysInMonth = (year: number, month: number) => {
        return new Date(year, month + 1, 0).getDate();
    };

    // Get first day of month (0 = Sunday, 1 = Monday, etc.)
    const getFirstDayOfMonth = (year: number, month: number) => {
        const day = new Date(year, month, 1).getDay();
        return day === 0 ? 6 : day - 1; // Convert to Monday-based
    };

    // Handle date click
    const handleDateClick = (year: number, month: number, day: number) => {
        const dateStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

        if (maxDate && dateStr > maxDate) return;

        if (!selecting || selecting === 'start') {
            setTempStart(dateStr);
            setTempEnd(dateStr);
            setSelecting('end');
        } else {
            if (dateStr < tempStart) {
                setTempStart(dateStr);
            } else {
                setTempEnd(dateStr);
                // Apply changes
                onChange(tempStart, dateStr);
                setIsOpen(false);
                setSelecting(null);
            }
        }
    };

    // Check if date is in range
    const isInRange = (year: number, month: number, day: number) => {
        if (!tempStart || !tempEnd) return false;
        const dateStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        return dateStr >= tempStart && dateStr <= tempEnd;
    };

    const isStart = (year: number, month: number, day: number) => {
        if (!tempStart) return false;
        const dateStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        return dateStr === tempStart;
    };

    const isEnd = (year: number, month: number, day: number) => {
        if (!tempEnd) return false;
        const dateStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        return dateStr === tempEnd;
    };

    const isDisabled = (year: number, month: number, day: number) => {
        if (!maxDate) return false;
        const dateStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        return dateStr > maxDate;
    };

    // Render calendar
    const renderCalendar = (year: number, month: number) => {
        const daysInMonth = getDaysInMonth(year, month);
        const firstDay = getFirstDayOfMonth(year, month);
        const days: React.ReactNode[] = [];

        // Empty cells for days before first day
        for (let i = 0; i < firstDay; i++) {
            days.push(<div key={`empty-${i}`} className="calendar-day empty"></div>);
        }

        // Days of month
        for (let day = 1; day <= daysInMonth; day++) {
            const inRange = isInRange(year, month, day);
            const isStartDay = isStart(year, month, day);
            const isEndDay = isEnd(year, month, day);
            const disabled = isDisabled(year, month, day);

            days.push(
                <div
                    key={day}
                    className={`calendar-day ${inRange ? 'in-range' : ''} ${isStartDay ? 'start' : ''} ${isEndDay ? 'end' : ''} ${disabled ? 'disabled' : ''}`}
                    onClick={() => !disabled && handleDateClick(year, month, day)}
                >
                    {day}
                </div>
            );
        }

        return days;
    };

    const monthNames = ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月'];
    const weekDays = ['一', '二', '三', '四', '五', '六', '日'];

    return (
        <div className={`date-range-picker-container ${variant === 'compact' ? 'compact' : ''}`} ref={containerRef}>
            <div className="date-range-display" onClick={() => {
                setTempStart(startDate);
                setTempEnd(endDate);
                setSelecting(null);
                setIsOpen(!isOpen);
            }}>
                <span className="date-text">{formatDisplayDate(startDate)}</span>
                <span className="date-separator">→</span>
                <span className="date-text">{formatDisplayDate(endDate)}</span>

                {(startDate || endDate) ? (
                    <button
                        className="btn-clear"
                        onClick={(e) => {
                            e.stopPropagation();
                            onChange('', '');
                            setIsOpen(false);
                            setSelecting(null);
                        }}
                        title="清空日期"
                    >
                        <X size={14} />
                    </button>
                ) : (
                    <Calendar size={16} className="calendar-icon" />
                )}
            </div>

            {isOpen && (
                <div className={`date-range-dropdown align-${align}`}>
                    <div className="calendars-container">
                        {/* Left Calendar */}
                        <div className="calendar">
                            <div className="calendar-header">
                                <button className="nav-btn" onClick={goToPrevMonth}>
                                    <ChevronLeft size={16} />
                                </button>
                                <span className="month-year">{leftMonth.year}年 {monthNames[leftMonth.month]}</span>
                                <div style={{ width: 24 }}></div>
                            </div>
                            <div className="weekdays">
                                {weekDays.map(d => <div key={d} className="weekday">{d}</div>)}
                            </div>
                            <div className="days-grid">
                                {renderCalendar(leftMonth.year, leftMonth.month)}
                            </div>
                        </div>

                        {/* Right Calendar */}
                        <div className="calendar">
                            <div className="calendar-header">
                                <div style={{ width: 24 }}></div>
                                <span className="month-year">{rightMonth.year}年 {monthNames[rightMonth.month]}</span>
                                <button className="nav-btn" onClick={goToNextMonth}>
                                    <ChevronRight size={16} />
                                </button>
                            </div>
                            <div className="weekdays">
                                {weekDays.map(d => <div key={d} className="weekday">{d}</div>)}
                            </div>
                            <div className="days-grid">
                                {renderCalendar(rightMonth.year, rightMonth.month)}
                            </div>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
