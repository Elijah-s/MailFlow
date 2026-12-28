const DAY_MS = 86_400_000;

export function todayBeijing(now = new Date()) {
    return new Date(now.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export function calendarParts(value: string) {
    if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value)) return null;
    const date = new Date(value + 'T00:00:00Z');
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) return null;
    const [year, month, day] = value.split('-');
    return { year, month, day };
}

// Calendar arithmetic uses UTC midnight so local daylight saving changes cannot alter day counts.
function midnight(value: string) {
    return Date.parse(value + 'T00:00:00Z');
}

function shiftDate(value: string, days: number) {
    return new Date(midnight(value) + days * DAY_MS).toISOString().slice(0, 10);
}

export function beijingWeek(now = new Date()) {
    const today = todayBeijing(now);
    const day = new Date(midnight(today)).getUTCDay();
    const start = shiftDate(today, -((day + 6) % 7));
    return { start, end: shiftDate(start, 6) };
}

export function inclusiveDays(start: string, end: string) {
    return (midnight(end) - midnight(start)) / DAY_MS + 1;
}

export function getComparePeriod(start: string, end: string) {
    return { start: shiftDate(start, -inclusiveDays(start, end)), end: shiftDate(start, -1) };
}
