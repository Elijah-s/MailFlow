import { useState } from 'react';
import { formatCount, formatShare } from './format';
import './CategoryStatsTable.css';

interface OverallDedupeStats {
    uniqueSenders: number;
    repeatSenderCount: number;
    extraRepeatEmails: number;
}

export interface OverallDedupe {
    current: OverallDedupeStats;
    previous: OverallDedupeStats;
}

interface CategoryDedupeStats {
    currentUniqueSenders: number;
    previousUniqueSenders: number;
    currentRepeatSenderCount: number;
    previousRepeatSenderCount: number;
    currentEmailsFromRepeatSenders?: number;
    previousEmailsFromRepeatSenders?: number;
    currentExtraRepeatEmails: number;
    previousExtraRepeatEmails: number;
}

interface CategoryRetentionStats {
    totalUsers: number;
    directDisputeUsers: number;
    retainableUsers?: number;
    retainedUsers: number;
    lostUsers: number;
    retentionRate: string;
}

export interface CategoryStatsRow {
    displayName: string;
    category: string;
    current: number;
    previous: number;
    changeRate?: string;
    change?: string;
    dedupeStats?: CategoryDedupeStats;
    retentionStats?: CategoryRetentionStats;
}

export interface CategoryStatsTotal {
    current: number;
    previous: number;
    changeRate: string;
    overall?: OverallDedupe | null;
}

interface CategoryStatsTableProps {
    rows: CategoryStatsRow[];
    total: CategoryStatsTotal;
    limit?: number;
    showShare?: boolean;
}

function parseTrend(changeRate?: string): 'up' | 'down' | 'stable' {
    if (!changeRate) return 'stable';
    const numericPart = parseFloat(changeRate.replace(/[^-0-9.]/g, ''));
    if (Number.isNaN(numericPart) || Math.abs(numericPart) < 0.01) return 'stable';
    return numericPart > 0 ? 'up' : 'down';
}

function peopleCell(value: number | undefined, hasDedupe: boolean): string {
    if (!hasDedupe || value === undefined || value === null) return '—';
    return formatCount(value);
}

function repeatCell(count?: number, extra?: number): string {
    if (!count) return '—';
    return `${count} 人，多出 ${extra || 0} 封`;
}

function retentionNote(row: CategoryStatsRow, showShare: boolean): string | null {
    const retention = row.retentionStats;
    if (!retention) return null;

    if (showShare) {
        return `挽留口径：${retention.totalUsers} 位用户 / ${row.current} 封邮件，成功 ${retention.retainedUsers} 人，失败 ${retention.lostUsers} 人，挽留率 ${retention.retentionRate}。`;
    }

    return `挽留口径：${retention.totalUsers} 位用户 / ${row.current} 封，挽留成功 ${retention.retainedUsers} 人、失败 ${retention.lostUsers} 人，首封即争议的 ${retention.directDisputeUsers} 人不计入，挽留率 ${retention.retentionRate}。`;
}

function CategoryStatsTable({ rows, total, limit, showShare = false }: CategoryStatsTableProps) {
    const [expanded, setExpanded] = useState(false);
    const hasMore = limit !== undefined && rows.length > limit;
    const visibleRows = limit !== undefined && !expanded ? rows.slice(0, limit) : rows;
    const totalTrend = parseTrend(total.changeRate);
    const overallCurrent = total.overall?.current;
    const overallPrevious = total.overall?.previous;

    return <>
        <div className="cst-wrap">
            <table className="dp-table cst-table">
                <thead>
                    <tr>
                        <th>问题类型</th>
                        <th className="is-num">本期封数</th>
                        <th className="is-num">本期人数</th>
                        <th className="is-num">上期封数</th>
                        <th className="is-num">上期人数</th>
                        <th className="is-num">变化</th>
                        <th className="is-num">重复来信</th>
                        {showShare && <th className="is-num">占比</th>}
                    </tr>
                </thead>
                <tbody>
                    <tr className="cst-total">
                        <td>合计</td>
                        <td className="is-num">{formatCount(total.current)}</td>
                        <td className="is-num">{overallCurrent ? formatCount(overallCurrent.uniqueSenders) : '—'}</td>
                        <td className="is-num">{formatCount(total.previous)}</td>
                        <td className="is-num">{overallPrevious ? formatCount(overallPrevious.uniqueSenders) : '—'}</td>
                        <td className={`is-num cst-change is-${totalTrend}`}>{total.changeRate || '—'}</td>
                        <td className="is-num">{overallCurrent ? repeatCell(overallCurrent.repeatSenderCount, overallCurrent.extraRepeatEmails) : '—'}</td>
                        {showShare && <td className="is-num cst-share">
                            <span className="dp-meter"><i style={{ width: total.current > 0 ? '100%' : '0%' }} /></span>
                            {formatShare(total.current, total.current)}
                        </td>}
                    </tr>
                    {visibleRows.map((row, index) => {
                        const changeText = row.changeRate || row.change || '—';
                        const trend = parseTrend(changeText);
                        const note = retentionNote(row, showShare);
                        const hasDedupe = Boolean(row.dedupeStats);

                        return <tr key={`${row.category}-${index}`}>
                            <td>
                                <strong>{row.displayName || row.category}</strong>
                                {note && <p>{note}</p>}
                            </td>
                            <td className="is-num">{formatCount(row.current)}</td>
                            <td className="is-num">{peopleCell(row.dedupeStats?.currentUniqueSenders, hasDedupe)}</td>
                            <td className="is-num">{formatCount(row.previous)}</td>
                            <td className="is-num">{peopleCell(row.dedupeStats?.previousUniqueSenders, hasDedupe)}</td>
                            <td className={`is-num cst-change is-${trend}`}>{changeText}</td>
                            <td className="is-num">{repeatCell(row.dedupeStats?.currentRepeatSenderCount, row.dedupeStats?.currentExtraRepeatEmails)}</td>
                            {showShare && <td className="is-num cst-share">
                                <span className="dp-meter"><i style={{ width: `${Math.min(100, row.current / Math.max(1, total.current) * 100)}%` }} /></span>
                                {formatShare(row.current, total.current)}
                            </td>}
                        </tr>;
                    })}
                </tbody>
            </table>
        </div>
        {hasMore && <button type="button" className="cst-toggle" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
            {expanded ? '收起' : `展开全部（共 ${rows.length} 类）`}
        </button>}
    </>;
}

export default CategoryStatsTable;
