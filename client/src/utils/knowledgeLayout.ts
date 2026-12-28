export type KnowledgeLayoutPref = 'auto' | 'dock' | 'float';

const DOCK_MIN_WIDTH = 340;
const DOCK_MAX_WIDTH = 640;
const DOCK_DEFAULT_WIDTH = 400;
const AUTO_DOCK_DETAIL_MIN = 1000;
const FORCED_DOCK_DETAIL_MIN = 640;
const LAYOUT_STORAGE_KEY = 'knowledge-layout';
const DOCK_WIDTH_STORAGE_KEY = 'knowledge-dock-width';

export const clampDockWidth = (width: number) => Math.round(Math.min(Math.max(width, DOCK_MIN_WIDTH), DOCK_MAX_WIDTH));

/** `available` is the width holding both the mail stage and the dock column, so docking does not change the answer. */
export function resolveKnowledgeLayout(pref: KnowledgeLayoutPref, available: number, dockWidth: number): 'dock' | 'float' {
    if (pref === 'float') return 'float';
    const detail = available - dockWidth;
    return detail >= (pref === 'dock' ? FORCED_DOCK_DETAIL_MIN : AUTO_DOCK_DETAIL_MIN) ? 'dock' : 'float';
}

export function readLayoutPref(): KnowledgeLayoutPref {
    try {
        const value = localStorage.getItem(LAYOUT_STORAGE_KEY);
        return value === 'dock' || value === 'float' ? value : 'auto';
    } catch { return 'auto'; }
}

export function writeLayoutPref(pref: KnowledgeLayoutPref) {
    try { localStorage.setItem(LAYOUT_STORAGE_KEY, pref); } catch { /* storage unavailable */ }
}

export function readDockWidth(): number {
    try {
        const value = Number(localStorage.getItem(DOCK_WIDTH_STORAGE_KEY));
        return localStorage.getItem(DOCK_WIDTH_STORAGE_KEY) && Number.isFinite(value) ? clampDockWidth(value) : DOCK_DEFAULT_WIDTH;
    } catch { return DOCK_DEFAULT_WIDTH; }
}

export function writeDockWidth(width: number) {
    try { localStorage.setItem(DOCK_WIDTH_STORAGE_KEY, String(width)); } catch { /* storage unavailable */ }
}
