// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';

import { authorizationEvents } from './authorizationEvents';
import {
    AUTHORIZATION_KEYSET_VERSION,
    AUTHORIZATION_KEYSET_VERSION_HEADER,
    AuthorizationProvider,
    fetchCurrentUser,
    normalizeCurrentUser,
    useAuthorization,
    type CurrentUser,
    type PermissionKey,
} from './authorization';

function authPayload(effectivePermissionKeys: string[] = ['email:view'], authorizationVersion = '1') {
    return {
        id: 1,
        username: 'agent',
        displayName: 'Agent',
        role: 'agent',
        department: 'agent',
        avatar: null,
        authorization: {
            state: 'ready',
            isRoot: false,
            group: {
                id: 'customer-service',
                key: 'customer-service',
                kind: 'customer_service',
                name: '客服组',
            },
            position: 'member',
            effectivePermissionKeys,
            sources: [],
            authorizationVersion,
        },
    };
}

function jsonResponse(body: unknown) {
    return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
    });
}

function authUser(effectivePermissionKeys: PermissionKey[] = ['email:view'], authorizationVersion = '1'): CurrentUser {
    return normalizeCurrentUser(authPayload(effectivePermissionKeys, authorizationVersion));
}

function Probe() {
    const { user, hasPermission } = useAuthorization();
    return (
        <div>
            <span data-testid="revision">{user?.authorization.authorizationVersion}</span>
            <span data-testid="can-assign">{String(hasPermission('email:assign'))}</span>
        </div>
    );
}

beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('token', 'test-token');
});

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
});

describe('authorization contract parsing', () => {
    it('rejects malformed revisions, lower revisions, and unknown permission keys', () => {
        expect(() => normalizeCurrentUser(authPayload(['email:view'], '01'))).toThrow(/canonical unsigned decimal/);
        expect(() => normalizeCurrentUser(authPayload(['email:view'], 1 as unknown as string))).toThrow(/must be a string/);
        expect(() => normalizeCurrentUser(authPayload(['email:view'], '1.5'))).toThrow(/canonical unsigned decimal/);
        expect(() => normalizeCurrentUser(authPayload(['email:view'], '9'), '10')).toThrow(/moved backwards/);
        expect(() => normalizeCurrentUser(authPayload(['unknown:grant'], '10'))).toThrow(/unknown permission key/);
    });

    it('recognizes notification, knowledge, and email:compose permissions and declares keyset v4 when refreshing', async () => {
        const fetchMock = vi.fn(async () => jsonResponse(authPayload(['email:view', 'email:compose', 'notification:manage', 'knowledge:chat:use'], '11')));
        vi.stubGlobal('fetch', fetchMock);

        const user = await fetchCurrentUser();

        expect(user.authorization.effectivePermissionKeys).toContain('notification:manage');
        expect(user.authorization.effectivePermissionKeys).toContain('knowledge:chat:use');
        expect(user.authorization.effectivePermissionKeys).toContain('email:compose');
        expect(user.authorization.canReceiveAssignedEmails).toBe(false);
        expect(AUTHORIZATION_KEYSET_VERSION).toBe('4');
        expect(fetchMock).toHaveBeenCalledWith('/api/auth/me', {
            cache: 'no-store',
            headers: {
                Authorization: 'Bearer test-token',
                [AUTHORIZATION_KEYSET_VERSION_HEADER]: AUTHORIZATION_KEYSET_VERSION,
            },
        });

        const optedIn = normalizeCurrentUser({
            ...authPayload(['email:view', 'email:write'], '6'),
            authorization: {
                ...authPayload(['email:view', 'email:write'], '6').authorization,
                canReceiveAssignedEmails: true,
            },
        });
        expect(optedIn.authorization.canReceiveAssignedEmails).toBe(true);
    });
});

describe('AuthorizationProvider refresh behavior', () => {
    it('deduplicates permission-denied refresh events and applies the refreshed authorization snapshot', async () => {
        let authMeCalls = 0;
        vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
            if (String(input) === '/api/auth/me') {
                authMeCalls += 1;
                return new Response(JSON.stringify(authPayload(['email:view', 'email:assign'], '2')), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                });
            }
            throw new Error(`Unexpected request: ${String(input)}`);
        }));

        render(
            <AuthorizationProvider initialUser={authUser(['email:view'], '1')}>
                <Probe />
            </AuthorizationProvider>
        );

        authorizationEvents.publish({ type: 'permission-denied', status: 403, code: 'AUTH_PERMISSION_DENIED' });
        authorizationEvents.publish({ type: 'permission-denied', status: 403, code: 'AUTH_PERMISSION_DENIED' });

        await waitFor(() => expect(screen.getByTestId('revision').textContent).toBe('2'));
        expect(screen.getByTestId('can-assign').textContent).toBe('true');
        expect(authMeCalls).toBe(1);
    });

    it('uses unavailable fail-closed state for non-401 refresh failures without clearing the token', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'busy' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
        })));

        render(
            <AuthorizationProvider initialUser={authUser(['email:view'], '1')}>
                <Probe />
            </AuthorizationProvider>
        );

        authorizationEvents.publish({ type: 'permission-denied', status: 403, code: 'AUTH_PERMISSION_DENIED' });

        expect(await screen.findByText('权限状态需要刷新')).toBeTruthy();
        expect(localStorage.getItem('token')).toBe('test-token');
    });

    it('refreshes on browser focus only after the freshness window expires', async () => {
        vi.useFakeTimers();
        try {
            let authMeCalls = 0;
            vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
                if (String(input) === '/api/auth/me') {
                    authMeCalls += 1;
                    return new Response(JSON.stringify(authPayload(['email:view', 'email:assign'], '2')), {
                        status: 200,
                        headers: { 'Content-Type': 'application/json' },
                    });
                }
                throw new Error(`Unexpected request: ${String(input)}`);
            }));

            render(
                <AuthorizationProvider initialUser={authUser(['email:view'], '1')}>
                    <Probe />
                </AuthorizationProvider>
            );

            act(() => {
                window.dispatchEvent(new Event('focus'));
            });
            expect(authMeCalls).toBe(0);

            await act(async () => {
                vi.advanceTimersByTime(30_000);
                window.dispatchEvent(new Event('focus'));
                await Promise.resolve();
                await Promise.resolve();
            });

            expect(screen.getByTestId('revision').textContent).toBe('2');
            expect(authMeCalls).toBe(1);
        } finally {
            vi.useRealTimers();
        }
    });
});
