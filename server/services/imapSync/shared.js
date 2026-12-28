'use strict';

const {
    findOperationalAccountByPk,
    MailAccountLifecycleError,
    ACCOUNT_LIFECYCLE_CODES,
} = require('../mailAccountLifecycleService');
const path = require('path');
const {
    migrateLegacyConfig,
} = require('../runtimeConfigRepository');
const fs = require('fs');

async function requireOperationalSourceAccount(accountId) {
    const account = await findOperationalAccountByPk(accountId);
    if (!account) {
        throw new MailAccountLifecycleError(
            ACCOUNT_LIFECYCLE_CODES.REMOVED,
            '该邮箱已解除接入，无法访问源邮箱',
        );
    }
    return account;
}

const UPLOADS_DIR = (process.env.MAIL_TEST_ROOT && process.env.MAIL_TEST_UPLOADS) || path.join(__dirname, '../../uploads');

const SYNC_STATE_PATH = path.join((process.env.MAIL_TEST_ROOT && process.env.MAIL_TEST_CONFIG) || path.join(__dirname, '../../runtime-config'), 'sync-state.json');

const SEQ_WINDOW_SIZE = 200;

const BATCH_SIZE = 100;

const IMAP_MESSAGE_PROCESS_CONCURRENCY = Number.parseInt(
    process.env.IMAP_MESSAGE_PROCESS_CONCURRENCY || (process.env.NODE_ENV === 'production' ? '5' : '20'),
    10
);

const SEED_MESSAGES_PER_FOLDER = Number.parseInt(process.env.IMAP_SEED_MESSAGES_PER_FOLDER || process.env.IMAP_SEED_UIDS_PER_FOLDER || '500', 10);

const NEW_MESSAGES_PER_RUN = Number.parseInt(process.env.IMAP_NEW_MESSAGES_PER_RUN || process.env.IMAP_NEW_UIDS_PER_RUN || '200', 10);

const BACKFILL_MESSAGES_PER_RUN = Number.parseInt(process.env.IMAP_BACKFILL_MESSAGES_PER_RUN || process.env.IMAP_BACKFILL_UIDS_PER_RUN || '200', 10);

const INCREMENTAL_OVERLAP_MESSAGES = Number.parseInt(process.env.IMAP_INCREMENTAL_OVERLAP_MESSAGES || '50', 10);

const MAX_QUEUED_NEW_MESSAGES = 500;

const EMAIL_IMAP_UID_MAX = 2147483647;

// Compatibility cutoff for historical rows ingested before full multi-recipient (to/cc/bcc) capture.
// Override via IMAP_LEGACY_RECIPIENT_CUTOFF (ISO-8601 timestamp) when needed.
const DEFAULT_LEGACY_RECIPIENT_CAPTURE_CUTOFF_MS = Date.parse('2026-04-01T00:00:00Z');
const parsedLegacyRecipientCutoff = process.env.IMAP_LEGACY_RECIPIENT_CUTOFF
    ? Date.parse(process.env.IMAP_LEGACY_RECIPIENT_CUTOFF)
    : Number.NaN;
const LEGACY_RECIPIENT_CAPTURE_CUTOFF_MS = Number.isFinite(parsedLegacyRecipientCutoff)
    ? parsedLegacyRecipientCutoff
    : DEFAULT_LEGACY_RECIPIENT_CAPTURE_CUTOFF_MS;

const IMAP_OPERATION_TIMEOUT_MS = Number.parseInt(
    process.env.IMAP_OPERATION_TIMEOUT_MS || (process.env.NODE_ENV === 'production' ? '120000' : '0'),
    10
);

const IMAP_SYNC_LOCK_STALE_MS = Number.parseInt(process.env.IMAP_SYNC_LOCK_STALE_MS || '600000', 10);

const IMAP_REALTIME_SYNC_SCHEDULER_ENABLED = process.env.IMAP_REALTIME_SYNC_SCHEDULER_ENABLED !== 'false';

const IMAP_ACCOUNT_FETCH_CONCURRENCY = Number.parseInt(process.env.IMAP_ACCOUNT_FETCH_CONCURRENCY || '2', 10);

const IMAP_REALTIME_RETRY_DELAY_MS = Number.parseInt(process.env.IMAP_REALTIME_RETRY_DELAY_MS || '1000', 10);

const IMAP_MAINTENANCE_REALTIME_YIELD_LIMIT = Number.parseInt(process.env.IMAP_MAINTENANCE_REALTIME_YIELD_LIMIT || '3', 10);

const IMAP_ATTACHMENT_CLEANUP_INTERVAL_MS = 30 * 60 * 1000;

const REALTIME_INBOX_SOURCES = new Set(['idle', 'idle_initial', 'startup_inbox', 'inbox_fallback']);

const UID_CLAIM_MATCH_MODES = Object.freeze({
    STRICT: 'strict',
    OUTGOING_SENT_COPY: 'outgoing_sent_copy',
});

