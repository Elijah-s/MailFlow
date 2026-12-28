import { describe, expect, it } from 'vitest';
import {
    canAccessAiChat,
    canManageApiInfo,
    canManageQualityReview,
    canViewAnalytics,
    canViewApiInfo,
    canViewDispute,
    canViewQualityReview,
    canViewTokenUsage,
} from './dashboardPermissions';

describe('dashboardPermissions', () => {
    const userWith = (effectivePermissionKeys: string[]) => ({
        role: 'agent',
        department: 'agent',
        username: 'agent-a',
        displayName: '客服',
        authorization: { effectivePermissionKeys },
    });

    it('does not infer dashboard access from user names without permission keys', () => {
        expect(canViewQualityReview({ role: 'agent', department: 'agent', username: 'lead_a', displayName: '组长甲' })).toBe(false);
        expect(canViewApiInfo({ role: 'agent', department: 'agent', displayName: ' 组长乙 ' })).toBe(false);
    });

    it('uses effective permission keys for dashboard visibility', () => {
        const user = userWith([
            'analytics:view',
            'quality-review:view',
            'external-api:view',
            'token-usage:view',
            'dispute:view',
            'ai:chat:use',
        ]);

        expect(canViewAnalytics(user)).toBe(true);
        expect(canViewQualityReview(user)).toBe(true);
        expect(canViewApiInfo(user)).toBe(true);
        expect(canViewTokenUsage(user)).toBe(true);
        expect(canViewDispute(user)).toBe(true);
        expect(canAccessAiChat(user)).toBe(true);
        expect(canManageApiInfo(user)).toBe(false);
        expect(canManageQualityReview(user)).toBe(false);
    });

    it('uses separate manage keys without role or department fallback', () => {
        expect(canManageApiInfo(userWith(['external-api:manage']))).toBe(true);
        expect(canManageQualityReview(userWith(['quality-review:manage']))).toBe(true);
        expect(canManageApiInfo({ role: 'superadmin', displayName: '管理员' })).toBe(false);
        expect(canManageQualityReview({ role: 'agent', department: 'support', displayName: '支持' })).toBe(false);
    });
});
