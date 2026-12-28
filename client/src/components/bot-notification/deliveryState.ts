import type { BotNotificationDelivery } from '../../api/client';

const ACTIVE_DELIVERY_STATUSES = new Set(['waiting_analysis', 'queued', 'sending', 'retrying_delivery']);
const ACTIVE_ANALYSIS_STATUSES = new Set(['queued', 'retrying_analysis', 'analyzing']);

export function hasActiveDelivery(deliveries: BotNotificationDelivery[]): boolean {
    return deliveries.some(delivery => (
        ACTIVE_DELIVERY_STATUSES.has(delivery.status)
        || Boolean(delivery.analysis && ACTIVE_ANALYSIS_STATUSES.has(delivery.analysis.status))
    ));
}