const OUTGOING_SENT_COPY_WINDOW_MS = 5 * 60 * 1000;

const OUTGOING_SENT_COPY_CLAIM_EXISTS = 'OUTGOING_SENT_COPY_CANONICAL_HAS_UID_CLAIM';

const BODY_FETCH_CONCURRENCY = Number.parseInt(process.env.BODY_FETCH_CONCURRENCY || '2', 10);

const BODY_FETCH_MAX_ATTEMPTS = Number.parseInt(process.env.BODY_FETCH_MAX_ATTEMPTS || '5', 10);

const BODY_FETCH_BASE_DELAY_MS = Number.parseInt(process.env.BODY_FETCH_BASE_DELAY_MS || '60000', 10);

const BODY_FETCH_MAX_DELAY_MS = Number.parseInt(process.env.BODY_FETCH_MAX_DELAY_MS || '1800000', 10);

const BODY_FETCH_SWEEP_LIMIT = Number.parseInt(process.env.BODY_FETCH_SWEEP_LIMIT || '30', 10);

const BODY_FETCH_SWEEP_MIN_AGE_MS = Number.parseInt(process.env.BODY_FETCH_SWEEP_MIN_AGE_MS || '60000', 10);

const BODY_FETCH_PERMANENT_SKIP_DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const BODY_FETCH_PERMANENT_SKIP_MIN_TTL_MS = 60 * 1000;
const BODY_FETCH_PERMANENT_SKIP_MAX_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const BODY_FETCH_SKIP_CONFIRM_DEFAULT_DELAY_MS = 10 * 60 * 1000;
const BODY_FETCH_SKIP_CONFIRM_DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000;

function parsePermanentSkipTtlMs(rawValue, fallback = BODY_FETCH_PERMANENT_SKIP_DEFAULT_TTL_MS) {
    if (rawValue === undefined || rawValue === null) return fallback;
    const trimmed = String(rawValue).trim();
    if (!trimmed) return fallback;
    if (trimmed === '0') return 0;
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(parsed) || parsed < 0) return fallback;
    return Math.min(BODY_FETCH_PERMANENT_SKIP_MAX_TTL_MS, Math.max(BODY_FETCH_PERMANENT_SKIP_MIN_TTL_MS, parsed));
}

function parseBoundedMs(rawValue, fallback, min, max) {
    if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') return fallback;
    const parsed = Number.parseInt(String(rawValue).trim(), 10);
    if (!Number.isFinite(parsed) || parsed < 0) return fallback;
    return Math.min(max, Math.max(min, parsed));
}

const BODY_FETCH_PERMANENT_SKIP_TTL_MS = parsePermanentSkipTtlMs(process.env.BODY_FETCH_PERMANENT_SKIP_TTL_MS);

const BODY_FETCH_SKIP_CONFIRM_DELAY_MS = parseBoundedMs(
    process.env.BODY_FETCH_SKIP_CONFIRM_DELAY_MS,
    BODY_FETCH_SKIP_CONFIRM_DEFAULT_DELAY_MS,
    0,
    24 * 60 * 60 * 1000,
);

const BODY_FETCH_SKIP_CONFIRM_WINDOW_MS = parseBoundedMs(
    process.env.BODY_FETCH_SKIP_CONFIRM_WINDOW_MS,
    BODY_FETCH_SKIP_CONFIRM_DEFAULT_WINDOW_MS,
    60 * 1000,
    7 * 24 * 60 * 60 * 1000,
);

const BODY_FETCH_PERMANENT_ERROR_CODES = Object.freeze({
    LOCAL_MESSAGE_ID_MISSING: 'BODY_FETCH_LOCAL_MESSAGE_ID_MISSING',
    SOURCE_NOT_FOUND_BY_MESSAGE_ID: 'BODY_FETCH_SOURCE_NOT_FOUND_BY_MESSAGE_ID',
    SOURCE_NOT_FOUND_BY_UID: 'BODY_FETCH_SOURCE_NOT_FOUND_BY_UID',
    MESSAGE_ID_MISMATCH: 'BODY_FETCH_MESSAGE_ID_MISMATCH',
});

const BODY_FETCH_NON_SKIPPABLE_ERROR_CODES = Object.freeze({
    SOURCE_AMBIGUOUS_BY_MESSAGE_ID: 'BODY_FETCH_SOURCE_AMBIGUOUS_BY_MESSAGE_ID',
    SOURCE_INVALID_UID: 'BODY_FETCH_SOURCE_INVALID_UID',
});

const BODY_FETCH_PERMANENT_ERROR_CODE_SET = new Set(Object.values(BODY_FETCH_PERMANENT_ERROR_CODES));
const BODY_FETCH_NON_SKIPPABLE_ERROR_CODE_SET = new Set(Object.values(BODY_FETCH_NON_SKIPPABLE_ERROR_CODES));

