const DEFAULT_WORKFLOW_CUTOVER_DATE = '2025-12-18';

function parseDateValue(value, { endOfDay = false } = {}) {
    const raw = String(value || '').trim();
    if (!raw) return null;

    const date = raw.length === 10
        ? new Date(`${raw}T00:00:00.000Z`)
        : new Date(raw);

    if (!Number.isFinite(date.getTime())) return null;

    if (endOfDay && raw.length === 10) {
        date.setUTCHours(23, 59, 59, 999);
    }

    return date;
}

function resolveWorkflowSearchDateRange({ dateFrom, dateTo, hasWorkflowFilters, cutoverDateValue }) {
    const cutoverDate = parseDateValue(cutoverDateValue || DEFAULT_WORKFLOW_CUTOVER_DATE);

    if (!hasWorkflowFilters || !cutoverDate) {
        return {
            cutoverDate: cutoverDate ? cutoverDate.toISOString().slice(0, 10) : null,
            cutoverApplied: false,
            emptyResult: false,
            effectiveDateFrom: parseDateValue(dateFrom),
            effectiveDateTo: parseDateValue(dateTo, { endOfDay: true }),
        };
    }

    let effectiveDateFrom = parseDateValue(dateFrom);
    const effectiveDateTo = parseDateValue(dateTo, { endOfDay: true });
    let cutoverApplied = false;

    if (effectiveDateTo && effectiveDateTo < cutoverDate) {
        return {
            cutoverDate: cutoverDate.toISOString().slice(0, 10),
            cutoverApplied: true,
            emptyResult: true,
            effectiveDateFrom: cutoverDate,
            effectiveDateTo,
        };
    }

    if (!effectiveDateFrom || effectiveDateFrom < cutoverDate) {
        effectiveDateFrom = cutoverDate;
        cutoverApplied = true;
    }

    return {
        cutoverDate: cutoverDate.toISOString().slice(0, 10),
        cutoverApplied,
        emptyResult: false,
        effectiveDateFrom,
        effectiveDateTo,
    };
}

module.exports = {
    DEFAULT_WORKFLOW_CUTOVER_DATE,
    parseDateValue,
    resolveWorkflowSearchDateRange,
};
