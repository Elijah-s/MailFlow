interface ReplyFaqUserLike {
    role?: 'superadmin' | 'admin' | 'agent' | string;
    department?: 'operations' | 'support' | 'agent' | string;
}

export function canUseReplyFaq(user: ReplyFaqUserLike | null | undefined) {
    if (!user) return false;
    if (user.role === 'superadmin' || user.role === 'admin') return true;
    return ['support', 'operations', 'agent'].includes(String(user.department || ''));
}

export function canManageReplyFaq(user: ReplyFaqUserLike | null | undefined) {
    if (!user) return false;
    if (user.role === 'superadmin' || user.role === 'admin') return true;
    return user.department === 'support';
}

export function canAccessAutoReply(user: ReplyFaqUserLike | null | undefined) {
    if (!user) return false;
    if (user.role === 'superadmin' || user.role === 'admin') return true;
    return user.department === 'support';
}

export function canTriggerAutoReply(user: ReplyFaqUserLike | null | undefined) {
    return canAccessAutoReply(user);
}
