// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { AUTHORIZATION_KEYSET_VERSION, AUTHORIZATION_KEYSET_VERSION_HEADER } from './auth/authorization';
import App from './App';

vi.mock('./components/Shell', () => ({
    default: ({ onLogout }: { onLogout: () => Promise<void> }) => (
        <button type="button" onClick={() => void onLogout()}>退出</button>
    ),
}));

vi.mock('./components/Login', () => ({
    default: () => <div>登录页</div>,
}));

vi.mock('./components/ShareReportPage', () => ({
    default: () => <div>分享页</div>,
}));

function jsonResponse(body: unknown) {
    return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
    });
}

function authUser(overrides: Record<string, unknown> = {}) {
    return {
        id: 1,
        username: 'agent',
        displayName: 'Agent',
        role: 'agent',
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
            effectivePermissionKeys: ['email:view'],
            sources: [],
            authorizationVersion: '1',
        },
        ...overrides,
    };
}

beforeEach(() => {
    localStorage.clear();
    window.history.replaceState({}, '', '/');
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    window.history.replaceState({}, '', '/');
});

describe('App local session handling', () => {
    it('shows login page when no token is stored', async () => {
        render(<App />);
        await screen.findByText('登录页');
    });

    it('validates stored token via /api/auth/me and clears session on 401', async () => {
        localStorage.setItem('token', 'expired-token');
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'unauthorized' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
        })));

        render(<App />);
        await screen.findByText('登录页');
        expect(localStorage.getItem('token')).toBeNull();
    });

    it('revokes the server session before clearing local login state', async () => {
        localStorage.setItem('token', 'existing-token');
        localStorage.setItem('user', JSON.stringify({ id: 1, username: 'agent' }));
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url === '/api/auth/me') {
                return jsonResponse(authUser());
            }
            if (url === '/api/auth/logout') return new Response(null, { status: 204 });
            throw new Error(`Unexpected request: ${url}`);
        });
        vi.stubGlobal('fetch', fetchMock);

        render(<App />);
        fireEvent.click(await screen.findByRole('button', { name: '退出' }));

        await waitFor(() => {
            expect(fetchMock).toHaveBeenCalledWith('/api/auth/logout', {
                method: 'POST',
                credentials: 'same-origin',
                cache: 'no-store',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': 'Bearer existing-token',
                    [AUTHORIZATION_KEYSET_VERSION_HEADER]: AUTHORIZATION_KEYSET_VERSION,
                },
            });
            expect(localStorage.getItem('token')).toBeNull();
            expect(localStorage.getItem('user')).toBeNull();
        });
    });

    it('keeps the session and shows retry state when auth refresh is temporarily unavailable', async () => {
        localStorage.setItem('token', 'existing-token');
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url === '/api/auth/me') {
                return new Response(JSON.stringify({ error: 'authorization unavailable' }), {
                    status: 503,
                    headers: { 'Content-Type': 'application/json' },
                });
            }
            throw new Error(`Unexpected request: ${url}`);
        });
        vi.stubGlobal('fetch', fetchMock);

        render(<App />);

        expect(await screen.findByText('权限状态需要刷新')).toBeTruthy();
        expect(screen.queryByText('登录页')).toBeNull();
        expect(localStorage.getItem('token')).toBe('existing-token');
    });

    it('closes browser WebSocket connections after logout succeeds', async () => {
        class TestWebSocket extends EventTarget {
            closed = false;

            close() {
                this.closed = true;
                this.dispatchEvent(new Event('close'));
            }
        }

        localStorage.setItem('token', 'existing-token');
        localStorage.setItem('user', JSON.stringify({ id: 1, username: 'agent' }));
        vi.stubGlobal('WebSocket', TestWebSocket);
        vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
            if (String(input) === '/api/auth/me') {
                return jsonResponse(authUser());
            }
            return new Response(null, { status: 204 });
        }));

        render(<App />);
        await screen.findByRole('button', { name: '退出' });
        const connection = new WebSocket('wss://example.test/stream') as unknown as TestWebSocket;
        fireEvent.click(screen.getByRole('button', { name: '退出' }));

        await waitFor(() => expect(connection.closed).toBe(true));
    });

    it('closes browser EventSource connections after logout succeeds', async () => {
        class TestEventSource extends EventTarget {
            closed = false;

            close() {
                this.closed = true;
                this.dispatchEvent(new Event('close'));
            }
        }

        localStorage.setItem('token', 'existing-token');
        localStorage.setItem('user', JSON.stringify({ id: 1, username: 'agent' }));
        vi.stubGlobal('EventSource', TestEventSource);
        vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
            if (String(input) === '/api/auth/me') {
                return jsonResponse(authUser());
            }
            return new Response(null, { status: 204 });
        }));

        render(<App />);
        await screen.findByRole('button', { name: '退出' });
        const connection = new EventSource('/api/events') as unknown as TestEventSource;
        fireEvent.click(screen.getByRole('button', { name: '退出' }));

        await waitFor(() => expect(connection.closed).toBe(true));
    });
});
