import type { ReactNode } from 'react';
import { ArrowDownRight, ArrowUpRight } from 'lucide-react';
import { formatCount, formatShare } from './format';
import './DataPage.css';

function Delta({ value }: { value: number | null }) {
    if (value === null || !Number.isFinite(value)) return null;
    const up = value >= 0;
    return <span className={`dp-delta ${up ? 'is-up' : 'is-down'}`}>{up ? <ArrowUpRight size={13} /> : <ArrowDownRight size={13} />}{Math.abs(value * 100).toFixed(1)}%</span>;
}

export function DataPageTop({ title, meta, tools }: { title: string; meta?: ReactNode; tools?: ReactNode }) {
    return <header className="dp-top">
        <div className="dp-kicker"><h2>{title}</h2>{meta && <small>{meta}</small>}</div>
        {tools && <div className="dp-tools">{tools}</div>}
    </header>;
}

export function Hero({ value, unit, children }: { value: string; unit: string; children?: ReactNode }) {
    return <section className="dp-hero">
        <p className="dp-hero-figure"><strong>{value}</strong><span>{unit}</span></p>
        {children && <p className="dp-lede">{children}</p>}
    </section>;
}

export function SectionLabel({ title, meta, children }: { title: ReactNode; meta?: ReactNode; children?: ReactNode }) {
    return <h3 className="dp-label"><span className="dp-label-title">{title}{children}</span>{meta !== undefined && <span className="dp-label-meta">{meta}</span>}</h3>;
}

interface RankItem { key: string; label: string; value: number; color?: string }
export function RankList({ items, total, limit = 10 }: { items: RankItem[]; total?: number; limit?: number }) {
    const top = items.slice(0, limit);
    const max = Math.max(1, ...top.map(item => item.value));
    const sum = total ?? items.reduce((acc, item) => acc + item.value, 0);
    return <ol className="dp-rank">{top.map((item, index) => <li key={item.key}>
        <em>{String(index + 1).padStart(2, '0')}</em>
        <span className="dp-rank-name" title={item.label}>{item.label}</span>
        <i style={{ width: `${item.value / max * 100}%`, ...(item.color ? { background: item.color } : {}) }} />
        <b>{formatCount(item.value)}</b>
        <small>{formatShare(item.value, sum)}</small>
    </li>)}</ol>;
}

interface FunnelStep { key: string; label: string; value: number; warn?: boolean; action?: ReactNode }
export function Funnel({ steps, base }: { steps: FunnelStep[]; base: number }) {
    return <div className="dp-funnel">{steps.map((step, index) => <div key={step.key} className={step.warn ? 'is-warn' : undefined}>
        <span>{step.label}</span>
        <i style={{ width: `${base ? Math.min(100, step.value / base * 100) : 0}%`, ...(step.warn ? {} : { opacity: Math.max(0.36, 0.82 - index * 0.2) }) }} />
        <b>{formatCount(step.value)}</b>
        <span>{step.action}</span>
    </div>)}</div>;
}

interface StackItem { key: string; label: string; value: number; color: string }
export function StackBar({ items }: { items: StackItem[] }) {
    const total = items.reduce((acc, item) => acc + item.value, 0);
    return <>
        <div className="dp-stack" aria-hidden="true">{items.filter(item => item.value > 0).map(item => <i key={item.key} style={{ flexGrow: item.value, background: item.color }} />)}</div>
        <ul className="dp-legend">{items.map(item => <li key={item.key}><i style={{ background: item.color }} /><span>{item.label}</span><b>{formatCount(item.value)}</b><small>{formatShare(item.value, total)}</small></li>)}</ul>
    </>;
}

interface Kpi { key: string; label: string; value: ReactNode; delta?: number | null; note?: ReactNode; title?: string }
export function KpiRow({ items }: { items: Kpi[] }) {
    return <dl className="dp-kpis">{items.map(item => <div key={item.key} title={item.title}>
        <dt>{item.label}</dt><dd>{item.value}{item.delta !== undefined && <Delta value={item.delta} />}</dd>{item.note && <small>{item.note}</small>}
    </div>)}</dl>;
}
