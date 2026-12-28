const { beijingDateRange } = require('./beijingDateRange');
const DEFAULT_WORKFLOW_CUTOVER_DATE = '';

function resolveWorkflowSearchDateRange({ dateFrom, dateTo, hasWorkflowFilters, cutoverDateValue }) {
    const { start, endExclusive, endInclusive } = beijingDateRange(dateFrom, dateTo);
    const raw = String(cutoverDateValue || DEFAULT_WORKFLOW_CUTOVER_DATE).trim();
    const cutover = raw ? new Date(raw.length === 10 ? raw + 'T00:00:00.000Z' : raw) : null;
    const valid = Boolean(cutover && Number.isFinite(+cutover));
    const active = Boolean(hasWorkflowFilters && valid);
    const cutoverApplied = active && (!start || start < cutover);
    return {
        cutoverDate: valid ? cutover.toISOString().slice(0, 10) : null,
        cutoverApplied,
        emptyResult: active && Boolean(endExclusive ? endExclusive <= cutover : endInclusive && endInclusive < cutover),
        effectiveDateFrom: cutoverApplied ? cutover : start,
        effectiveDateTo: endInclusive,
        endExclusive,
    };
}

module.exports = { DEFAULT_WORKFLOW_CUTOVER_DATE, resolveWorkflowSearchDateRange };
