const crypto = require('crypto');

const SOURCE_VALUES = Object.freeze(['idle', 'idle_initial', 'startup', 'cron', 'manual', 'unknown']);
const WINDOW_KIND_VALUES = Object.freeze([
    'live_seq_tail',
    'live_uid_tail',
    'baseline',
    'full',
    'seed',
    'backfill',
    'uid_discovery',
    'overlap',
]);
const NOTIFICATION_ELIGIBILITY_VALUES = Object.freeze(['live_new', 'historical']);
const ENTRY_TYPE_VALUES = Object.freeze(['direct_inbox', 'restored_from_spam']);

const EVENT_STATUS = Object.freeze({
    PENDING: 'pending',
    BATCHED: 'batched',
    FAILED: 'failed',
    CANCELLED: 'cancelled',
});

const ANALYSIS_JOB_STATUS = Object.freeze({
    QUEUED: 'queued',
    ANALYZING: 'analyzing',
    RETRYING_ANALYSIS: 'retrying_analysis',
    READY_TO_SEND: 'ready_to_send',
    SENDING: 'sending',
    RETRYING_DELIVERY: 'retrying_delivery',
    SENT: 'sent',
    FAILED: 'failed',
    CANCELLED: 'cancelled',
});

const CONFIG_ID = 1;
const WINDOW_MS = 60 * 60 * 1000;
const WORKER_INTERVAL_MS = 5000;
const MAX_DRAIN_BATCHES = 20;
const ANALYSIS_WORKER_LOCK_NAME = 'bot-notification.analysis-worker.v1';
const AGGREGATION_LOCK_NAME = 'bot-notification.aggregation.v1';
const WINDOW_LOCK_NAMESPACE = crypto
    .createHash('sha256')
    .update('bot-notification.window.v1')
    .digest()
    .readInt32BE(0);

module.exports = {
    AGGREGATION_LOCK_NAME,
    ANALYSIS_JOB_STATUS,
    ANALYSIS_WORKER_LOCK_NAME,
    CONFIG_ID,
    ENTRY_TYPE_VALUES,
    EVENT_STATUS,
    MAX_DRAIN_BATCHES,
    NOTIFICATION_ELIGIBILITY_VALUES,
    SOURCE_VALUES,
    WINDOW_KIND_VALUES,
    WINDOW_LOCK_NAMESPACE,
    WINDOW_MS,
    WORKER_INTERVAL_MS,
};
