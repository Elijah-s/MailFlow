export const AUTHORIZATION_KEYSET_VERSION_HEADER = 'X-Authorization-Keyset-Version';
export const AUTHORIZATION_KEYSET_VERSION = '4';

const KNOWN_PERMISSION_KEYS = [
    'personnel:view',
    'personnel:effective-access:view',
    'personnel:audit:view',
    'personnel:account:manage',
    'personnel:membership:manage',
    'personnel:policy:manage',
    'email:view',
    'email:write',
    'email:compose',
    'email:assign',
    'email:delete',
    'analytics:view',
    'analytics:manage',
    'analytics:prompt:manage',
    'reply-audit:view',
    'quality-review:view',
    'quality-review:manage',
    'token-usage:view',
    'dispute:view',
    'dispute:query',
    'ai:assist:use',
    'ai:chat:use',
    'ai:config:view',
    'ai:config:manage',
    'mail-account:manage',
    'mail-sync:manage',
    'ticket-category:manage',
    'announcement:manage',
    'external-api:view',
    'external-api:manage',
    'reply-faq:use',
    'reply-faq:manage',
    'notification:manage',
    'knowledge:chat:use',
    'knowledge:config:manage',
] as const;

export type PermissionKey = typeof KNOWN_PERMISSION_KEYS[number];

const KNOWN_PERMISSION_SET = new Set<string>(KNOWN_PERMISSION_KEYS);

interface AuthorizationGroup {
    id: string;
    key: string;
    kind: 'customer_service' | 'support' | 'operations';
    name: string;
}

interface EffectiveAuthorization {
    state: 'ready';
    isRoot: boolean;
    group: AuthorizationGroup | null;
    position: 'member' | 'leader' | null;
    effectivePermissionKeys: PermissionKey[];
    sources: Array<{ key: PermissionKey; source: string }>;
    canReceiveAssignedEmails?: boolean;
    authorizationVersion: string;
}

export interface FeatureFlags {
    knowledgeEnabled?: boolean;
    aiReplySuggestionsEnabled?: boolean;
    botNotificationEnabled?: boolean;
}

export interface CurrentUser {
    id: number;
    username: string;
    displayName: string;
    role: 'superadmin' | 'agent';
    department?: 'operations' | 'support' | 'agent';
    avatar?: string | null;
    canManageAdminRole?: boolean;
    authorization: EffectiveAuthorization;
    features?: FeatureFlags;
}

function parseCanonicalRevision(value: unknown): string {
    if (typeof value !== 'string') {
        throw new Error('authorization revision must be a string');
    }
    if (!/^(0|[1-9][0-9]*)$/.test(value)) {
        throw new Error('authorization revision must be canonical unsigned decimal');
    }
    return value;
}

function parsePermissionKey(value: unknown): PermissionKey {
    if (typeof value !== 'string' || !KNOWN_PERMISSION_SET.has(value)) {
        throw new Error(`unknown permission key: ${String(value)}`);
    }
    return value as PermissionKey;
}

