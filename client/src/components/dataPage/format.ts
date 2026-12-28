// Number formatting and chart defaults shared by 数据看板 pages.
export const formatCount = (value: number) => new Intl.NumberFormat('en-US').format(Math.round(Number(value) || 0));
export const formatShare = (part: number, whole: number, digits = 0) => (whole > 0 ? `${(part / whole * 100).toFixed(digits)}%` : '—');

/** Relative change, or null when there is no baseline to compare with. */
export function change(current: number, previous: number | null | undefined) {
    if (!previous) return null;
    return (current - previous) / previous;
}

export const chartTooltip = {
    contentStyle: { backgroundColor: 'var(--chart-tooltip-bg)', border: '1px solid var(--chart-tooltip-border)', borderRadius: 6, boxShadow: 'var(--chart-tooltip-shadow)', fontSize: 12 },
    itemStyle: { color: 'var(--text-primary)', padding: '1px 0' },
    labelStyle: { color: 'var(--text-muted)', marginBottom: 4 },
};
