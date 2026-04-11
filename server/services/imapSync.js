const fs = require('fs');
const path = require('path');
const imaps = require('imap-simple');
const { simpleParser } = require('mailparser');
const { Op } = require('sequelize');
const { Email, MailAccount, sequelize } = require('../models');
// 懒加载 translationPreloader 避免循环依赖
let _translationPreloader = null;
function getTranslationPreloader() {
    if (!_translationPreloader) _translationPreloader = require('./translationPreloader');
    return _translationPreloader;
}

const UPLOADS_DIR = path.join(__dirname, '../uploads');
const SYNC_STATE_PATH = path.join(__dirname, '../sync-state.json');
const SEQ_WINDOW_SIZE = 200; // Fetch messages in sequence windows to avoid loading the entire mailbox at once
const BATCH_SIZE = 100; // Process parsed messages in smaller batches
const IMAP_MESSAGE_PROCESS_CONCURRENCY = Number.parseInt(
    process.env.IMAP_MESSAGE_PROCESS_CONCURRENCY || (process.env.NODE_ENV === 'production' ? '5' : '20'),
    10
);
const SEED_MESSAGES_PER_FOLDER = Number.parseInt(process.env.IMAP_SEED_MESSAGES_PER_FOLDER || process.env.IMAP_SEED_UIDS_PER_FOLDER || '500', 10);
const NEW_MESSAGES_PER_RUN = Number.parseInt(process.env.IMAP_NEW_MESSAGES_PER_RUN || process.env.IMAP_NEW_UIDS_PER_RUN || '200', 10);
const BACKFILL_MESSAGES_PER_RUN = Number.parseInt(process.env.IMAP_BACKFILL_MESSAGES_PER_RUN || process.env.IMAP_BACKFILL_UIDS_PER_RUN || '200', 10);
const INCREMENTAL_OVERLAP_MESSAGES = Number.parseInt(process.env.IMAP_INCREMENTAL_OVERLAP_MESSAGES || '50', 10);
const IMAP_OPERATION_TIMEOUT_MS = Number.parseInt(
    process.env.IMAP_OPERATION_TIMEOUT_MS || (process.env.NODE_ENV === 'production' ? '120000' : '0'),
    10
);
const IMAP_SYNC_LOCK_STALE_MS = Number.parseInt(process.env.IMAP_SYNC_LOCK_STALE_MS || '600000', 10); // 10 minutes

// ============================================
// Missing Body Backfill (Async, Non-Blocking)
// ============================================
// Prevents UI hangs by never fetching missing bodies inside HTTP requests.
// Instead we enqueue backfills and retry with bounded backoff.
const BODY_FETCH_CONCURRENCY = Number.parseInt(process.env.BODY_FETCH_CONCURRENCY || '2', 10);
const BODY_FETCH_MAX_ATTEMPTS = Number.parseInt(process.env.BODY_FETCH_MAX_ATTEMPTS || '5', 10);
const BODY_FETCH_BASE_DELAY_MS = Number.parseInt(process.env.BODY_FETCH_BASE_DELAY_MS || '60000', 10); // 1 min
const BODY_FETCH_MAX_DELAY_MS = Number.parseInt(process.env.BODY_FETCH_MAX_DELAY_MS || '1800000', 10); // 30 min
const BODY_FETCH_SWEEP_LIMIT = Number.parseInt(process.env.BODY_FETCH_SWEEP_LIMIT || '30', 10);
const BODY_FETCH_SWEEP_MIN_AGE_MS = Number.parseInt(process.env.BODY_FETCH_SWEEP_MIN_AGE_MS || '60000', 10); // 1 min

// TLS Configuration: Set to 'false' in production for strict certificate validation
// Default: true (allow self-signed) for backwards compatibility
const ALLOW_SELF_SIGNED_CERTS = process.env.ALLOW_SELF_SIGNED_CERTS !== 'false';

if (!fs.existsSync(UPLOADS_DIR)) {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

// ============================================
// Global IMAP Connection Tracker
// ============================================
// Tracks all active IMAP connections to ensure they have error handlers
// and can be properly cleaned up on shutdown
const activeConnections = new Set();

/**
 * Create a safe IMAP connection with error handlers attached
 * @param {Object} config - IMAP connection configuration
 * @param {string} label - Label for logging (e.g., account email)
 * @returns {Promise<Object>} - IMAP connection with error handlers
 */
async function createSafeImapConnection(config, label) {
    const conn = await imaps.connect(config);

    // Create stable error handler references for later removal
    const wrapperErrorHandler = (err) => {
        // Only log if it's not a routine timeout during shutdown
        const msg = String(err?.message || err || '');
        if (!msg.includes('ETIMEDOUT') || activeConnections.has(conn)) {
            console.error(`[IMAP] Connection error (${label}):`, msg);
        }
    };

    // Attach error handler to ImapSimple instance
    conn.on('error', wrapperErrorHandler);
    conn._wrapperErrorHandler = wrapperErrorHandler;

    // Attach error handler to underlying IMAP connection
    if (conn.imap) {
        const imapErrorHandler = (err) => {
            const msg = String(err?.message || err || '');
            // Suppress logging for expected timeout errors during cleanup
            if (!msg.includes('ETIMEDOUT') || activeConnections.has(conn)) {
                console.error(`[IMAP] Underlying connection error (${label}):`, msg);
            }
        };
        conn.imap.on('error', imapErrorHandler);
        conn._imapErrorHandler = imapErrorHandler;

        // CRITICAL: Also attach error handler to the underlying socket
        // This prevents "read ETIMEDOUT" errors from bubbling up to uncaughtException
        const socket = conn.imap._sock || conn.imap.socket;
        if (socket && typeof socket.on === 'function') {
            const socketErrorHandler = (err) => {
                const msg = String(err?.message || err || '');
                console.warn(`[IMAP] Socket error (${label}):`, msg);
                // Force cleanup on socket errors to prevent hanging connections
                try {
                    if (socket.destroyed !== true) {
                        socket.destroy();
                    }
                } catch (e) {
                    // Ignore cleanup errors
                }
            };
            socket.on('error', socketErrorHandler);
            conn._socketErrorHandler = socketErrorHandler;
            conn._socket = socket;
        }
    }

    // Track this connection
    activeConnections.add(conn);

    return conn;
}

/**
 * Safely close an IMAP connection and clean up handlers
 * @param {Object} conn - IMAP connection to close
 */
function closeSafeImapConnection(conn) {
    if (!conn) return;

    try {
        // Remove from tracking first to prevent further error logging
        activeConnections.delete(conn);

        // Remove error handlers to prevent memory leaks
        if (conn._wrapperErrorHandler) {
            conn.removeListener('error', conn._wrapperErrorHandler);
            conn._wrapperErrorHandler = null;
        }

        if (conn.imap && conn._imapErrorHandler) {
            conn.imap.removeListener('error', conn._imapErrorHandler);
            conn._imapErrorHandler = null;
        }

        // Remove socket error handler and destroy socket
        if (conn._socket && conn._socketErrorHandler) {
            try {
                conn._socket.removeListener('error', conn._socketErrorHandler);
            } catch (e) {
                // Ignore if socket is already destroyed
            }
            conn._socketErrorHandler = null;
        }

        // Force destroy socket before closing to prevent lingering timeouts
        if (conn._socket && conn._socket.destroyed !== true) {
            try {
                conn._socket.destroy();
            } catch (e) {
                // Ignore socket destroy errors
            }
        }
        conn._socket = null;

        // Close the connection
        conn.end();
    } catch (err) {
        console.error('[IMAP] Error closing connection:', err.message);
    }
}

/**
 * Close all tracked IMAP connections (for graceful shutdown)
 */
function closeAllImapConnections() {
    console.log(`[IMAP] Closing ${activeConnections.size} active connections...`);
    for (const conn of activeConnections) {
        closeSafeImapConnection(conn);
    }
    activeConnections.clear();
}

/**
 * Strip HTML tags and decode common HTML entities for preview text
 * @param {string} html - Raw HTML string
 * @returns {string} Plain text without HTML tags
 */
function stripHtmlTags(html) {
    if (!html) return '';
    return html
        .replace(/<[^>]*>/g, ' ')  // Remove HTML tags
        .replace(/&nbsp;/g, ' ')   // Common HTML entities
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/\s+/g, ' ')      // Normalize whitespace
        .trim();
}

/**
 * Check if body content is effectively empty (including minimal HTML like <p></p>)
 * @param {string} body - Plain text body
 * @param {string} htmlBody - HTML body
 * @returns {boolean} True if content is effectively empty
 */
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

function createTimeoutError(label, timeoutMs) {
    const err = new Error(`[IMAP Sync] Timeout after ${timeoutMs}ms: ${label}`);
    err.code = 'IMAP_OP_TIMEOUT';
    return err;
}

