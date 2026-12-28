// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authorizationEvents, classifyAuthorizationPayload, classifyAuthorizationResponse } from './authorizationEvents';

afterEach(() => vi.restoreAllMocks());
describe('authorization classification ownership', () => {
    it('classifies a decoded denial without consuming, cloning or reflecting its message', () => {
        const response = new Response(null, { status: 403 }), clone = vi.spyOn(response, 'clone'), json = vi.spyOn(response, 'json');
        const listener = vi.fn(), unsubscribe = authorizationEvents.subscribe(listener);
        try {
            classifyAuthorizationPayload(response, { code: 'AUTH_PERMISSION_DENIED', requestId: 'synthetic-request', message: 'upstream-secret' });
            expect(listener).toHaveBeenCalledTimes(1);
            expect(listener).toHaveBeenCalledWith({ type: 'permission-denied', status: 403, code: 'AUTH_PERMISSION_DENIED', path: null, requestId: 'synthetic-request' });
            expect(clone).not.toHaveBeenCalled(); expect(json).not.toHaveBeenCalled();
            expect(JSON.stringify(listener.mock.calls)).not.toContain('upstream-secret');
        } finally { unsubscribe(); }
    });
    it.each([401, 409])('does not turn HTTP %i into a generic permission event', status => {
        const listener = vi.fn(), unsubscribe = authorizationEvents.subscribe(listener);
        try { classifyAuthorizationPayload(new Response(null, { status }), { code: 'AUTH_PERMISSION_DENIED' }); expect(listener).not.toHaveBeenCalled(); }
        finally { unsubscribe(); }
    });
    it('classifies a permission denial and leaves its original body readable', async () => {
        const text = '{"code":"AUTH_PERMISSION_DENIED","requestId":"synthetic-request"}';
        const response = new Response(text, { status: 403, headers: { 'Content-Type': 'application/json' } });
        const listener = vi.fn(), unsubscribe = authorizationEvents.subscribe(listener);
        try {
            await classifyAuthorizationResponse(response);
            expect(listener).toHaveBeenCalledTimes(1); expect(await response.text()).toBe(text);
        } finally { unsubscribe(); }
    });
    it('retains the legacy malformed-body no-event behavior', async () => {
        const response = new Response('{', { status: 403, headers: { 'Content-Type': 'application/json' } });
        const listener = vi.fn(), unsubscribe = authorizationEvents.subscribe(listener);
        try { await classifyAuthorizationResponse(response); expect(listener).not.toHaveBeenCalled(); expect(await response.text()).toBe('{'); }
        finally { unsubscribe(); }
    });
});
