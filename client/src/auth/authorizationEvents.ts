type AuthorizationEvent =
    | { type: 'permission-denied'; status: 403; code: 'AUTH_PERMISSION_DENIED'; path?: string | null; requestId?: string | null };

type AuthorizationEventListener = (event: AuthorizationEvent) => void;

const listeners = new Set<AuthorizationEventListener>();

export const authorizationEvents = {
    subscribe(listener: AuthorizationEventListener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
    },
    publish(event: AuthorizationEvent) {
        for (const listener of listeners) {
            listener(event);
        }
    },
};

export function classifyAuthorizationPayload(response: Pick<Response, 'status' | 'url'>, payload: unknown): void {
    if (response.status !== 403) return;
    if (!payload || typeof payload !== 'object') return;
    const code = (payload as { code?: unknown }).code;
    if (code !== 'AUTH_PERMISSION_DENIED') return;

    authorizationEvents.publish({
        type: 'permission-denied',
        status: 403,
        code: 'AUTH_PERMISSION_DENIED',
        path: response.url || null,
        requestId: typeof (payload as { requestId?: unknown }).requestId === 'string'
            ? String((payload as { requestId?: unknown }).requestId)
            : null,
    });
}

export async function classifyAuthorizationResponse(response: Response): Promise<void> {
    if (response.status !== 403) return;
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) return;

    let payload: unknown;
    try {
        payload = await response.clone().json();
    } catch {
        return;
    }
    classifyAuthorizationPayload(response, payload);
}
