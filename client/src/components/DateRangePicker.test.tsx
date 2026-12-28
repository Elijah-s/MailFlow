// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { beijingWeek, getComparePeriod, inclusiveDays, todayBeijing } from '../utils/beijingCalendar';
import DateRangePicker from './DateRangePicker';

afterEach(cleanup);

it('keeps the first day of a month in its calendar and in both labels', () => {
    const props = { startDate: '2024-03-01', endDate: '2024-03-08', onChange: () => {} };
    const view = render(<DateRangePicker {...props} />);
    fireEvent.click(screen.getByText('2024年03月01日'));
    expect(view.container.querySelector('.calendar .calendar-day.start')?.textContent).toBe('1');
    view.rerender(<DateRangePicker {...props} variant="compact" endDate="2026-02-30" />);
    expect(screen.getByText('24.03.01')).toBeTruthy();
    expect(screen.getByText('选择日期')).toBeTruthy();
});

it('uses Beijing Monday and Sunday across year boundaries and DST', () => {
    const instant = new Date('2023-12-31T16:00Z');
    expect(todayBeijing(instant)).toBe('2024-01-01');
    expect(beijingWeek(instant)).toEqual({ start: '2024-01-01', end: '2024-01-07' });
    expect(inclusiveDays('2026-03-07', '2026-03-09')).toBe(3);
    expect(getComparePeriod('2026-10-31', '2026-11-02')).toEqual({ start: '2026-10-28', end: '2026-10-30' });
    expect(getComparePeriod('2024-03-01', '2024-03-01').end).toBe('2024-02-29');
});
