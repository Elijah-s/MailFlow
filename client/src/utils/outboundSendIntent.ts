export interface OutboundSendIntent {
    idempotencyKey: string;
    payloadSnapshot: string | null;
}

export interface OutboundSendLease extends OutboundSendIntent {
    leaseId: string;
}

type OutboundSendSettlement = 'cancelled' | 'unknown' | 'confirmed';

interface OutboundSendIntentRecord extends OutboundSendIntent {
    activeLeaseIds: Set<string>;
    resolution: 'unresolved' | 'unknown' | 'confirmed';
}

const outboundSendIntentRegistry = new Map<string, OutboundSendIntentRecord>();

function createOutboundIdempotencyKey(): string {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
        return globalThis.crypto.randomUUID();
    }

    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0'));
    return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10).join('')}`;
}

function resolveOutboundSendIntent(
    current: OutboundSendIntent | null,
    payloadSnapshot: string,
): OutboundSendIntent | null {
    if (current?.payloadSnapshot != null && current.payloadSnapshot !== payloadSnapshot) {
        return null;
    }
    return current
        ? { ...current, payloadSnapshot }
        : { idempotencyKey: createOutboundIdempotencyKey(), payloadSnapshot };
}

export function getScopedOutboundSendIntent(scope: string): OutboundSendIntent | null {
    const record = outboundSendIntentRegistry.get(scope);
    if (!record) return null;
    return {
        idempotencyKey: record.idempotencyKey,
        payloadSnapshot: record.payloadSnapshot,
    };
}

export function beginScopedOutboundSendIntent(
    scope: string,
    current: OutboundSendIntent | null,
    payloadSnapshot: string,
): OutboundSendLease | null {
    const registered = getScopedOutboundSendIntent(scope);
    const intent = resolveOutboundSendIntent(registered || current, payloadSnapshot);
    if (!intent) return null;

    const existing = outboundSendIntentRegistry.get(scope);
    const record = existing?.idempotencyKey === intent.idempotencyKey
        ? existing
        : {
            ...intent,
            activeLeaseIds: new Set<string>(),
            resolution: 'unresolved' as const,
        };
    record.payloadSnapshot = intent.payloadSnapshot;
    const leaseId = createOutboundIdempotencyKey();
    record.activeLeaseIds.add(leaseId);
    outboundSendIntentRegistry.set(scope, record);
    return { ...intent, leaseId };
}

export function reserveScopedOutboundSendIntent(
    scope: string,
    current: OutboundSendIntent | null,
): OutboundSendLease {
    const existing = outboundSendIntentRegistry.get(scope);
    const intent = existing || current || {
        idempotencyKey: createOutboundIdempotencyKey(),
        payloadSnapshot: null,
    };
    const record = existing?.idempotencyKey === intent.idempotencyKey
        ? existing
        : {
            idempotencyKey: intent.idempotencyKey,
            payloadSnapshot: intent.payloadSnapshot,
            activeLeaseIds: new Set<string>(),
            resolution: 'unresolved' as const,
        };
    const leaseId = createOutboundIdempotencyKey();
    record.activeLeaseIds.add(leaseId);
    outboundSendIntentRegistry.set(scope, record);
    return { idempotencyKey: intent.idempotencyKey, payloadSnapshot: intent.payloadSnapshot, leaseId };
}

export function bindScopedOutboundSendIntent(
    scope: string,
    lease: OutboundSendLease,
    payloadSnapshot: string,
): OutboundSendLease | null {
    const existing = outboundSendIntentRegistry.get(scope);
    if (!existing || existing.idempotencyKey !== lease.idempotencyKey) return null;
    if (!existing.activeLeaseIds.has(lease.leaseId)) return null;
    if (existing.payloadSnapshot != null && existing.payloadSnapshot !== payloadSnapshot) return null;

    outboundSendIntentRegistry.set(scope, { ...existing, payloadSnapshot });
    return { ...lease, payloadSnapshot };
}

export function settleScopedOutboundSendIntent(
    scope: string,
    lease: OutboundSendLease,
    settlement: OutboundSendSettlement,
): void {
    const existing = outboundSendIntentRegistry.get(scope);
    if (!existing || existing.idempotencyKey !== lease.idempotencyKey) return;
    if (!existing.activeLeaseIds.delete(lease.leaseId)) return;

    if (settlement === 'confirmed') {
        existing.resolution = 'confirmed';
    } else if (settlement === 'unknown' && existing.resolution !== 'confirmed') {
        existing.resolution = 'unknown';
    }

    if (existing.activeLeaseIds.size === 0 && existing.resolution !== 'unknown') {
        outboundSendIntentRegistry.delete(scope);
        return;
    }
    outboundSendIntentRegistry.set(scope, existing);
}
