import type { PermissionKey } from '../auth/authorization';

export interface DashboardPermissionUser {
    id?: number;
    role?: 'superadmin' | 'agent' | string;
    department?: 'operations' | 'support' | 'agent' | string;
    username?: string | null;
    displayName?: string | null;
    authorization?: {
        effectivePermissionKeys?: PermissionKey[] | string[];
    };
}

function hasPermission(user: DashboardPermissionUser | null | undefined, key: PermissionKey) {
    return Boolean(user?.authorization?.effectivePermissionKeys?.includes(key));
}

export function canViewQualityReview(user: DashboardPermissionUser | null | undefined) {
    return hasPermission(user, 'quality-review:view');
}

export function canManageQualityReview(user: DashboardPermissionUser | null | undefined) {
    return hasPermission(user, 'quality-review:manage');
}

export function canViewApiInfo(user: DashboardPermissionUser | null | undefined) {
    return hasPermission(user, 'external-api:view');
}

export function canManageApiInfo(user: DashboardPermissionUser | null | undefined) {
    return hasPermission(user, 'external-api:manage');
}

export function canViewTokenUsage(user: DashboardPermissionUser | null | undefined) {
    return hasPermission(user, 'token-usage:view');
}

export function canAccessAiChat(user: DashboardPermissionUser | null | undefined) {
    return hasPermission(user, 'ai:chat:use');
}

export function canViewAnalytics(user: DashboardPermissionUser | null | undefined) {
    return hasPermission(user, 'analytics:view');
}

export function canViewDispute(user: DashboardPermissionUser | null | undefined) {
    return hasPermission(user, 'dispute:view');
}
