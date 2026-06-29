const test = require('node:test');
const assert = require('node:assert/strict');

const {
    DEFAULT_WORKFLOW_CUTOVER_DATE,
    resolveWorkflowSearchDateRange,
} = require('../utils/workflowCutover');

test('defaults to cutover start when workflow filters are active and no dates are provided', () => {
    const result = resolveWorkflowSearchDateRange({
        hasWorkflowFilters: true,
        cutoverDateValue: DEFAULT_WORKFLOW_CUTOVER_DATE,
    });

    assert.equal(result.cutoverApplied, true);
    assert.equal(result.emptyResult, false);
    assert.equal(result.effectiveDateFrom.toISOString().slice(0, 10), DEFAULT_WORKFLOW_CUTOVER_DATE);
    assert.equal(result.effectiveDateTo, null);
});

test('clamps start date to cutover when workflow filters are active', () => {
    const result = resolveWorkflowSearchDateRange({
        hasWorkflowFilters: true,
        dateFrom: '2025-12-01',
        dateTo: '2025-12-20',
        cutoverDateValue: DEFAULT_WORKFLOW_CUTOVER_DATE,
    });

    assert.equal(result.cutoverApplied, true);
    assert.equal(result.emptyResult, false);
    assert.equal(result.effectiveDateFrom.toISOString().slice(0, 10), DEFAULT_WORKFLOW_CUTOVER_DATE);
    assert.equal(result.effectiveDateTo.toISOString().slice(0, 10), '2025-12-20');
});

test('returns empty result when workflow search end date is earlier than cutover', () => {
    const result = resolveWorkflowSearchDateRange({
        hasWorkflowFilters: true,
        dateTo: '2025-12-10',
        cutoverDateValue: DEFAULT_WORKFLOW_CUTOVER_DATE,
    });

    assert.equal(result.cutoverApplied, true);
    assert.equal(result.emptyResult, true);
});

test('does not apply cutover when no workflow filters are active', () => {
    const result = resolveWorkflowSearchDateRange({
        hasWorkflowFilters: false,
        dateFrom: '2025-12-01',
        dateTo: '2025-12-10',
        cutoverDateValue: DEFAULT_WORKFLOW_CUTOVER_DATE,
    });

    assert.equal(result.cutoverApplied, false);
    assert.equal(result.emptyResult, false);
    assert.equal(result.effectiveDateFrom.toISOString().slice(0, 10), '2025-12-01');
    assert.equal(result.effectiveDateTo.toISOString().slice(0, 10), '2025-12-10');
});
