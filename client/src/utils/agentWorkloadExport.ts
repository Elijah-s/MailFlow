const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function parseDateKey(value: string): number | null {
    if (!DATE_ONLY_PATTERN.test(value)) return null;
    const [year, month, day] = value.split('-').map(Number);
    const timestamp = Date.UTC(year, month - 1, day);
    const normalized = new Date(timestamp);
    if (
        normalized.getUTCFullYear() !== year
        || normalized.getUTCMonth() !== month - 1
        || normalized.getUTCDate() !== day
    ) {
        return null;
    }
    return timestamp;
}

export function getNaturalDayCount(startDate: string, endDate: string): number | null {
    const start = parseDateKey(startDate);
    const end = parseDateKey(endDate);
    if (start === null || end === null || end < start) return null;
    return Math.floor((end - start) / (24 * 60 * 60 * 1000)) + 1;
}
