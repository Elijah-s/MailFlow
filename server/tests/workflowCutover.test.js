const test = require('node:test');
const assert = require('node:assert/strict');

const {
    DEFAULT_WORKFLOW_CUTOVER_DATE,
    resolveWorkflowSearchDateRange,
} = require('../utils/workflowCutover');

const SAMPLE_CUTOVER_DATE = '2026-01-15';

test('does not apply cutover by default when cutover date is unset', () => {
    assert.equal(DEFAULT_WORKFLOW_CUTOVER_DATE, '');
    const result = resolveWorkflowSearchDateRange({
        hasWorkflowFilters: true,
        cutoverDateValue: DEFAULT_WORKFLOW_CUTOVER_DATE,
    });

    assert.equal(result.cutoverApplied, false);
    assert.equal(result.cutoverDate, null);
    assert.equal(result.emptyResult, false);
    assert.equal(result.effectiveDateFrom, null);
});

test('defaults to configured cutover start when workflow filters are active and no dates are provided', () => {
    const result = resolveWorkflowSearchDateRange({
        hasWorkflowFilters: true,
        cutoverDateValue: SAMPLE_CUTOVER_DATE,
    });

    assert.equal(result.cutoverApplied, true);
    assert.equal(result.emptyResult, false);
    assert.equal(result.effectiveDateFrom.toISOString().slice(0, 10), SAMPLE_CUTOVER_DATE);
    assert.equal(result.effectiveDateTo, null);
});

test('clamps start date to cutover when workflow filters are active', () => {
    const result = resolveWorkflowSearchDateRange({
        hasWorkflowFilters: true,
        dateFrom: '2026-01-01',
        dateTo: '2026-01-20',
        cutoverDateValue: SAMPLE_CUTOVER_DATE,
    });

    assert.equal(result.cutoverApplied, true);
    assert.equal(result.emptyResult, false);
    assert.equal(result.effectiveDateFrom.toISOString().slice(0, 10), SAMPLE_CUTOVER_DATE);
    assert.equal(result.effectiveDateTo.toISOString().slice(0, 10), '2026-01-20');
});

test('returns empty result when workflow search end date is earlier than cutover', () => {
    const result = resolveWorkflowSearchDateRange({
        hasWorkflowFilters: true,
        dateTo: '2026-01-10',
        cutoverDateValue: SAMPLE_CUTOVER_DATE,
    });

    assert.equal(result.cutoverApplied, true);
    assert.equal(result.emptyResult, true);
});

test('does not apply cutover when no workflow filters are active', () => {
    const result = resolveWorkflowSearchDateRange({
        hasWorkflowFilters: false,
        dateFrom: '2026-01-01',
        dateTo: '2026-01-10',
        cutoverDateValue: SAMPLE_CUTOVER_DATE,
    });

    assert.equal(result.cutoverApplied, false);
    assert.equal(result.emptyResult, false);
    assert.equal(result.effectiveDateFrom.toISOString(), '2025-12-31T16:00:00.000Z');
    assert.equal(result.effectiveDateTo.toISOString().slice(0, 10), '2026-01-10');
});

test('cutover stays at UTC midnight even on its Beijing calendar date', () => {
    const resolve = (dateTo, cutoverDateValue = SAMPLE_CUTOVER_DATE) => resolveWorkflowSearchDateRange({
        dateFrom: SAMPLE_CUTOVER_DATE, dateTo, cutoverDateValue, hasWorkflowFilters: true,
    });
    const sameDay = resolve(SAMPLE_CUTOVER_DATE);
    assert.equal(sameDay.effectiveDateFrom.toISOString(), '2026-01-15T00:00:00.000Z');
    assert.equal(sameDay.endExclusive.toISOString(), '2026-01-15T16:00:00.000Z');
    assert.equal(resolve(SAMPLE_CUTOVER_DATE, '2026-01-15T16:00:00Z').emptyResult, true);
    assert.equal(resolve('2026-01-15T07:59:59.999+08:00').emptyResult, true);
    assert.equal(resolve('2026-01-15T08:00:00+08:00').emptyResult, false);
});
