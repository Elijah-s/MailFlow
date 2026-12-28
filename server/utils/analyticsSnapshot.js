function normalizeDateTime(value) {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function normalizeNumber(value) {
    if (value === null || value === undefined || value === '') return null;
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
}

function buildReportSnapshot({ currentTotal, previousTotal, changeRate, periodLabel, accountLabel, categoryStats, overallDedupe = null }) {
    return {
        currentTotal,
        previousTotal,
        changeRate,
        periodLabel,
        accountLabel,
        categoryStats,
        overallDedupe,
    };
}

function buildSnapshotMeta({
    generatedAt,
    currentPeriod,
    comparePeriod,
    filters,
    currentTotal,
    previousTotal,
    currentMaxUpdatedAt,
    previousMaxUpdatedAt,
    changeRate = null,
}) {
    return {
        snapshotVersion: 1,
        dataSource: 'snapshot',
        generatedAt: normalizeDateTime(generatedAt),
        period: {
            start: currentPeriod?.start || null,
            end: currentPeriod?.end || null,
            compareStart: comparePeriod?.start || null,
            compareEnd: comparePeriod?.end || null,
        },
        filters: filters || null,
        baseline: {
            currentTotal: normalizeNumber(currentTotal),
            previousTotal: normalizeNumber(previousTotal),
            changeRate: typeof changeRate === 'string' ? changeRate : null,
            currentMaxUpdatedAt: normalizeDateTime(currentMaxUpdatedAt),
            previousMaxUpdatedAt: normalizeDateTime(previousMaxUpdatedAt),
        },
    };
}

function buildFallbackSnapshotMeta(report) {
    if (!report) return null;

    const reportData = report.reportData || {};
    const summary = reportData.summary || {};

    return buildSnapshotMeta({
        generatedAt: report.createdAt,
        currentPeriod: {
            start: report.dateRangeStart || null,
            end: report.dateRangeEnd || null,
        },
        comparePeriod: {
            start: null,
            end: null,
        },
        filters: null,
        currentTotal: reportData.currentTotal ?? summary.current?.total ?? null,
        previousTotal: reportData.previousTotal ?? summary.previous?.total ?? null,
        currentMaxUpdatedAt: null,
        previousMaxUpdatedAt: null,
        changeRate: reportData.changeRate ?? summary.changeRate ?? null,
    });
}

function buildReportStaleness({
    snapshotMeta,
    liveCurrentTotal,
    livePreviousTotal,
    liveCurrentMaxUpdatedAt,
    livePreviousMaxUpdatedAt,
}) {
    if (!snapshotMeta) return null;

    const snapshotGeneratedAt = normalizeDateTime(snapshotMeta.generatedAt);
    const snapshotCurrentTotal = normalizeNumber(snapshotMeta.baseline?.currentTotal);
    const snapshotPreviousTotal = normalizeNumber(snapshotMeta.baseline?.previousTotal);
    const liveCurrent = normalizeNumber(liveCurrentTotal);
    const livePrevious = normalizeNumber(livePreviousTotal);
    const liveCurrentUpdatedAt = normalizeDateTime(liveCurrentMaxUpdatedAt);
    const livePreviousUpdatedAt = normalizeDateTime(livePreviousMaxUpdatedAt);

    const reasonCodes = [];

    if (snapshotCurrentTotal !== null && liveCurrent !== null && snapshotCurrentTotal !== liveCurrent) {
        reasonCodes.push('CURRENT_TOTAL_CHANGED');
    }

    if (snapshotPreviousTotal !== null && livePrevious !== null && snapshotPreviousTotal !== livePrevious) {
        reasonCodes.push('COMPARE_TOTAL_CHANGED');
    }

    if (snapshotGeneratedAt && liveCurrentUpdatedAt && liveCurrentUpdatedAt > snapshotGeneratedAt) {
        reasonCodes.push('CURRENT_PERIOD_DATA_CHANGED');
    }

    if (snapshotGeneratedAt && livePreviousUpdatedAt && livePreviousUpdatedAt > snapshotGeneratedAt) {
        reasonCodes.push('COMPARE_PERIOD_DATA_CHANGED');
    }

    const candidates = [liveCurrentUpdatedAt, livePreviousUpdatedAt].filter(Boolean).sort();

    return {
        isStale: reasonCodes.length > 0,
        reasonCodes,
        snapshotGeneratedAt,
        snapshotCurrentTotal,
        snapshotPreviousTotal,
        liveCurrentTotal: liveCurrent,
        livePreviousTotal: livePrevious,
        deltaCurrent: snapshotCurrentTotal !== null && liveCurrent !== null ? liveCurrent - snapshotCurrentTotal : null,
        deltaPrevious: snapshotPreviousTotal !== null && livePrevious !== null ? livePrevious - snapshotPreviousTotal : null,
        lastDataChangeAt: candidates.length > 0 ? candidates[candidates.length - 1] : null,
    };
}

module.exports = {
    buildFallbackSnapshotMeta,
    buildReportSnapshot,
    buildReportStaleness,
    buildSnapshotMeta,
};
