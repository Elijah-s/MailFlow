import { Component, createRef, type ReactNode, type KeyboardEvent } from 'react';
import type { EmailListItem } from '../api/client';

type Props = { rows: EmailListItem[]; renderRow: (row: EmailListItem) => ReactNode };
type WindowState = { top: number; height: number; focused: number | null; revision: number };
const estimate = 52;
function indexAt(offsets: number[], y: number) {
    let lo = 0, hi = offsets.length - 1;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (offsets[mid + 1] > y) hi = mid;
        else lo = mid + 1;
    }
    return lo;
}

// The scroll container and its small-list snapshot logic stay mounted across the threshold.
export default class MailListViewport extends Component<Props, WindowState> {
    state: WindowState = { top: 0, height: 0, focused: null, revision: 0 };
    private marker = createRef<HTMLDivElement>();
    private body: HTMLElement | null = null;
    private observer?: ResizeObserver;
    private heights = new Map<number, number>();
    private layout?: {rows: EmailListItem[]; revision: number; offsets: number[]; indexes: Map<number,number>};
    private width = 0;
    private listening = false;
    private lastLayout?: ReturnType<MailListViewport['positions']>;

    private positions() {
        const { rows } = this.props;
        const { revision } = this.state;
        if (this.layout?.rows === rows && this.layout.revision === revision) return this.layout;
        const offsets = [0], indexes = new Map<number,number>();
        rows.forEach(({id}, i) => {
            offsets.push(offsets[i] + (this.heights.get(id) ?? estimate));
            indexes.set(id,i);
        });
        this.layout = { rows, revision, offsets, indexes };
        return this.layout;
    }
    private scroll = () => {
        const body = this.body;
        if (body && (body.scrollTop !== this.state.top || body.clientHeight !== this.state.height)) {
            this.setState({ top: body.scrollTop, height: body.clientHeight });
        }
    };
    private measure = () => {
        const body = this.body;
        if (!body || !this.listening) return;
        let changed = false;
        if (body.clientWidth !== this.width) {
            this.width = body.clientWidth;
            this.heights.clear();
            changed = true;
        }
        for (const row of body.querySelectorAll<HTMLElement>('[data-email-id]')) {
            const id = Number(row.dataset.emailId), height = row.getBoundingClientRect().height;
            if (height > 0 && this.heights.get(id) !== height) {
                this.heights.set(id,height);
                changed = true;
            }
        }
        if (changed) this.setState(prev => ({ revision: prev.revision + 1 }));
        this.scroll();
    };
    private detach() {
        this.body?.removeEventListener('scroll',this.scroll);
        this.observer?.disconnect();
        this.listening = false;
    }
    private observe() {
        const body = this.marker.current?.parentElement;
        if (!body) {
            this.detach();
            this.lastLayout = undefined;
            return;
        }
        if (!this.listening) {
            this.body = body;
            this.listening = true;
            body.addEventListener('scroll',this.scroll,{passive:true});
            if (typeof ResizeObserver !== 'undefined') this.observer = new ResizeObserver(this.measure);
        }
        this.observer?.disconnect();
        this.observer?.observe(body);
        for (const node of body.querySelectorAll('[data-email-id]')) this.observer?.observe(node);
        this.lastLayout = this.positions();
        if (this.heights.size > this.props.rows.length) {
            for (const id of this.heights.keys()) if (!this.lastLayout.indexes.has(id)) this.heights.delete(id);
        }
        this.measure();
    }
    componentDidMount() { this.observe(); }
    componentWillUnmount() { this.detach(); }
    getSnapshotBeforeUpdate(prev: Props, state: WindowState) {
        if (!this.body || !this.lastLayout || (prev.rows === this.props.rows && state.revision === this.state.revision)) return null;
        const { offsets, rows } = this.lastLayout;
        const top = this.body.scrollTop, first = indexAt(offsets,top);
        return [first,first+1,first-1].filter(i=>rows[i]).map(i=>({id:rows[i].id,delta:top-offsets[i]}));
    }
    componentDidUpdate(_prev: Props, _state: WindowState, anchors: ReturnType<MailListViewport['getSnapshotBeforeUpdate']>) {
        const body = this.body;
        if (body && anchors) {
            const layout = this.positions();
            for (const anchor of anchors) {
                const index = layout.indexes.get(anchor.id);
                if (index !== undefined) {
                    body.scrollTop = layout.offsets[index] + anchor.delta;
                    break;
                }
            }
        }
        if (this.state.focused != null && !this.positions().indexes.has(this.state.focused) && body && anchors) {
            const old = this.lastLayout?.indexes.get(this.state.focused) ?? 0;
            const next = this.props.rows[Math.min(old, this.props.rows.length-1)];
            if (next && document.activeElement === document.body) {
                body.querySelector<HTMLElement>('[data-email-id="'+next.id+'"]')?.focus({preventScroll:true});
            }
        }
        this.observe();
    }
    restoreFocus(id: number) {
        const body = this.body;
        if (!body || !this.positions().indexes.has(id)) return;
        this.setState({top:body.scrollTop,focused:id}, () => {
            body.querySelector<HTMLElement>('[data-email-id="'+id+'"]')?.focus({preventScroll:true});
        });
    }
    private navigate = (event: KeyboardEvent<HTMLDivElement>) => {
        const id = Number((event.target as HTMLElement).closest<HTMLElement>('[data-email-id]')?.dataset.emailId);
        const { offsets, indexes, rows } = this.positions();
        const index = indexes.get(id);
        if (index === undefined || !this.body) return;
        const step = event.key === 'ArrowDown' || (event.key === 'Tab' && !event.shiftKey) ? 1
            : event.key === 'ArrowUp' || (event.key === 'Tab' && event.shiftKey) ? -1 : 0;
        const target = index + step;
        if (!step || !rows[target]) return;
        event.preventDefault();
        const body = this.body;
        if (offsets[target] < body.scrollTop) body.scrollTop = offsets[target];
        if (offsets[target+1] > body.scrollTop + body.clientHeight) body.scrollTop = offsets[target+1] - body.clientHeight;
        this.restoreFocus(rows[target].id);
    };
    render() {
        const {rows, renderRow} = this.props;
        if (rows.length <= 200) return rows.map(renderRow);
        const {top,height,focused} = this.state;
        const {offsets,indexes} = this.positions();
        const start = indexAt(offsets,Math.max(0,top-height));
        const end = Math.min(rows.length,indexAt(offsets,top+2*(height || 720))+2);
        const focusIndex = focused === null ? undefined : indexes.get(focused);
        const visible = rows.slice(start,end).map((_,i)=>start+i);
        if (focusIndex !== undefined && focusIndex < start) visible.unshift(focusIndex);
        if (focusIndex !== undefined && focusIndex >= end) visible.push(focusIndex);
        return <div ref={this.marker} className="mail-window" style={{height:offsets[rows.length]}}
            onKeyDown={this.navigate} onFocus={event => {
                const id = Number((event.target as HTMLElement).dataset.emailId);
                if (Number.isFinite(id)) this.setState({focused:id});
            }}>
            {visible.map(i => <div key={rows[i].id} className="mail-window-slot" style={{top:offsets[i]}}>
                {renderRow(rows[i])}
            </div>)}
        </div>;
    }
}
