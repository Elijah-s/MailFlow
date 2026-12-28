import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { authorizationEvents } from './authorizationEvents';
import { fetchCurrentUser, type CurrentUser, type PermissionKey } from './authorizationCore';
import { AuthorizationContext, type AuthorizationStatus } from './authorizationContext';

interface AuthorizationProviderProps {
    initialUser: CurrentUser;
    onUserChange?: (user: CurrentUser) => void;
    onUnauthenticated?: () => void;
    children: ReactNode;
}

export default function AuthorizationProvider({ initialUser, onUserChange, onUnauthenticated, children }: AuthorizationProviderProps) {
    const [status, setStatus] = useState<AuthorizationStatus>('ready');
    const [user, setUser] = useState<CurrentUser | null>(initialUser);
    const [lastSuccessAt, setLastSuccessAt] = useState(() => Date.now());
    const inFlightRef = useRef<Promise<CurrentUser | null> | null>(null);
    const lastRevisionRef = useRef(initialUser.authorization.authorizationVersion);

    const refresh = useCallback(async () => {
        if (inFlightRef.current) return inFlightRef.current;
        inFlightRef.current = fetchCurrentUser(lastRevisionRef.current)
            .then(nextUser => {
                lastRevisionRef.current = nextUser.authorization.authorizationVersion;
                setUser(nextUser);
                setStatus('ready');
                setLastSuccessAt(Date.now());
                localStorage.setItem('user', JSON.stringify(nextUser));
                onUserChange?.(nextUser);
                return nextUser;
            })
            .catch(error => {
                const statusCode = (error as { status?: number }).status;
                if (statusCode === 401) {
                    localStorage.removeItem('token');
                    localStorage.removeItem('user');
                    setUser(null);
                    setStatus('unauthenticated');
                    onUnauthenticated?.();
                    return null;
                }
                setUser(null);
                setStatus('unavailable');
                return null;
            })
            .finally(() => {
                inFlightRef.current = null;
            });
        return inFlightRef.current;
    }, [onUnauthenticated, onUserChange]);

    useEffect(() => {
        const unsubscribe = authorizationEvents.subscribe(event => {
            if (event.type === 'permission-denied') {
                void refresh();
            }
        });
        return () => {
            unsubscribe();
        };
    }, [refresh]);

    useEffect(() => {
        const handleFocus = () => {
            if (Date.now() - lastSuccessAt >= 30_000) {
                void refresh();
            }
        };
        window.addEventListener('focus', handleFocus);
        return () => window.removeEventListener('focus', handleFocus);
    }, [lastSuccessAt, refresh]);

    const permissionKeys = useMemo(() => new Set(user?.authorization.effectivePermissionKeys || []), [user]);
    const value = useMemo(() => ({
        status,
        user,
        permissionKeys,
        authorizationVersion: user?.authorization.authorizationVersion || null,
        hasPermission: (key: PermissionKey) => permissionKeys.has(key),
        refresh,
    }), [permissionKeys, refresh, status, user]);

    if (status === 'unavailable') {
        return (
            <div className="auth-blocking-state">
                <h1>权限状态需要刷新</h1>
                <p>当前权限信息不可用，请重新登录系统或稍后重试。</p>
                <button type="button" onClick={() => void refresh()}>重试</button>
            </div>
        );
    }

    if (status === 'unauthenticated') return null;

    return (
        <AuthorizationContext.Provider value={value}>
            {children}
        </AuthorizationContext.Provider>
    );
}
