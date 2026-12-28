import { createContext } from 'react';
import type { CurrentUser, PermissionKey } from './authorizationCore';

export type AuthorizationStatus = 'loading' | 'ready' | 'unavailable' | 'unauthenticated';

export interface AuthorizationContextValue {
    status: AuthorizationStatus;
    user: CurrentUser | null;
    permissionKeys: ReadonlySet<PermissionKey>;
    authorizationVersion: string | null;
    hasPermission: (key: PermissionKey) => boolean;
    refresh: () => Promise<CurrentUser | null>;
}

export const AuthorizationContext = createContext<AuthorizationContextValue | null>(null);