function withTimeout(promise, timeoutMs, label, onTimeout) {
    const ms = Number.parseInt(String(timeoutMs || 0), 10);
    if (!Number.isFinite(ms) || ms <= 0) return promise;

    let timeoutId = null;

    const timeoutPromise = new Promise((_, reject) => {
        timeoutId = setTimeout(() => {
            const err = createTimeoutError(label, ms);
            try {
                if (typeof onTimeout === 'function') onTimeout(err);
            } catch (hookErr) {
                console.error('[IMAP Sync] Timeout hook error:', hookErr.message);
            }
            reject(err);
        }, ms);
    });

    return Promise.race([promise, timeoutPromise]).finally(() => {
        if (timeoutId) clearTimeout(timeoutId);
    });
}

function isFatalImapError(err) {
    if (!err) return false;
    if (err.code === 'IMAP_OP_TIMEOUT') return true;
    const msg = String(err.message || '');
    return msg.includes('Timeout after') || msg.includes('socket') || msg.includes('ECONN') || msg.includes('EPIPE');
}

class ImapSyncService {
    constructor() {
        this.syncInProgress = false;
        this.syncStartedAt = null;

        // Sync queue for handling concurrent sync requests
        this._syncQueue = new Map(); // accountId -> { account, priority, enqueuedAt }
        this._processingQueue = false;

        this._bodyFetchQueue = new Map(); // emailId -> job
        this._bodyFetchActive = 0;
        this._bodyFetchTimer = null;
        this._missingBodySweepInProgress = false;
    }

    _clearBodyFetchTimer() {
        if (!this._bodyFetchTimer) return;
        clearTimeout(this._bodyFetchTimer);
        this._bodyFetchTimer = null;
    }

    _scheduleBodyFetchWorker(delayMs = 0) {
        const ms = Math.max(0, Number.parseInt(String(delayMs || 0), 10) || 0);
        this._clearBodyFetchTimer();
        this._bodyFetchTimer = setTimeout(() => {
            this._bodyFetchTimer = null;
            this._processBodyFetchQueue().catch((err) => {
                console.error('[Body Backfill] Worker error:', err?.message || err);
            });
        }, ms);
    }

    _computeBackoffMs(attempt) {
        const n = Math.max(1, Number.parseInt(String(attempt || 1), 10) || 1);
        const jitter = Math.floor(Math.random() * 5000);
        const backoff = BODY_FETCH_BASE_DELAY_MS * Math.pow(2, n - 1);
        return Math.min(BODY_FETCH_MAX_DELAY_MS, backoff + jitter);
    }

    _isRetryableBodyFetchError(err) {
        if (!err) return true;
        if (err.code === 'IMAP_OP_TIMEOUT') return true;
        const msg = String(err.message || '');
        return (
            msg.includes('Timeout after') ||
            msg.includes('ETIMEDOUT') ||
            msg.includes('ECONN') ||
            msg.includes('socket') ||
            msg.includes('EPIPE') ||
            msg.includes('read ETIMEDOUT')
        );
    }

    queueBodyFetch(emailId, options = {}) {
        const id = Number.parseInt(String(emailId || ''), 10);
        if (!Number.isFinite(id) || id <= 0) return false;

        const existing = this._bodyFetchQueue.get(id);
        if (existing) {
            // Keep earliest nextAt, but refresh reason/source for debugging.
            existing.reason = existing.reason || options.reason || 'unknown';
            existing.source = existing.source || options.source || 'unknown';
            existing.updatedAt = Date.now();
            if (existing.nextAt > Date.now()) {
                this._scheduleBodyFetchWorker(Math.min(1000, existing.nextAt - Date.now()));
            } else {
                this._scheduleBodyFetchWorker(0);
            }
            return false;
        }

        this._bodyFetchQueue.set(id, {
            emailId: id,
            attempts: 0,
            nextAt: Date.now(),
            inProgress: false,
            lastError: null,
            reason: options.reason || 'unknown',
            source: options.source || 'unknown',
            createdAt: Date.now(),
            updatedAt: Date.now(),
        });

        this._scheduleBodyFetchWorker(0);
        return true;
    }

    async enqueueMissingBodies(options = {}) {
        if (this._missingBodySweepInProgress) return { skipped: true, reason: 'sweep_in_progress' };
        this._missingBodySweepInProgress = true;

        try {
            const limit = Number.isFinite(options.limit) ? options.limit : BODY_FETCH_SWEEP_LIMIT;
            const minAgeMs = Number.isFinite(options.minAgeMs) ? options.minAgeMs : BODY_FETCH_SWEEP_MIN_AGE_MS;
            const cutoff = new Date(Date.now() - Math.max(0, minAgeMs));

            // Find emails with missing or effectively empty bodies
            // This includes completely empty bodies AND minimal HTML like <p></p>
            const missing = await Email.findAll({
                attributes: ['id', 'imapUid', 'accountId', 'folder', 'receivedAt', 'body', 'htmlBody'],
                where: {
                    [Op.and]: [
                        { imapUid: { [Op.ne]: null } },
                        { receivedAt: { [Op.lt]: cutoff } },
                        {
                            [Op.or]: [
                                // Case 1: Both body and htmlBody are null or empty
                                {
                                    [Op.and]: [
                                        sequelize.where(sequelize.fn('coalesce', sequelize.col('body'), ''), ''),
                                        sequelize.where(sequelize.fn('coalesce', sequelize.col('htmlBody'), ''), ''),
                                    ],
                                },
                                // Case 2: Body is empty and htmlBody is very short (< 20 chars, likely just <p></p> or similar)
                                {
                                    [Op.and]: [
                                        sequelize.where(sequelize.fn('coalesce', sequelize.col('body'), ''), ''),
                                        sequelize.where(sequelize.fn('length', sequelize.fn('coalesce', sequelize.col('htmlBody'), '')), { [Op.lt]: 20 }),
                                        sequelize.where(sequelize.fn('length', sequelize.fn('coalesce', sequelize.col('htmlBody'), '')), { [Op.gt]: 0 }),
                                    ],
                                },
                            ],
                        },
                    ],
                },
                order: [['receivedAt', 'DESC']],
                limit: Math.max(1, Math.min(500, Number.parseInt(String(limit || 0), 10) || BODY_FETCH_SWEEP_LIMIT)),
            });

            // Filter further using isEffectivelyEmptyBody for accurate detection
            const effectivelyEmpty = missing.filter(row => isEffectivelyEmptyBody(row.body, row.htmlBody));

            let queued = 0;
            for (const row of effectivelyEmpty) {
                if (this.queueBodyFetch(row.id, { reason: 'missing_body_sweep', source: 'cron' })) queued++;
            }

            if (queued > 0) {
                console.log(`[Body Backfill] Queued ${queued}/${effectivelyEmpty.length} effectively-empty emails (scanned=${missing.length})`);
            }

            return { queued, scanned: missing.length, effectivelyEmpty: effectivelyEmpty.length };
        } catch (err) {
            console.error('[Body Backfill] Sweep error:', err?.message || err);
            return { queued: 0, scanned: 0, error: err?.message || String(err) };
        } finally {
            this._missingBodySweepInProgress = false;
        }
    }

    async _runBodyFetchJob(job) {
        const emailId = job.emailId;
        const startedAt = Date.now();

        if (this.syncInProgress) {
            job.inProgress = false;
            job.nextAt = Date.now() + 30000;
            this._bodyFetchActive = Math.max(0, this._bodyFetchActive - 1);
            this._scheduleBodyFetchWorker(30000);
            return;
        }

        try {
            const email = await Email.findByPk(emailId);
            if (!email) {
                this._bodyFetchQueue.delete(emailId);
                return;
            }

            const hasBody = Boolean(String(email.body || '').trim());
            const hasHtmlBody = Boolean(String(email.htmlBody || '').trim());
            // Use isEffectivelyEmptyBody to also catch minimal HTML like <p></p>
            if ((hasBody || hasHtmlBody) && !isEffectivelyEmptyBody(email.body, email.htmlBody)) {
                this._bodyFetchQueue.delete(emailId);
                return;
            }

            if (!Number.isFinite(Number(email.imapUid))) {
                this._bodyFetchQueue.delete(emailId);
                return;
            }

            await this.fetchBodyForEmail(email, { force: true });
            console.log(`[Body Backfill] ✅ Fetched body for emailId=${emailId} in ${Date.now() - startedAt}ms`);
            this._bodyFetchQueue.delete(emailId);
        } catch (err) {
            job.attempts += 1;
            job.lastError = err?.message || String(err);
            job.updatedAt = Date.now();

            const retryable = this._isRetryableBodyFetchError(err);
            if (!retryable || job.attempts >= BODY_FETCH_MAX_ATTEMPTS) {
                console.warn(
                    `[Body Backfill] ❌ Giving up emailId=${emailId} after ${job.attempts} attempts (retryable=${retryable}): ${job.lastError}`
                );
                this._bodyFetchQueue.delete(emailId);
                return;
            }

            const delay = this._computeBackoffMs(job.attempts);
            job.nextAt = Date.now() + delay;
            console.warn(
                `[Body Backfill] ⚠️ Retry scheduled emailId=${emailId} attempt=${job.attempts}/${BODY_FETCH_MAX_ATTEMPTS} in ${delay}ms: ${job.lastError}`
            );
        } finally {
            job.inProgress = false;
            this._bodyFetchActive = Math.max(0, this._bodyFetchActive - 1);
            this._scheduleBodyFetchWorker(0);
        }
    }

