import type { PermissionKey } from '../auth/authorization';

interface ReplyFaqUserLike {
    role?: 'superadmin' | 'agent' | string;
    department?: 'operations' | 'support' | 'agent' | string;
    authorization?: {
        effectivePermissionKeys?: PermissionKey[] | string[];
    };
}

function hasPermission(user: ReplyFaqUserLike | null | undefined, key: PermissionKey) {
    return Boolean(user?.authorization?.effectivePermissionKeys?.includes(key));
}

export function canUseReplyFaq(user: ReplyFaqUserLike | null | undefined) {
    return hasPermission(user, 'reply-faq:use');
}

export function canManageReplyFaq(user: ReplyFaqUserLike | null | undefined) {
    return hasPermission(user, 'reply-faq:manage');
}