export function normalizeCurrentUser(payload: unknown, previousRevision: string | null = null): CurrentUser {
    if (!payload || typeof payload !== 'object') throw new Error('missing user payload');
    const raw = payload as Record<string, unknown>;
    const authorization = raw.authorization;
    if (!authorization || typeof authorization !== 'object') throw new Error('missing authorization payload');
    const auth = authorization as Record<string, unknown>;
    if (auth.state !== 'ready') throw new Error('authorization is not ready');
    const authorizationVersion = parseCanonicalRevision(auth.authorizationVersion);
    if (previousRevision !== null && BigInt(authorizationVersion) < BigInt(previousRevision)) {
        throw new Error('authorization revision moved backwards');
    }
    if (!Array.isArray(auth.effectivePermissionKeys)) throw new Error('permission keys must be an array');
    const effectivePermissionKeys = [...new Set(auth.effectivePermissionKeys.map(parsePermissionKey))];
    const sources = Array.isArray(auth.sources)
        ? auth.sources.map(item => {
            if (!item || typeof item !== 'object') throw new Error('invalid authorization source');
            const source = item as Record<string, unknown>;
            return {
                key: parsePermissionKey(source.key),
                source: typeof source.source === 'string' ? source.source : '',
            };
        })
        : [];
    const group = auth.group && typeof auth.group === 'object'
        ? auth.group as AuthorizationGroup
        : null;
    const position = auth.position === 'member' || auth.position === 'leader' ? auth.position : null;

    const rawFeatures = raw.features && typeof raw.features === 'object'
        ? raw.features as Record<string, unknown>
        : null;
    const features: FeatureFlags | undefined = rawFeatures ? {
        knowledgeEnabled: rawFeatures.knowledgeEnabled === true,
        aiReplySuggestionsEnabled: rawFeatures.aiReplySuggestionsEnabled === true,
        botNotificationEnabled: rawFeatures.botNotificationEnabled === true,
    } : undefined;

    return {
        id: Number(raw.id),
        username: String(raw.username || ''),
        displayName: String(raw.displayName || ''),
        role: raw.role === 'superadmin' ? 'superadmin' : 'agent',
        department: raw.department === 'operations' || raw.department === 'support' || raw.department === 'agent' ? raw.department : undefined,
        avatar: typeof raw.avatar === 'string' ? raw.avatar : null,
        canManageAdminRole: raw.canManageAdminRole === true,
        authorization: {
            state: 'ready',
            isRoot: auth.isRoot === true,
            group,
            position,
            effectivePermissionKeys,
            sources,
            canReceiveAssignedEmails: auth.canReceiveAssignedEmails === true,
            authorizationVersion,
        },
        ...(features ? { features } : {}),
    };
}

export async function fetchCurrentUser(previousRevision: string | null = null): Promise<CurrentUser> {
    const token = localStorage.getItem('token');
    if (!token) throw Object.assign(new Error('missing token'), { status: 401 });
    const response = await fetch('/api/auth/me', {
        cache: 'no-store',
        headers: {
            Authorization: `Bearer ${token}`,
            [AUTHORIZATION_KEYSET_VERSION_HEADER]: AUTHORIZATION_KEYSET_VERSION,
        },
    });
    if (!response.ok) {
        throw Object.assign(new Error(`auth me failed: ${response.status}`), { status: response.status });
    }
    return normalizeCurrentUser(await response.json(), previousRevision);
}

export function hasEffectivePermission(user: CurrentUser | null | undefined, key: PermissionKey): boolean {
    return Boolean(user?.authorization.effectivePermissionKeys.includes(key));
}

export function isKnowledgeFeatureEnabled(user: CurrentUser | null | undefined): boolean {
    return user?.features?.knowledgeEnabled !== false;
}

export function isAiReplyFeatureEnabled(user: CurrentUser | null | undefined): boolean {
    return isKnowledgeFeatureEnabled(user) && user?.features?.aiReplySuggestionsEnabled !== false;
}

export function isBotNotificationFeatureEnabled(user: CurrentUser | null | undefined): boolean {
    return user?.features?.botNotificationEnabled !== false;
}

export function hasKnowledgeChatPermission(user: CurrentUser | null | undefined): boolean {
    return isKnowledgeFeatureEnabled(user)
        && user?.authorization.state === 'ready'
        && hasEffectivePermission(user, 'knowledge:chat:use');
}

export function hasReplySuggestionPermission(user: CurrentUser | null | undefined): boolean {
    return isAiReplyFeatureEnabled(user)
        && hasKnowledgeChatPermission(user)
        && user?.authorization.isRoot === true;
}

export function getUserGroupLabel(user: CurrentUser | null | undefined): string {
    if (!user) return '';
    if (user.authorization.isRoot) return '管理员';
    if (user.authorization.group?.kind === 'operations') return '运营组';
    if (user.authorization.group?.kind === 'support') return '支持组';
    if (user.authorization.group?.kind === 'customer_service') {
        return user.authorization.position === 'leader' ? '客服组长' : '客服';
    }
    return '未分组';
}
