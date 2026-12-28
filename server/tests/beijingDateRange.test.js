const test = require('node:test');
const assert = require('node:assert/strict');
const { beijingDateRange, beijingWeek, shiftDateStr, InvalidDateError } = require('../utils/beijingDateRange');
const { buildPeriodContext } = require('../routes/analytics/shared');

test('calendar bounds include the final fractional second and preserve explicit timestamps', () => {
    const { start, endExclusive, endInclusive } = beijingDateRange('2026-03-08', '2026-03-08');
    assert.equal(start.toISOString(), '2026-03-07T16:00:00.000Z');
    assert.equal(endExclusive.toISOString(), '2026-03-08T16:00:00.000Z');
    assert.equal(endInclusive.toISOString(), '2026-03-08T15:59:59.999Z');
    const exact = beijingDateRange('2026-03-08T00:30:00Z', '2026-03-08T09:00:00+08:00');
    assert.equal(exact.endExclusive, null);
    assert.equal(exact.endInclusive.toISOString(), '2026-03-08T01:00:00.000Z');
    assert.equal(exact.start.toISOString(), '2026-03-08T00:30:00.000Z');
});

test('Beijing week rolls over on Monday even if UTC is still Sunday', () => {
    assert.deepEqual(beijingWeek(new Date('2023-12-31T16:00Z')), { start: '2024-01-01', end: '2024-01-07' });
    assert.equal(shiftDateStr('2024-03-01', -1), '2024-02-29');
    assert.equal(shiftDateStr('2026-12-31', 1), '2027-01-01');
});

test('rejects invalid dates and reversed periods, and caps analytics at 366 calendar days', () => {
    for (const invalid of ['2026-02-30', '2025-02-29', '2025-02-29T10:30:00Z', '2024-1-2', 'junk']) {
        assert.throws(() => beijingDateRange(invalid), InvalidDateError);
    }
    assert.throws(() => beijingDateRange('2024-03-02', '2024-03-01'), InvalidDateError);
    const period = buildPeriodContext({ weekStart: '2024-01-01', weekEnd: '2024-12-31' });
    assert.equal(period.periodDurationDays, 366);
    assert.equal(period.compare.startStr, '2022-12-31');
    assert.equal(+period.compare.endExclusive, +period.current.start);
    assert.throws(() => buildPeriodContext({ weekStart: '2024-01-01', weekEnd: '2025-01-01' }), /366/);
});
