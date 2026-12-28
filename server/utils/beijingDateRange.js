const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

class InvalidDateError extends Error {
    constructor(message) {
        super(message);
        this.status = this.statusCode = 400;
    }
}

function assertCalendarDate(value, label = '日期') {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        throw new InvalidDateError(label + ' 格式无效，应为 YYYY-MM-DD');
    }
    const date = new Date(value + 'T00:00:00Z');
    // Preserve the analytics calendar's original Date.UTC year validation (00–99 map to 1900–1999).
    if (date.getUTCFullYear() < 100 || !Number.isFinite(+date) || date.toISOString().slice(0, 10) !== value) {
        throw new InvalidDateError(label + ' 不是有效的日历日期');
    }
}

function shiftDateStr(value, days) {
    assertCalendarDate(value);
    const date = new Date(value + 'T00:00:00Z');
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
}

function beijingDate(now) {
    return new Date(now.getTime() + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
}

function beijingWeek(now = new Date()) {
    const today = beijingDate(now);
    const weekday = new Date(today + 'T00:00:00Z').getUTCDay();
    const start = shiftDateStr(today, -((weekday + 6) % 7));
    return { start, end: shiftDateStr(start, 6) };
}

function parseBound(value) {
    if (value == null || value === '') return null;
    if (typeof value !== 'string') throw new InvalidDateError('日期格式无效');
    assertCalendarDate(value.slice(0, 10));
    if (value.length === 10) return new Date(value + 'T00:00:00+08:00');
    const instant = new Date(value);
    if (value[10] !== 'T' || !Number.isFinite(+instant)) throw new InvalidDateError('时间格式无效');
    return instant;
}

function beijingDateRange(from, to) {
    const start = parseBound(from);
    const end = parseBound(to);
    const endExclusive = end && to.length === 10 ? new Date(+end + 86_400_000) : null;
    const endInclusive = endExclusive ? new Date(+endExclusive - 1) : end;
    if (start && endInclusive && start > endInclusive) throw new InvalidDateError('结束日期不能早于开始日期');
    return { start, endExclusive, endInclusive };
}

module.exports = { assertCalendarDate, beijingDate, beijingDateRange, beijingWeek, shiftDateStr, InvalidDateError };