    async _processBodyFetchQueue() {
        if (this._bodyFetchQueue.size === 0) return;

        const maxConc = this.clamp(BODY_FETCH_CONCURRENCY, 1, 10);
        const now = Date.now();

        // Start as many eligible jobs as allowed.
        while (this._bodyFetchActive < maxConc) {
            let selected = null;
            for (const job of this._bodyFetchQueue.values()) {
                if (job.inProgress) continue;
                if (job.nextAt > now) continue;
                selected = job;
                break;
            }
            if (!selected) break;

            selected.inProgress = true;
            this._bodyFetchActive += 1;
            this._runBodyFetchJob(selected).catch((err) => {
                console.error('[Body Backfill] Job runner error:', err?.message || err);
            });
        }

        // Schedule next tick based on the earliest nextAt.
        let nextAt = null;
        for (const job of this._bodyFetchQueue.values()) {
            if (job.inProgress) continue;
            if (nextAt === null || job.nextAt < nextAt) nextAt = job.nextAt;
        }

        if (nextAt !== null) {
            this._scheduleBodyFetchWorker(Math.max(0, nextAt - Date.now()));
        }
    }

    getUploadsFilenameFromPath(value) {
        const input = String(value || '');
        const match = input.match(/\/(?:api\/)?uploads\/([^?#]+)/);
        return match?.[1] ? path.basename(decodeURIComponent(match[1])) : null;
    }

    areAllAttachmentFilesPresent(attachments) {
        if (!Array.isArray(attachments) || attachments.length === 0) return false;
        return attachments.every(att => {
            const filename = this.getUploadsFilenameFromPath(att?.path);
            if (!filename) return false;
            return fs.existsSync(path.join(UPLOADS_DIR, filename));
        });
    }

    async fetchAttachmentsForEmail(email, options = {}) {
        const force = Boolean(options.force);

        if (!email) throw new Error('Email is required');
        if (!Number.isFinite(email.accountId)) throw new Error('邮件缺少 accountId');
        if (!Number.isFinite(email.imapUid)) throw new Error('该邮件缺少 imapUid，无法从源邮箱定位附件');

        const existingAttachments = email.attachments || [];
        if (!force && this.areAllAttachmentFilesPresent(existingAttachments)) {
            return { skipped: true, reason: 'already_present', attachments: existingAttachments };
        }

        const account = await MailAccount.findByPk(email.accountId);
        if (!account) throw new Error('未找到该邮件对应的邮箱账号');

        const config = {
            imap: {
                user: account.username,
                password: account.password,
                host: account.imapHost,
                port: account.imapPort,
                tls: true,
                tlsOptions: { rejectUnauthorized: !ALLOW_SELF_SIGNED_CERTS },
                authTimeout: 30000,
            },
        };

        let connection = null;
        try {
            connection = await createSafeImapConnection(config, account.email);

            try {
                await connection.openBox(email.folder);
            } catch (error) {
                throw new Error(`打开文件夹失败: ${email.folder}`);
            }

            const searchCriteria = [['UID', String(email.imapUid)]];
            const fetchOptions = { bodies: [''], markSeen: false };
            const messages = await connection.search(searchCriteria, fetchOptions);
            if (!messages || messages.length === 0) {
                throw new Error(`未在文件夹 ${email.folder} 找到该邮件（UID=${email.imapUid}）`);
            }

            const item = messages[0];
            const allPart = item.parts?.find(part => part.which === '');
            if (!allPart || !allPart.body) {
                throw new Error('无法读取邮件原始内容');
            }

            const parsed = await simpleParser(allPart.body);
            const attachmentData = [];

            if (Array.isArray(parsed.attachments) && parsed.attachments.length > 0) {
                for (const att of parsed.attachments) {
                    const safeFilename = `${Date.now()}-${Math.floor(Math.random() * 10000)}-${(att.filename || 'unnamed').replace(/[^a-zA-Z0-9._-]/g, '_')}`;
                    const filePath = path.join(UPLOADS_DIR, safeFilename);
                    try {
                        fs.writeFileSync(filePath, att.content);
                        attachmentData.push({
                            filename: att.filename || 'unnamed',
                            path: `/api/uploads/${safeFilename}`,
                            size: att.size,
                            contentType: att.contentType,
                        });
                    } catch (err) {
                        console.error('[IMAP Sync] Save attachment error:', err);
                    }
                }
            }

            // Never wipe existing attachment metadata when IMAP returns no attachments or saving fails.
            // This keeps the UI consistent and allows retries without losing historical records.
            const nextAttachments = attachmentData.length > 0 ? attachmentData : existingAttachments;
            const nextHasAttachment = Boolean(email.hasAttachment) || nextAttachments.length > 0;

            await email.update({
                hasAttachment: nextHasAttachment,
                attachments: nextAttachments,
            });

            return {
                skipped: false,
                attachments: nextAttachments,
                updated: attachmentData.length > 0,
                reason: attachmentData.length > 0 ? undefined : 'no_new_attachments',
            };
        } finally {
            closeSafeImapConnection(connection);
        }
    }

    async fetchBodyForEmail(email, options = {}) {
        const force = Boolean(options.force);
        const timeoutMs = Number.isFinite(IMAP_OPERATION_TIMEOUT_MS) && IMAP_OPERATION_TIMEOUT_MS > 0
            ? IMAP_OPERATION_TIMEOUT_MS
            : 120000;

        if (!email) throw new Error('Email is required');
        if (!Number.isFinite(email.accountId)) throw new Error('邮件缺少 accountId');
        if (!Number.isFinite(email.imapUid)) throw new Error('该邮件缺少 imapUid，无法从源邮箱定位正文');

        const hasBody = Boolean(String(email.body || '').trim());
        const hasHtmlBody = Boolean(String(email.htmlBody || '').trim());
        if (!force && (hasBody || hasHtmlBody)) {
            return { skipped: true, reason: 'already_present' };
        }

        const account = await MailAccount.findByPk(email.accountId);
        if (!account) throw new Error('未找到该邮件对应的邮箱账号');

        const config = {
            imap: {
                user: account.username,
                password: account.password,
                host: account.imapHost,
                port: account.imapPort,
                tls: true,
                tlsOptions: { rejectUnauthorized: !ALLOW_SELF_SIGNED_CERTS },
                authTimeout: 30000,
            },
        };

        let connection = null;
        try {
            connection = await withTimeout(
                createSafeImapConnection(config, account.email),
                timeoutMs,
                `${account.email} connect ${account.imapHost}:${account.imapPort} (fetchBodyForEmail)`
            );

            await withTimeout(
                connection.openBox(email.folder),
                timeoutMs,
                `${account.email} openBox ${email.folder} (fetchBodyForEmail)`,
                () => closeSafeImapConnection(connection)
            );

            const searchCriteria = [['UID', String(email.imapUid)]];
            const fetchOptions = { bodies: [''], markSeen: false };
            const messages = await withTimeout(
                connection.search(searchCriteria, fetchOptions),
                timeoutMs,
                `${account.email} search UID=${email.imapUid} (fetchBodyForEmail)`,
                () => closeSafeImapConnection(connection)
            );
            if (!messages || messages.length === 0) {
                throw new Error(`未在文件夹 ${email.folder} 找到该邮件（UID=${email.imapUid}）`);
            }

            const item = messages[0];
            const allPart = item.parts?.find(part => part.which === '');
            if (!allPart || !allPart.body) {
                throw new Error('无法读取邮件原始内容');
            }

            const parsed = await simpleParser(allPart.body);
            const body = parsed.text || '';
            const htmlBody = parsed.html || parsed.textAsHtml || null;
            const sourceForPreview = htmlBody || body || '';
            const preview = stripHtmlTags(sourceForPreview).substring(0, 200).trim();

            // Backfill attachments together with body/htmlBody.
            // Reason: some IMAP timeouts may insert header-only emails (no body, no attachments),
            // and the body backfill is the natural place to restore attachments from the raw source.
            let nextHasAttachment = Boolean(email.hasAttachment);
            let nextAttachments = Array.isArray(email.attachments) ? email.attachments : [];

            const parsedHasAttachments = Array.isArray(parsed.attachments) && parsed.attachments.length > 0;
            const shouldBackfillAttachments = parsedHasAttachments && !this.areAllAttachmentFilesPresent(nextAttachments);

            if (shouldBackfillAttachments) {
                const attachmentData = [];
                for (const att of parsed.attachments) {
                    const safeFilename = `${Date.now()}-${Math.floor(Math.random() * 10000)}-${(att.filename || 'unnamed').replace(/[^a-zA-Z0-9._-]/g, '_')}`;
                    const filePath = path.join(UPLOADS_DIR, safeFilename);
                    try {
                        fs.writeFileSync(filePath, att.content);
                        attachmentData.push({
                            filename: att.filename || 'unnamed',
                            path: `/api/uploads/${safeFilename}`,
                            size: att.size,
                            contentType: att.contentType,
                        });
                    } catch (err) {
                        console.error('[IMAP Sync] Save attachment error (backfill):', err);
                    }
                }
                nextHasAttachment = attachmentData.length > 0;
                nextAttachments = attachmentData;
            } else if (parsedHasAttachments) {
                // Ensure the flag is correct even if we decide not to rewrite files.
                nextHasAttachment = true;
            }

            await email.update({
                body,
                htmlBody,
                preview,
                hasAttachment: nextHasAttachment,
                attachments: nextAttachments,
            });

            return { skipped: false };
        } finally {
            closeSafeImapConnection(connection);
        }
    }

    loadSyncState() {
        try {
            if (!fs.existsSync(SYNC_STATE_PATH)) return { accounts: {} };
            const raw = fs.readFileSync(SYNC_STATE_PATH, 'utf8');
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object') return { accounts: {} };
            if (!parsed.accounts || typeof parsed.accounts !== 'object') return { accounts: {} };
            return parsed;
        } catch (error) {
            console.error('[IMAP Sync] Failed to load sync state:', error.message);
            return { accounts: {} };
        }
    }

    saveSyncState(state) {
        try {
            // Direct write instead of atomic rename (Docker bind mount compatibility)
            fs.writeFileSync(SYNC_STATE_PATH, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
        } catch (error) {
            console.error('[IMAP Sync] Failed to save sync state:', error.message);
        }
    }

    getFolderSyncState(state, accountId, folderName) {
        if (!state.accounts[String(accountId)]) state.accounts[String(accountId)] = { folders: {} };
        if (!state.accounts[String(accountId)].folders) state.accounts[String(accountId)].folders = {};
        if (!state.accounts[String(accountId)].folders[folderName]) {
            state.accounts[String(accountId)].folders[folderName] = {
                latestSeqSynced: 0,
                backfillNextSeq: null,
                fullyBackfilled: false,
                lastRunAt: null,
                lastError: null,
            };
        }
        return state.accounts[String(accountId)].folders[folderName];
    }

    getAccountSyncState(state, accountId) {
        if (!state.accounts[String(accountId)]) state.accounts[String(accountId)] = { folders: {} };
        if (!state.accounts[String(accountId)].folders) state.accounts[String(accountId)].folders = {};
        return state.accounts[String(accountId)];
    }

    clamp(value, min, max) {
        return Math.min(Math.max(value, min), max);
    }

    async fetchAndProcessUidRange({ connection, account, folderName, windowStart, windowEnd }) {
        if (!windowStart || !windowEnd || windowStart > windowEnd) return { processedCount: 0, savedCount: 0 };

        const searchCriteria = [['UID', `${windowStart}:${windowEnd}`]];
        const fetchOptions = {
            bodies: [''],
            markSeen: false,
        };

        const messagesToProcess = await connection.search(searchCriteria, fetchOptions);
        const windowTotal = messagesToProcess.length;
        if (windowTotal === 0) return { processedCount: 0, savedCount: 0 };

        let processedCount = 0;
        let savedCount = 0;

        for (let i = messagesToProcess.length - 1; i >= 0; i -= BATCH_SIZE) {
            const startIdx = Math.max(0, i - BATCH_SIZE + 1);
            const batch = messagesToProcess.slice(startIdx, i + 1);

            console.log(`[IMAP Sync] Processing batch: ${startIdx + 1}-${i + 1} of ${windowTotal} (UID ${windowStart}-${windowEnd}) in ${folderName}`);

            for (const item of batch) {
                const result = await this.processMessage(item, account, folderName);
                if (result) savedCount++;
                processedCount++;
            }
        }

        return { processedCount, savedCount };
    }

    async fetchAndProcessSequenceRange({ connection, account, folderName, seqStart, seqEnd }) {
        if (!seqStart || !seqEnd || seqStart > seqEnd) return { processedCount: 0, savedCount: 0 };

        const fetchOptions = {
            bodies: '',
            markSeen: false,
        };

        let processedCount = 0;
        let savedCount = 0;
        const items = [];

        const label = `${account.email} ${folderName} fetch SEQ ${seqStart}-${seqEnd}`;

        await withTimeout(
            new Promise((resolve, reject) => {
                const fetch = connection.imap.seq.fetch(`${seqStart}:${seqEnd}`, fetchOptions);

                fetch.on('message', (msg, seqno) => {
                    let uid = null;
                    const bodyBuffers = [];

                    msg.on('attributes', (attrs) => {
                        uid = attrs.uid;
                    });

                    msg.on('body', (stream) => {
                        const chunks = [];
                        stream.on('data', (chunk) => chunks.push(chunk));
                        stream.once('end', () => {
                            bodyBuffers.push(Buffer.concat(chunks));
                        });
                    });

                    msg.once('end', () => {
                        const raw = bodyBuffers.length > 0 ? Buffer.concat(bodyBuffers) : null;
                        if (!raw) return;

                        items.push({
                            uid: uid || seqno,
                            raw,
                        });
                    });
                });

                fetch.once('error', reject);
                fetch.once('end', resolve);
            }),
            IMAP_OPERATION_TIMEOUT_MS,
            label,
            () => {
                try {
                    // Break out of stuck IMAP operations so the next cron run can reconnect cleanly.
                    connection.end();
                } catch (err) {
                    console.error('[IMAP Sync] Error closing connection on timeout:', err.message);
                }
            }
        );

        if (items.length > 0) {
            const concurrency = this.clamp(IMAP_MESSAGE_PROCESS_CONCURRENCY, 1, 50);
            for (let i = 0; i < items.length; i += concurrency) {
                const batch = items.slice(i, i + concurrency);
                const results = await Promise.all(batch.map(async ({ uid, raw }) => {
                    const item = {
                        attributes: { uid },
                        parts: [{ which: '', body: raw }],
                    };
                    return this.processMessage(item, account, folderName);
                }));

                for (const result of results) {
                    if (result) savedCount++;
                    processedCount++;
                }
            }
        }

        return { processedCount, savedCount };
    }

    async fetchHeaderOnlySequence({ connection, account, folderName, seq }) {
        const seqNumber = Number.parseInt(String(seq || 0), 10);
        if (!Number.isFinite(seqNumber) || seqNumber <= 0) return false;

        const fetchOptions = { bodies: ['HEADER'], markSeen: false };
        const label = `${account.email} ${folderName} fetch HEADER SEQ ${seqNumber}`;

        let uid = null;
        let headerRaw = null;

        await withTimeout(
            new Promise((resolve, reject) => {
                const fetch = connection.imap.seq.fetch(String(seqNumber), fetchOptions);

                fetch.on('message', (msg, seqno) => {
                    msg.on('attributes', (attrs) => {
                        uid = attrs?.uid || uid;
                    });

                    msg.on('body', (stream) => {
                        const chunks = [];
                        stream.on('data', (chunk) => chunks.push(chunk));
                        stream.once('end', () => {
                            headerRaw = Buffer.concat(chunks);
                        });
                    });

                    msg.once('end', () => {
                        if (!uid) uid = seqno;
                    });
                });

                fetch.once('error', reject);
                fetch.once('end', resolve);
            }),
            30000,
            label,
            () => {
                try {
                    connection.end();
                } catch (err) {
                    console.error('[IMAP Sync] Error closing connection on header timeout:', err.message);
                }
            }
        );

        if (!headerRaw) return false;

        const raw = Buffer.concat([headerRaw, Buffer.from('\r\n\r\n')]);
        const item = {
            attributes: { uid: uid || seqNumber },
            parts: [{ which: '', body: raw }],
        };

        const result = await this.processMessage(item, account, folderName);
        return Boolean(result);
    }

    /**
     * Enqueue a sync request for an account with priority
     * @param {Object} account - Mail account to sync
     * @param {number} priority - Priority level (higher = more urgent). Default: 0 (normal), 10 (IDLE triggered)
     * @param {Object} options - Sync options
     * @returns {boolean} - True if enqueued, false if already in queue with higher priority
     */
    enqueueSync(account, priority = 0, options = {}) {
        if (!account || !account.id) {
            console.warn('[IMAP Sync Queue] Invalid account, skipping enqueue');
            return false;
        }

        const accountId = account.id;
        const existing = this._syncQueue.get(accountId);

        // If already queued with higher or equal priority, skip
        if (existing && existing.priority >= priority) {
            console.log(`[IMAP Sync Queue] Account ${account.email} already queued with priority ${existing.priority}, skipping (requested: ${priority})`);
            return false;
        }

        // Enqueue or update with higher priority
        this._syncQueue.set(accountId, {
            account,
            priority,
            options,
            enqueuedAt: Date.now(),
        });

        console.log(`[IMAP Sync Queue] ✓ Enqueued ${account.email} with priority ${priority} (queue size: ${this._syncQueue.size})`);

        // Trigger queue processing if not already running
        if (!this._processingQueue && !this.syncInProgress) {
            setImmediate(() => this._processQueue());
        }

        return true;
    }

    /**
     * Process the sync queue
     * Processes accounts in priority order (highest first)
     */
    async _processQueue() {
        if (this._processingQueue) {
            console.log('[IMAP Sync Queue] Queue processing already in progress');
            return;
        }

        if (this._syncQueue.size === 0) {
            return;
        }

        this._processingQueue = true;

        try {
            while (this._syncQueue.size > 0) {
                // Sort by priority (descending) and enqueuedAt (ascending for same priority)
                const entries = Array.from(this._syncQueue.entries())
                    .sort((a, b) => {
                        const priorityDiff = b[1].priority - a[1].priority;
                        if (priorityDiff !== 0) return priorityDiff;
                        return a[1].enqueuedAt - b[1].enqueuedAt;
                    });

                const [accountId, { account, priority, options }] = entries[0];
                this._syncQueue.delete(accountId);

                console.log(`[IMAP Sync Queue] Processing ${account.email} (priority: ${priority}, remaining: ${this._syncQueue.size})`);

                try {
                    await this.syncAccount(account, { ...options, _skipLock: false });
                } catch (err) {
                    console.error(`[IMAP Sync Queue] ❌ Failed to sync ${account.email}:`, err.message || err);
                    // Continue with next account
                }
            }

            console.log('[IMAP Sync Queue] ✅ Queue processing completed');
        } catch (err) {
            console.error('[IMAP Sync Queue] Queue processing error:', err.message || err);
        } finally {
            this._processingQueue = false;

            // If new items were added during processing, process them
            if (this._syncQueue.size > 0 && !this.syncInProgress) {
                setImmediate(() => this._processQueue());
            }
        }
    }

    async syncAllAccounts(options = {}) {
        if (this.syncInProgress) {
            const now = Date.now();
            const startedAt = Number.isFinite(this.syncStartedAt) ? this.syncStartedAt : null;
            const ageMs = startedAt ? now - startedAt : null;

            if (ageMs && ageMs > IMAP_SYNC_LOCK_STALE_MS) {
                console.warn(`[IMAP Sync] ⚠️ Stale sync lock detected (${Math.round(ageMs / 1000)}s), forcing unlock...`);
                this.syncInProgress = false;
                this.syncStartedAt = null;
            } else {
                console.log('[IMAP Sync] Sync already in progress, skipping...');
                return;
            }
        }

        try {
            this.syncInProgress = true;
            this.syncStartedAt = Date.now();
            console.log('[IMAP Sync] Starting sync for all accounts...');

            const accounts = await MailAccount.findAll({ where: { isActive: true } });

            if (accounts.length === 0) {
                console.log('[IMAP Sync] No active accounts found');
                return;
            }

            // Process each account with independent error handling
            // One account failure should not affect others
            for (const account of accounts) {
                try {
                    await this.syncAccount(account, { ...options, _skipLock: true });
                } catch (err) {
                    console.error(`[IMAP Sync] ❌ Account ${account.email} sync failed:`, err.message || err);
                    // Continue with next account
                }
            }

            console.log('[IMAP Sync] ✅ Sync completed for all accounts');
        } catch (error) {
            console.error('[IMAP Sync] Error:', error.message || error);
        } finally {
            this.syncInProgress = false;
            this.syncStartedAt = null;

            // Backfill missing bodies asynchronously so UI doesn't hang on GET /emails/:id.
            setImmediate(() => {
                this.enqueueMissingBodies().catch(err => {
                    console.error('[Body Backfill] Enqueue error:', err?.message || err);
                });
            });

            // Trigger AI spam filter asynchronously (completely independent)
            // Use setImmediate to ensure it runs after the current event loop
            setImmediate(() => {
                try {
                    const spamFilter = require('./spamFilter');
                    spamFilter.processAllAccounts().catch(err => {
                        console.error('[Spam Filter] Error:', err.message || err);
                    });
                } catch (err) {
                    console.error('[Spam Filter] Import/init error:', err.message || err);
                }
            });
        }
    }

    async syncAccount(account, options = {}) {
        if (!options._skipLock) {
            if (this.syncInProgress) {
                const now = Date.now();
                const startedAt = Number.isFinite(this.syncStartedAt) ? this.syncStartedAt : null;
                const ageMs = startedAt ? now - startedAt : null;

                if (ageMs && ageMs > IMAP_SYNC_LOCK_STALE_MS) {
                    console.warn(`[IMAP Sync] ⚠️ Stale sync lock detected (${Math.round(ageMs / 1000)}s), forcing unlock...`);
                    this.syncInProgress = false;
                    this.syncStartedAt = null;
                } else {
                    console.log('[IMAP Sync] Sync already in progress, skipping...');
                    return { skipped: true, reason: 'sync_in_progress' };
                }
            }
            this.syncInProgress = true;
            this.syncStartedAt = Date.now();
        }

        let connection = null;
        const fullSync = Boolean(options.fullSync);

        try {
            console.log(`[IMAP Sync] Syncing account: ${account.email}`);

            const config = {
                imap: {
                    user: account.username,
                    password: account.password,
                    host: account.imapHost,
                    port: account.imapPort,
                    tls: true,
                    tlsOptions: { rejectUnauthorized: !ALLOW_SELF_SIGNED_CERTS },
                    authTimeout: 30000,
                },
            };

            const resetConnection = () => {
                closeSafeImapConnection(connection);
                connection = null;
            };

            const connectImap = async () => {
                console.log(`[IMAP Sync] Connecting to ${account.imapHost}...`);
                const conn = await withTimeout(
                    createSafeImapConnection(config, account.email),
                    IMAP_OPERATION_TIMEOUT_MS,
                    `${account.email} connect ${account.imapHost}:${account.imapPort}`
                );
                console.log(`[IMAP Sync] ✅ Connected`);
                return conn;
            };

            const ensureConnection = async () => {
                if (!connection) {
                    try {
                        connection = await connectImap();
                    } catch (err) {
                        console.error(`[IMAP Sync] ❌ Connect failed for ${account.email}: ${err.message}`);
                        resetConnection();
                        throw err;
                    }
                }
                return connection;
            };

            const openBoxSafe = async (folderName) => {
                await ensureConnection();
                try {
                    await withTimeout(
                        connection.openBox(folderName),
                        IMAP_OPERATION_TIMEOUT_MS,
                        `${account.email} openBox ${folderName}`,
                        () => resetConnection()
                    );
                } catch (err) {
                    resetConnection();
                    throw err;
                }
            };

            const fetchSeqRangeResilient = async (folderName, seqStart, seqEnd, depth = 0) => {
                const start = Number.parseInt(String(seqStart || 0), 10);
                const end = Number.parseInt(String(seqEnd || 0), 10);
                if (!Number.isFinite(start) || !Number.isFinite(end) || start <= 0 || end <= 0 || start > end) {
                    return { processedCount: 0, savedCount: 0 };
                }

                if (depth > 20) {
                    console.warn(`[IMAP Sync] ⚠️ Max split depth reached, skipping SEQ ${start}-${end} in ${folderName}`);
                    return { processedCount: 0, savedCount: 0 };
                }

                try {
                    await openBoxSafe(folderName);
                    return await this.fetchAndProcessSequenceRange({
                        connection,
                        account,
                        folderName,
                        seqStart: start,
                        seqEnd: end,
                    });
                } catch (err) {
                    const isTimeout = err?.code === 'IMAP_OP_TIMEOUT' || String(err?.message || '').includes('Timeout after');
                    if (!isTimeout) throw err;

                    console.warn(`[IMAP Sync] ⚠️ Timeout in ${folderName} SEQ ${start}-${end}; splitting...`);
                    resetConnection();

                    if (start === end) {
                        try {
                            await openBoxSafe(folderName);
                            const saved = await this.fetchHeaderOnlySequence({ connection, account, folderName, seq: start });
                            if (saved) {
                                console.log(`[IMAP Sync] ✅ Recovered via header-only fetch: SEQ ${start} in ${folderName}`);
                                return { processedCount: 1, savedCount: 1 };
                            }
                        } catch (headerErr) {
                            console.warn(`[IMAP Sync] ⚠️ Header-only recovery failed for SEQ ${start} in ${folderName}: ${headerErr.message}`);
                        } finally {
                            resetConnection();
                        }

                        console.warn(`[IMAP Sync] ⚠️ Skipping stuck message SEQ ${start} in ${folderName}`);
                        return { processedCount: 0, savedCount: 0 };
                    }

                    const mid = Math.floor((start + end) / 2);
                    const left = await fetchSeqRangeResilient(folderName, start, mid, depth + 1);
                    const right = await fetchSeqRangeResilient(folderName, mid + 1, end, depth + 1);
                    return {
                        processedCount: left.processedCount + right.processedCount,
                        savedCount: left.savedCount + right.savedCount,
                    };
                }
            };

            await ensureConnection();

            // Get all available folders from the server (flatten nested boxes)
            const boxes = await withTimeout(
                connection.getBoxes(),
                IMAP_OPERATION_TIMEOUT_MS,
                `${account.email} getBoxes`
            );
            const flattenBoxes = (node, prefix = '') => {
                const result = [];
                for (const [name, box] of Object.entries(node)) {
                    const delimiter = box.delimiter || '/';
                    const fullName = prefix ? `${prefix}${delimiter}${name}` : name;
                    result.push(fullName);
                    if (box.children) {
                        result.push(...flattenBoxes(box.children, fullName));
                    }
                }
                return result;
            };
            const allFolderNames = flattenBoxes(boxes);
            console.log('[IMAP Sync] Available folders:', allFolderNames);

            // Save folder list to account
            await account.update({ folders: allFolderNames });
            console.log('[IMAP Sync] Saved folder list to database');

            let totalSynced = 0;
            const state = this.loadSyncState();
            const accountState = this.getAccountSyncState(state, account.id);
            accountState.availableFolders = allFolderNames;
            accountState.availableFoldersUpdatedAt = new Date().toISOString();
            this.saveSyncState(state);
            const folderSummaries = [];

            // Sync each folder
            let foldersToSync = allFolderNames;
            if (Array.isArray(options.folders) && options.folders.length > 0) {
                const folderSet = new Set(options.folders);
                foldersToSync = allFolderNames.filter(name => folderSet.has(name));
            }

            for (const folderName of foldersToSync) {
                const folderState = this.getFolderSyncState(state, account.id, folderName);
                try {
                    console.log(`[IMAP Sync] Syncing folder: ${folderName}`);
                    folderState.lastError = null;

                    // Fetch folder STATUS to get reliable message count BEFORE opening
                    // STATUS is a separate IMAP command that always queries the server for fresh data
                    // This is critical because openBox may return cached values from the connection
                    let statusTotal = 0;
                    try {
                        statusTotal = await withTimeout(
                            new Promise((resolve, reject) => {
                                connection.imap.status(folderName, (err, status) => {
                                    if (err) return reject(err);
                                    resolve(status.messages?.total || 0);
                                });
                            }),
                            IMAP_OPERATION_TIMEOUT_MS,
                            `${account.email} status ${folderName}`
                        );
                    } catch (err) {
                        console.log(`[IMAP Sync] Status check failed for ${folderName}: ${err.message}`);
                    }

                    await openBoxSafe(folderName);

                    const boxInfo = connection.imap.box || {};
                    const boxTotal = boxInfo.messages?.total || 0;
                    // CRITICAL: Prefer STATUS result over openBox result
                    // STATUS is always fresh; openBox may return stale cached data
                    const totalMessages = statusTotal > 0 ? Math.max(statusTotal, boxTotal) : boxTotal;

                    // Log when there's a discrepancy to help diagnose sync issues
                    if (statusTotal > 0 && boxTotal > 0 && statusTotal !== boxTotal) {
                        console.log(`[IMAP Sync] ⚠️ Message count discrepancy in ${folderName}: STATUS=${statusTotal}, BOX=${boxTotal}, using=${totalMessages}`);
                    }

                    if (totalMessages === 0) {
                        console.log(`[IMAP Sync] No emails in ${folderName}, skipping`);
                        folderState.lastRunAt = new Date().toISOString();
                        folderState.latestSeqSynced = 0;
                        folderState.backfillNextSeq = 0;
                        folderState.fullyBackfilled = true;
                        this.saveSyncState(state);
                        folderSummaries.push({ folder: folderName, totalMessages: 0, processed: 0, saved: 0, skipped: true });
                        continue;
                    }

                    let processedCount = 0;
                    let savedCount = 0;

                    if (fullSync) {
                        const latestSeq = totalMessages;
                        const earliestSeq = 1;
                        const effectiveTotal = totalMessages;

                        for (let windowEnd = latestSeq; windowEnd >= earliestSeq; windowEnd -= SEQ_WINDOW_SIZE) {
                            const windowStart = Math.max(earliestSeq, windowEnd - SEQ_WINDOW_SIZE + 1);
                            console.log(`[IMAP Sync] Fetching SEQ ${windowStart}-${windowEnd} in ${folderName}`);

                            const { processedCount: processed, savedCount: saved } = await fetchSeqRangeResilient(folderName, windowStart, windowEnd);

                            processedCount += processed;
                            savedCount += saved;

                            const progress = Math.round((processedCount / effectiveTotal) * 100);
                            console.log(`[IMAP Sync] Progress: ${processedCount}/${effectiveTotal} (${progress}%) - Saved: ${savedCount} new emails`);
                        }

                        console.log(`[IMAP Sync] ✅ Completed ${folderName}: Processed ${processedCount}, Saved ${savedCount} new emails (from ${effectiveTotal} total in folder)`);
                        totalSynced += savedCount;
                        folderState.lastRunAt = new Date().toISOString();
                        folderState.latestSeqSynced = latestSeq;
                        folderState.backfillNextSeq = 0;
                        folderState.fullyBackfilled = true;
                        this.saveSyncState(state);
                        folderSummaries.push({ folder: folderName, totalMessages, processed: processedCount, saved: savedCount, fullSync: true });
                        continue;
                    }

                    folderState.lastRunAt = new Date().toISOString();

                    const latestSeq = totalMessages;
                    const effectiveSeed = this.clamp(SEED_MESSAGES_PER_FOLDER, 1, 10000);
                    const effectiveNewPerRun = this.clamp(NEW_MESSAGES_PER_RUN, 1, 5000);
                    const effectiveBackfillPerRun = this.clamp(BACKFILL_MESSAGES_PER_RUN, 1, 5000);

                    if (!Number.isFinite(folderState.latestSeqSynced)) folderState.latestSeqSynced = 0;
                    if (!Number.isFinite(folderState.backfillNextSeq)) folderState.backfillNextSeq = null;

                    if (folderState.latestSeqSynced > latestSeq) {
                        folderState.latestSeqSynced = latestSeq;
                    }

                    if (!folderState.latestSeqSynced || folderState.latestSeqSynced <= 0) {
                        const seedStart = Math.max(1, latestSeq - effectiveSeed + 1);
                        console.log(`[IMAP Sync] Seed sync (recent ${latestSeq - seedStart + 1} msgs): SEQ ${seedStart}-${latestSeq} in ${folderName}`);

                        const { processedCount: processed, savedCount: saved } = await fetchSeqRangeResilient(folderName, seedStart, latestSeq);

                        processedCount += processed;
                        savedCount += saved;
                        folderState.latestSeqSynced = latestSeq;
                        folderState.backfillNextSeq = seedStart - 1;
                        folderState.fullyBackfilled = folderState.backfillNextSeq <= 0;

                        if (!folderState.fullyBackfilled && folderState.backfillNextSeq > 0) {
                            const backfillEnd = folderState.backfillNextSeq;
                            const backfillStart = Math.max(1, backfillEnd - effectiveBackfillPerRun + 1);
                            console.log(`[IMAP Sync] Backfill sync (older msgs): SEQ ${backfillStart}-${backfillEnd} in ${folderName}`);

                            const { processedCount: processedBackfill, savedCount: savedBackfill } = await fetchSeqRangeResilient(folderName, backfillStart, backfillEnd);

                            processedCount += processedBackfill;
                            savedCount += savedBackfill;
                            folderState.backfillNextSeq = backfillStart - 1;
                            folderState.fullyBackfilled = folderState.backfillNextSeq <= 0;
                        }
                    } else {
                        if (folderState.latestSeqSynced < latestSeq) {
                            const nextNewSeq = folderState.latestSeqSynced + 1;
                            const newEnd = Math.min(latestSeq, nextNewSeq + effectiveNewPerRun - 1);
                            console.log(`[IMAP Sync] Incremental sync (new msgs): SEQ ${nextNewSeq}-${newEnd} in ${folderName}`);

                            const { processedCount: processed, savedCount: saved } = await fetchSeqRangeResilient(folderName, nextNewSeq, newEnd);

                            processedCount += processed;
                            savedCount += saved;
                            folderState.latestSeqSynced = newEnd;
                        }

                        // Overlap re-scan: re-fetch the last N already-synced messages to recover from
                        // occasional missed inserts (e.g. transient parse/db errors) and SEQ drift.
                        // Can be skipped for IDLE-triggered syncs to avoid timeout on slow IMAP servers
                        const skipOverlap = options.skipOverlapScan === true;
                        const overlap = skipOverlap ? 0 : this.clamp(INCREMENTAL_OVERLAP_MESSAGES, 0, 5000);
                        if (overlap > 0 && folderState.latestSeqSynced > 1) {
                            const overlapEnd = folderState.latestSeqSynced;
                            const overlapStart = Math.max(1, overlapEnd - overlap + 1);
                            if (overlapStart < overlapEnd) {
                                console.log(`[IMAP Sync] Overlap scan: SEQ ${overlapStart}-${overlapEnd} in ${folderName}`);
                                const { processedCount: processedOverlap, savedCount: savedOverlap } = await fetchSeqRangeResilient(folderName, overlapStart, overlapEnd);
                                processedCount += processedOverlap;
                                savedCount += savedOverlap;
                            }
                        } else if (skipOverlap) {
                            console.log(`[IMAP Sync] Skipping overlap scan (IDLE-triggered sync)`);
                        }

                        if (folderState.backfillNextSeq === null || folderState.backfillNextSeq === undefined) {
                            folderState.backfillNextSeq = Math.max(0, folderState.latestSeqSynced - 1);
                        }

                        if (!folderState.fullyBackfilled && folderState.backfillNextSeq > 0) {
                            const backfillEnd = folderState.backfillNextSeq;
                            const backfillStart = Math.max(1, backfillEnd - effectiveBackfillPerRun + 1);
                            console.log(`[IMAP Sync] Backfill sync (older msgs): SEQ ${backfillStart}-${backfillEnd} in ${folderName}`);

                            const { processedCount: processed, savedCount: saved } = await fetchSeqRangeResilient(folderName, backfillStart, backfillEnd);

                            processedCount += processed;
                            savedCount += saved;
                            folderState.backfillNextSeq = backfillStart - 1;
                            folderState.fullyBackfilled = folderState.backfillNextSeq <= 0;
                        }
                    }

                    this.saveSyncState(state);
                    console.log(`[IMAP Sync] ✅ Completed ${folderName}: Processed ${processedCount}, Saved ${savedCount} new emails (total messages: ${totalMessages})`);
                    totalSynced += savedCount;
                    folderSummaries.push({ folder: folderName, totalMessages, processed: processedCount, saved: savedCount, fullSync: false });
                } catch (err) {
                    console.log(`[IMAP Sync] ❌ Error syncing ${folderName}: ${err.message}`);
                    folderState.lastError = err.message;
                    folderState.lastRunAt = new Date().toISOString();
                    this.saveSyncState(state);
                    folderSummaries.push({ folder: folderName, totalMessages: null, processed: 0, saved: 0, error: err.message });

                    if (isFatalImapError(err)) {
                        throw err;
                    }
                }
            }

            console.log(`[IMAP Sync] ✅ Total synced for ${account.email}: ${totalSynced} new emails`);
            return { skipped: false, accountId: account.id, email: account.email, totalSynced, folders: folderSummaries };
        } catch (error) {
            console.error(`[IMAP Sync] ❌ Error: ${error.message}`);
            return { skipped: false, accountId: account.id, email: account.email, totalSynced: 0, error: error.message };
        } finally {
            // Use safe connection cleanup
            closeSafeImapConnection(connection);
            connection = null;

            if (!options._skipLock) {
                this.syncInProgress = false;
                this.syncStartedAt = null;
            }

            // 🚀 Trigger AI spam filter on new emails (Async, independent)
            // This ensures IDLE-pushed emails are analyzed immediately, not just every 30 mins
            if (options._skipLock || !this.syncInProgress) {
                setImmediate(() => {
                    try {
                        const spamFilter = require('./spamFilter');
                        // Use processAccountSpam instead of processAllAccounts for targeted efficiency
                        spamFilter.processAccountSpam(account).catch(err => {
                            console.error(`[Spam Filter] Error processing ${account.email}:`, err.message || err);
                        });
                    } catch (err) {
                        console.error('[Spam Filter] Import/init error:', err.message || err);
                    }
                });
            }
        }
    }

    async processMessage(item, account, folder) {
        try {
            // Get raw message part
            const allPart = item.parts.find(part => part.which === '');
            const uidRaw = item.attributes.uid;
            const imapUid = Number.parseInt(String(uidRaw), 10);

            if (!allPart || !allPart.body) {
                return false;
            }

            // Strong dedupe: account + folder + IMAP UID
            if (Number.isFinite(imapUid)) {
                const existsByUid = await Email.findOne({
                    where: {
                        accountId: account.id,
                        folder,
                        imapUid,
                    },
                });
                if (existsByUid) return false;
            }

            // Parse entire message using mailparser
            const parsed = await simpleParser(allPart.body);

            // Extract info (must be before Message-ID collision handling)
            const subject = parsed.subject || '(No Subject)';
            const receivedAt = parsed.date || new Date();

            // Sender
            let from = 'unknown';
            let fromName = '';
            if (parsed.from) {
                from = parsed.from.value[0]?.address || parsed.from.text;
                fromName = parsed.from.value[0]?.name || '';
            }

            // Recipient
            let to = account.email;
            if (parsed.to) {
                to = parsed.to.value[0]?.address || parsed.to.text || account.email;
            }

            const rfcMessageId = parsed.messageId || null;
            let messageId = rfcMessageId || `gen-${account.id}-${folder}-${Number.isFinite(imapUid) ? imapUid : Date.now()}`;

            // Deduping strategy:
            // - If RFC Message-ID exists and is unique in DB, use it.
            // - If RFC Message-ID collides (some providers reuse/duplicate Message-ID), use a stable derived ID.
            // - If no RFC Message-ID, use a stable generated ID based on account+folder+uid.
            if (rfcMessageId) {
                const collision = await Email.findOne({ where: { messageId: rfcMessageId } });
                if (collision) {
                    const sameAccount = collision.accountId === account.id;
                    const sameFolder = sameAccount && collision.folder === folder;
                    const sameFrom = (collision.from || '') === from;
                    const sameSubject = (collision.subject || '') === subject;
                    const sameTo = (collision.to || '') === to;
                    const sameReceivedAt = collision.receivedAt
                        ? Math.abs(new Date(collision.receivedAt).getTime() - new Date(receivedAt).getTime()) < 5 * 60 * 1000
                        : false;

                    if (sameFolder && sameFrom && sameTo && sameSubject && sameReceivedAt) {
                        return false;
                    }

                    // Treat same-account + same-message as a folder move/relabel, not a new email.
                    // This avoids creating a derived messageId record (which later creates a duplicate ticket).
                    if (sameAccount && sameFrom && sameTo && sameSubject && sameReceivedAt) {
                        // 检查是否被 AI 标记为合法邮件并移动到收件箱
                        // 如果是，则不更新 folder（保持 AI 的决定）
                        const wasMovedByAI = collision.spamAnalyzed &&
                            collision.spamAnalysisResult?.isLegitimate === true &&
                            (collision.folder === 'INBOX' || collision.folder === '收件箱');

                        const shouldUpdateFolder = collision.folder !== folder && !wasMovedByAI;
                        const shouldUpdateUid = Number.isFinite(imapUid) && collision.imapUid !== imapUid;

                        if (shouldUpdateFolder || shouldUpdateUid) {
                            await collision.update({
                                folder: wasMovedByAI ? collision.folder : folder,
                                imapUid: Number.isFinite(imapUid) ? imapUid : collision.imapUid,
                            });
                            if (wasMovedByAI) {
                                console.log(`[IMAP Sync] Preserved AI inbox move for: ${subject?.substring(0, 40)}...`);
                            }
                        }
                        return false;
                    }

                    const derived = `${rfcMessageId}#${account.id}:${folder}:${Number.isFinite(imapUid) ? imapUid : uidRaw}`;
                    const derivedExists = await Email.findOne({ where: { messageId: derived } });
                    if (derivedExists) return false;
                    messageId = derived;
                }
            } else {
                const exists = await Email.findOne({ where: { messageId } });
                if (exists) return false;
            }

            // Body
            const body = parsed.text || '';
            const htmlBody = parsed.html || parsed.textAsHtml || null;

            // Preview
            // Use htmlBody if available (more complete), otherwise fallback to plain text body
            const sourceForPreview = htmlBody || body;
            const preview = stripHtmlTags(sourceForPreview).substring(0, 200).trim();

            const hasAttachment = parsed.attachments && parsed.attachments.length > 0;
            const attachmentData = [];

            if (hasAttachment) {
                for (const att of parsed.attachments) {
                    const safeFilename = `${Date.now()}-${Math.floor(Math.random() * 10000)}-${(att.filename || 'unnamed').replace(/[^a-zA-Z0-9._-]/g, '_')}`;
                    const filePath = path.join(UPLOADS_DIR, safeFilename);

                    try {
                        fs.writeFileSync(filePath, att.content);
                        attachmentData.push({
                            filename: att.filename || 'unnamed',
                            path: `/api/uploads/${safeFilename}`,
                            size: att.size,
                            contentType: att.contentType
                        });
                    } catch (err) {
                        console.error('[IMAP Sync] Save attachment error:', err);
                    }
                }
            }

            const newEmail = await Email.create({
                messageId,
                accountId: account.id,
                folder,
                from,
                fromName,
                to,
                subject,
                body,
                htmlBody,
                preview,
                receivedAt,
                isRead: false,
                hasAttachment,
                attachments: attachmentData,
                status: 'pending',
                direction: folder === '已发送' ? 'outgoing' : 'incoming',
                imapUid: Number.isFinite(imapUid) ? imapUid : null,
            });

            // Auto-create ticket for in-scope incoming folders (owner confirmed)
            const { IN_SCOPE_FOLDERS } = require('../utils/inScope');
            if (IN_SCOPE_FOLDERS.includes(folder)) {
                const { EmailTicket } = require('../models');
                await EmailTicket.create({
                    emailId: newEmail.id,
                    receivedAt,
                    status: 'open'
                });

                // Reply chain detection: If this is a reply to an email we sent,
                // reset isReplied on the original email(s) in the conversation
                try {
                    // Check if subject starts with common reply prefixes
                    const replyPrefixes = ['Re:', 'RE:', 'Fwd:', 'FW:', '回复：', '回覆：'];
                    const isReplyBySubject = replyPrefixes.some(prefix => subject.startsWith(prefix));

                    if (isReplyBySubject) {
                        // Extract base subject by removing reply prefixes
                        let baseSubject = subject;
                        for (const prefix of replyPrefixes) {
                            while (baseSubject.startsWith(prefix)) {
                                baseSubject = baseSubject.substring(prefix.length).trim();
                            }
                        }

                        // Find original emails that:
                        // 1. Have similar subject (with or without Re: prefixes)
                        // 2. Were sent TO the sender of this incoming email (i.e., our outgoing emails)
                        // 3. Are marked as isReplied = true
                        const { Op } = require('sequelize');
                        const potentialSubjects = [
                            baseSubject,
                            `Re: ${baseSubject}`,
                            `RE: ${baseSubject}`,
                        ];

                        const updatedCount = await Email.update(
                            { isReplied: false },
                            {
                                where: {
                                    accountId: account.id,
                                    to: { [Op.like]: `%${from}%` }, // We sent TO this person
                                    subject: { [Op.in]: potentialSubjects },
                                    isReplied: true,
                                    direction: 'outgoing',
                                }
                            }
                        );

                        if (updatedCount[0] > 0) {
                            console.log(`[IMAP Sync] Reset isReplied on ${updatedCount[0]} email(s) - new reply received from ${from}`);
                        }

                        // Note: We no longer reset isReplied on incoming emails.
                        // Each email's replied status should be independent and persistent.
                        // The customer may reply again, but our previous reply to the old email is still valid.
                    }
                } catch (replyChainErr) {
                    console.error('[IMAP Sync] Reply chain detection error:', replyChainErr.message);
                }
            }

            // 🚀 实时触发预翻译（异步，不阻塞保存流程）
            setImmediate(() => {
                getTranslationPreloader().processSingleEmail(newEmail).catch(err => {
                    console.error('[IMAP Sync] Real-time translation trigger error:', err.message);
                });
            });

            // 🔍 争议退款用户识别（队列化 + 延迟触发，避免与翻译服务资源竞争）
            if (newEmail.direction === 'incoming') {
                const disputeService = require('./disputeService');
                disputeService.queueDisputeCheck(newEmail.id, from);
            }

            if (process.env.IMAP_SYNC_VERBOSE === 'true') {
                console.log(`[IMAP Sync] ✅ [${folder}] ${from}: ${subject.substring(0, 30)}...`);
            }
            return true;
        } catch (error) {
            console.error(`[IMAP Sync] Parse error: ${error.message}`);
            return false;
        }
    }

    getSyncStatus() {
        const state = this.loadSyncState();
        return { inProgress: this.syncInProgress, state };
    }

    /**
     * Mark email as read on IMAP server
     * @param {Object} email - Email record from database
     * @returns {Promise<boolean>} - Success status
     */
    async markAsReadOnServer(email) {
        return this.updateEmailFlags(email, true);
    }

    /**
     * Mark email as unread on IMAP server
     * @param {Object} email - Email record from database
     * @returns {Promise<boolean>} - Success status
     */
    async markAsUnreadOnServer(email) {
        return this.updateEmailFlags(email, false);
    }

    /**
     * Update email flags on IMAP server (read/unread)
     * @param {Object} email - Email record from database
     * @param {boolean} isRead - Whether to mark as read (true) or unread (false)
     * @returns {Promise<boolean>} - Success status
     */
    async updateEmailFlags(email, isRead) {
        let connection = null;

        try {
            // Get the mail account
            const account = await MailAccount.findByPk(email.accountId);
            if (!account) {
                console.error('[IMAP] Account not found for email:', email.id);
                return false;
            }

            const config = {
                imap: {
                    user: account.username,
                    password: account.password,
                    host: account.imapHost,
                    port: account.imapPort,
                    tls: true,
                    tlsOptions: { rejectUnauthorized: !ALLOW_SELF_SIGNED_CERTS },
                    authTimeout: 30000,
                },
            };

            console.log(`[IMAP] Connecting to ${account.imapHost} to update flags...`);
            connection = await createSafeImapConnection(config, account.email);

            // Open the folder where the email is located
            await connection.openBox(email.folder);

            // Search for the email by Message-ID
            const searchCriteria = [['HEADER', 'MESSAGE-ID', email.messageId]];
            const fetchOptions = { bodies: ['HEADER'], markSeen: false };

            const messages = await connection.search(searchCriteria, fetchOptions);

            if (messages.length === 0) {
                console.log(`[IMAP] Email not found on server: ${email.messageId}`);
                return false;
            }

            const uid = messages[0].attributes.uid;

            // Update the \Seen flag
            if (isRead) {
                await connection.addFlags(uid, ['\\Seen']);
                console.log(`[IMAP] ✅ Marked as read on server: ${email.subject}`);
            } else {
                await connection.delFlags(uid, ['\\Seen']);
                console.log(`[IMAP] ✅ Marked as unread on server: ${email.subject}`);
            }

            return true;
        } catch (error) {
            console.error(`[IMAP] Error updating flags:`, error.message);
            return false;
        } finally {
            closeSafeImapConnection(connection);
        }
    }

    /**
     * Move email to another folder on IMAP server
     * @param {Object} email - Email record from database
     * @param {string} targetFolder - Target folder name
     * @returns {Promise<boolean>} - Success status
     */
    async moveEmailOnServer(email, targetFolder) {
        let connection = null;

        try {
            // Get the mail account
            const account = await MailAccount.findByPk(email.accountId);
            if (!account) {
                console.error('[IMAP] Account not found for email:', email.id);
                return false;
            }

            const config = {
                imap: {
                    user: account.username,
                    password: account.password,
                    host: account.imapHost,
                    port: account.imapPort,
                    tls: true,
                    tlsOptions: { rejectUnauthorized: !ALLOW_SELF_SIGNED_CERTS },
                    authTimeout: 30000,
                },
            };

            console.log(`[IMAP] Connecting to ${account.imapHost} to move email...`);
            connection = await createSafeImapConnection(config, account.email);

            // Open the source folder
            const sourceFolder = email.folder;
            await connection.openBox(sourceFolder);

            // 优先使用 imapUid 直接定位邮件，更可靠
            let uid = null;

            if (email.imapUid) {
                // 直接使用存储的 UID
                uid = email.imapUid;
                console.log(`[IMAP] Using stored UID: ${uid}`);
            } else {
                // 回退到 Message-ID 搜索
                const searchCriteria = [['HEADER', 'MESSAGE-ID', email.messageId]];
                const fetchOptions = { bodies: ['HEADER'], markSeen: false };

                const messages = await connection.search(searchCriteria, fetchOptions);

                if (messages.length === 0) {
                    console.log(`[IMAP] Email not found on server: ${email.messageId}`);
                    return false;
                }

                uid = messages[0].attributes.uid;
            }

            // Move the email using IMAP move command
            // imap-simple uses the underlying node-imap library
            await new Promise((resolve, reject) => {
                connection.imap.move(uid, targetFolder, (err) => {
                    if (err) {
                        reject(err);
                    } else {
                        resolve();
                    }
                });
            });

            console.log(`[IMAP] ✅ Moved email from ${sourceFolder} to ${targetFolder}: ${email.subject}`);
            return true;
        } catch (error) {
            console.error(`[IMAP] Error moving email:`, error.message);
            return false;
        } finally {
            closeSafeImapConnection(connection);
        }
    }

    /**
     * Mark all emails in a folder as read on IMAP server
     * @param {number} accountId - Account ID
     * @param {string} folder - Folder name
     * @returns {Promise<number>} - Number of emails marked as read
     */
    async markAllAsReadOnServer(accountId, folder) {
        let connection = null;

        try {
            // Get the mail account
            const account = await MailAccount.findByPk(accountId);
            if (!account) {
                console.error('[IMAP] Account not found:', accountId);
                return 0;
            }

            const config = {
                imap: {
                    user: account.username,
                    password: account.password,
                    host: account.imapHost,
                    port: account.imapPort,
                    tls: true,
                    tlsOptions: { rejectUnauthorized: !ALLOW_SELF_SIGNED_CERTS },
                    authTimeout: 30000,
                },
            };

            console.log(`[IMAP] Connecting to ${account.imapHost} to mark all as read...`);
            connection = await createSafeImapConnection(config, account.email);

            // Open the folder
            await connection.openBox(folder);

            // Search for all unseen emails
            const searchCriteria = ['UNSEEN'];
            const fetchOptions = { bodies: ['HEADER'], markSeen: false };

            const messages = await connection.search(searchCriteria, fetchOptions);
            const count = messages.length;

            if (count === 0) {
                console.log(`[IMAP] No unread emails in ${folder}`);
                return 0;
            }

            // Get all UIDs
            const uids = messages.map(m => m.attributes.uid);

            // Mark all as seen
            for (const uid of uids) {
                await connection.addFlags(uid, ['\\Seen']);
            }

            console.log(`[IMAP] ✅ Marked ${count} emails as read in ${folder}`);
            return count;
        } catch (error) {
            console.error(`[IMAP] Error marking all as read:`, error.message);
            return 0;
        } finally {
            closeSafeImapConnection(connection);
        }
    }
}

const imapSyncService = new ImapSyncService();

// Export both the service instance and utility functions
module.exports = imapSyncService;
module.exports.closeAllImapConnections = closeAllImapConnections;