function createBodyFetchError(code, message, extras = null) {
    const err = new Error(message);
    if (code) err.code = code;
    if (extras && typeof extras === 'object') {
        Object.assign(err, extras);
    }
    return err;
}

function isPermanentBodyFetchError(err) {
    return Boolean(err && typeof err.code === 'string' && BODY_FETCH_PERMANENT_ERROR_CODE_SET.has(err.code));
}

function isImmediateBodyBackfillSkipError(err) {
    return Boolean(err && err.code === BODY_FETCH_PERMANENT_ERROR_CODES.LOCAL_MESSAGE_ID_MISSING);
}

function isNonSkippableTerminalBodyFetchError(err) {
    return Boolean(err && typeof err.code === 'string' && BODY_FETCH_NON_SKIPPABLE_ERROR_CODE_SET.has(err.code));
}

const ALLOW_SELF_SIGNED_CERTS = process.env.NODE_ENV !== 'production' && process.env.ALLOW_SELF_SIGNED_CERTS === 'true';

const {
    stripHtmlForPreview,
    normalizePlainPreview,
} = require('../../utils/htmlText');

function stripHtmlTags(html) {
    return stripHtmlForPreview(html);
}

function isEffectivelyEmptyBody(body, htmlBody) {
    const plainText = String(body || '').trim();
    const htmlText = String(htmlBody || '').trim();

    // If both are completely empty
    if (!plainText && !htmlText) return true;

    // Check plain text body
    if (plainText.length >= 10) return false;

    // Check HTML body - strip tags and see if there's meaningful content
    const strippedHtml = stripHtmlTags(htmlText);
    if (strippedHtml.length >= 10) return false;

    // Both are too short to be meaningful content
    return true;
}

function parsePositiveInteger(value) {
    const parsed = Number.parseInt(String(value ?? ''), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

migrateLegacyConfig(SYNC_STATE_PATH, {
    legacyDir: path.join(__dirname, '../..'),
    isProduction: process.env.NODE_ENV === 'production',
});

if (!fs.existsSync(UPLOADS_DIR)) {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

module.exports = {
    requireOperationalSourceAccount,
    UPLOADS_DIR,
    SYNC_STATE_PATH,
    SEQ_WINDOW_SIZE,
    BATCH_SIZE,
    IMAP_MESSAGE_PROCESS_CONCURRENCY,
    SEED_MESSAGES_PER_FOLDER,
    NEW_MESSAGES_PER_RUN,
    BACKFILL_MESSAGES_PER_RUN,
    INCREMENTAL_OVERLAP_MESSAGES,
    MAX_QUEUED_NEW_MESSAGES,
    EMAIL_IMAP_UID_MAX,
    LEGACY_RECIPIENT_CAPTURE_CUTOFF_MS,
    IMAP_OPERATION_TIMEOUT_MS,
    IMAP_SYNC_LOCK_STALE_MS,
    IMAP_REALTIME_SYNC_SCHEDULER_ENABLED,
    IMAP_ACCOUNT_FETCH_CONCURRENCY,
    IMAP_REALTIME_RETRY_DELAY_MS,
    IMAP_MAINTENANCE_REALTIME_YIELD_LIMIT,
    IMAP_ATTACHMENT_CLEANUP_INTERVAL_MS,
    REALTIME_INBOX_SOURCES,
    UID_CLAIM_MATCH_MODES,
    OUTGOING_SENT_COPY_WINDOW_MS,
    OUTGOING_SENT_COPY_CLAIM_EXISTS,
    BODY_FETCH_CONCURRENCY,
    BODY_FETCH_MAX_ATTEMPTS,
    BODY_FETCH_BASE_DELAY_MS,
    BODY_FETCH_MAX_DELAY_MS,
    BODY_FETCH_SWEEP_LIMIT,
    BODY_FETCH_SWEEP_MIN_AGE_MS,
    BODY_FETCH_PERMANENT_SKIP_DEFAULT_TTL_MS,
    BODY_FETCH_PERMANENT_SKIP_MIN_TTL_MS,
    BODY_FETCH_PERMANENT_SKIP_MAX_TTL_MS,
    BODY_FETCH_PERMANENT_SKIP_TTL_MS,
    BODY_FETCH_SKIP_CONFIRM_DELAY_MS,
    BODY_FETCH_SKIP_CONFIRM_WINDOW_MS,
    BODY_FETCH_PERMANENT_ERROR_CODES,
    BODY_FETCH_NON_SKIPPABLE_ERROR_CODES,
    parsePermanentSkipTtlMs,
    createBodyFetchError,
    isPermanentBodyFetchError,
    isImmediateBodyBackfillSkipError,
    isNonSkippableTerminalBodyFetchError,
    ALLOW_SELF_SIGNED_CERTS,
    stripHtmlTags,
    normalizePlainPreview,
    isEffectivelyEmptyBody,
    parsePositiveInteger,
};
