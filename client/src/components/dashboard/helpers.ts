import type { DashboardModule } from './types';

const DASHBOARD_ACTIVE_MODULE_STORAGE_KEY = 'dashboard_active_module';

const DASHBOARD_MODULES: DashboardModule[] = ['overview', 'tickets', 'agent-stats', 'analytics', 'quality-review', 'dispute-logs', 'api-info', 'token-usage', 'chat'];

export const isDashboardModule = (value: string | null): value is DashboardModule => (
    Boolean(value) && DASHBOARD_MODULES.includes(value as DashboardModule)
);

export const readSavedDashboardModule = () => {
    try {
        return localStorage.getItem(DASHBOARD_ACTIVE_MODULE_STORAGE_KEY);
    } catch {
        return null;
    }
};

export const saveDashboardModule = (module: DashboardModule) => {
    try {
        localStorage.setItem(DASHBOARD_ACTIVE_MODULE_STORAGE_KEY, module);
    } catch {
        // 页面导航不应因为存储不可用而失败。
    }
};


// Helper: Generate short label from email domain

const DOMAIN_LABEL_MAP: Record<string, string> = {};

export function getShortLabelFromEmail(email: string): string {
    if (!email) return '??';
    try {
        const domain = email.split('@')[1];
        if (!domain) return '??';
        const mainPart = domain.split('.')[0].toLowerCase();
        // Check known mappings first
        if (DOMAIN_LABEL_MAP[mainPart]) {
            return DOMAIN_LABEL_MAP[mainPart];
        }
        // Fallback: first 3 chars uppercase
        return mainPart.slice(0, 3).toUpperCase();
    } catch {
        return '??';
    }
}

export const isHandledByReplyProcess = (email?: { isReplied?: boolean; handlingStatus?: string | null } | null) => {
    if (!email) return false;
    return Boolean(email.isReplied) || ['replied_closed', 'replied_followup', 'on_hold'].includes(email.handlingStatus || '');
};
