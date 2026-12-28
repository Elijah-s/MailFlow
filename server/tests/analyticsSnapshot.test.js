const test = require('node:test');
const assert = require('node:assert/strict');

const {
    buildFallbackSnapshotMeta,
    buildReportSnapshot,
    buildReportStaleness,
    buildSnapshotMeta,
} = require('../utils/analyticsSnapshot');

test('buildReportSnapshot keeps report totals and category stats', () => {
    const snapshot = buildReportSnapshot({
        currentTotal: 178,
        previousTotal: 251,
        changeRate: '-29.08%',
        periodLabel: '03.02-03.08',
        accountLabel: 'ALPHA',
        categoryStats: [{ category: 'account_refund', displayName: '退款', current: 38, previous: 45, changeRate: '↓-15.6%' }],
    });

    assert.equal(snapshot.currentTotal, 178);
    assert.equal(snapshot.previousTotal, 251);
    assert.equal(snapshot.periodLabel, '03.02-03.08');
    assert.equal(snapshot.accountLabel, 'ALPHA');
    assert.ok(Array.isArray(snapshot.categoryStats));
    assert.equal(snapshot.categoryStats.length, 1);
    assert.equal(snapshot.overallDedupe, null);
});

test('buildReportSnapshot stores overall dedupe stats when provided', () => {
    const overallDedupe = {
        current: { uniqueSenders: 10, repeatSenderCount: 2, extraRepeatEmails: 3 },
        previous: { uniqueSenders: 7, repeatSenderCount: 1, extraRepeatEmails: 1 },
    };
    const snapshot = buildReportSnapshot({
        currentTotal: 12,
        previousTotal: 8,
        changeRate: '+50.00%',
        periodLabel: '06.08-06.14',
        accountLabel: 'GammaApp',
        categoryStats: [],
        overallDedupe,
    });

    assert.deepEqual(snapshot.overallDedupe, overallDedupe);
});

test('buildSnapshotMeta stores report baseline and period info', () => {
    const meta = buildSnapshotMeta({
        generatedAt: '2026-03-10T06:55:06.076Z',
        currentPeriod: { start: '2026-03-02', end: '2026-03-08' },
        comparePeriod: { start: '2026-02-23', end: '2026-03-01' },
        filters: { direction: 'incoming', folders: ['INBOX'], excludedCategories: ['duplicate'] },
        currentTotal: 168,
        previousTotal: 251,
        currentMaxUpdatedAt: '2026-03-10T06:54:00.000Z',
        previousMaxUpdatedAt: '2026-03-02T00:00:00.000Z',
        changeRate: '-33.07%',
    });

    assert.equal(meta.generatedAt, '2026-03-10T06:55:06.076Z');
    assert.equal(meta.period.start, '2026-03-02');
    assert.equal(meta.period.compareEnd, '2026-03-01');
    assert.equal(meta.baseline.currentTotal, 168);
    assert.equal(meta.baseline.previousTotal, 251);
    assert.equal(meta.baseline.changeRate, '-33.07%');
});

test('buildReportStaleness marks report stale when totals diverge', () => {
    const meta = buildSnapshotMeta({
        generatedAt: '2026-03-10T06:55:06.076Z',
        currentPeriod: { start: '2026-03-02', end: '2026-03-08' },
        comparePeriod: { start: '2026-02-23', end: '2026-03-01' },
        currentTotal: 168,
        previousTotal: 251,
        currentMaxUpdatedAt: '2026-03-10T06:54:00.000Z',
        previousMaxUpdatedAt: '2026-03-01T12:00:00.000Z',
    });

    const staleness = buildReportStaleness({
        snapshotMeta: meta,
        liveCurrentTotal: 178,
        livePreviousTotal: 251,
        liveCurrentMaxUpdatedAt: '2026-03-12T08:21:31.856Z',
        livePreviousMaxUpdatedAt: '2026-03-01T12:00:00.000Z',
    });

    assert.equal(staleness.isStale, true);
    assert.deepEqual(
        staleness.reasonCodes,
        ['CURRENT_TOTAL_CHANGED', 'CURRENT_PERIOD_DATA_CHANGED'],
    );
    assert.equal(staleness.deltaCurrent, 10);
    assert.equal(staleness.deltaPrevious, 0);
});

test('buildReportStaleness keeps report fresh when live data matches snapshot', () => {
    const meta = buildSnapshotMeta({
        generatedAt: '2026-03-10T06:55:06.076Z',
        currentPeriod: { start: '2026-03-02', end: '2026-03-08' },
        comparePeriod: { start: '2026-02-23', end: '2026-03-01' },
        currentTotal: 178,
        previousTotal: 251,
        currentMaxUpdatedAt: '2026-03-10T06:54:00.000Z',
        previousMaxUpdatedAt: '2026-03-01T12:00:00.000Z',
    });

    const staleness = buildReportStaleness({
        snapshotMeta: meta,
        liveCurrentTotal: 178,
        livePreviousTotal: 251,
        liveCurrentMaxUpdatedAt: '2026-03-10T06:54:00.000Z',
        livePreviousMaxUpdatedAt: '2026-03-01T12:00:00.000Z',
    });

    assert.equal(staleness.isStale, false);
    assert.deepEqual(staleness.reasonCodes, []);
});

test('buildFallbackSnapshotMeta derives totals from legacy reportData shape', () => {
    const legacyMeta = buildFallbackSnapshotMeta({
        createdAt: '2026-03-10T06:55:06.076Z',
        dateRangeStart: '2026-03-02',
        dateRangeEnd: '2026-03-08',
        reportData: {
            summary: {
                current: { total: 168 },
                previous: { total: 251 },
                changeRate: '-33.07%',
            },
        },
    });

    assert.equal(legacyMeta.period.start, '2026-03-02');
    assert.equal(legacyMeta.period.end, '2026-03-08');
    assert.equal(legacyMeta.baseline.currentTotal, 168);
    assert.equal(legacyMeta.baseline.previousTotal, 251);
    assert.equal(legacyMeta.baseline.changeRate, '-33.07%');
});
