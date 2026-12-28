'use strict';

const {
    BODY_FETCH_BASE_DELAY_MS,
    BODY_FETCH_MAX_DELAY_MS,
    BODY_FETCH_SWEEP_LIMIT,
    BODY_FETCH_SWEEP_MIN_AGE_MS,
    BODY_FETCH_PERMANENT_SKIP_TTL_MS,
    BODY_FETCH_SKIP_CONFIRM_DELAY_MS,
    BODY_FETCH_SKIP_CONFIRM_WINDOW_MS,
    isEffectivelyEmptyBody,
    isPermanentBodyFetchError,
    isImmediateBodyBackfillSkipError,
    isNonSkippableTerminalBodyFetchError,
    BODY_FETCH_MAX_ATTEMPTS,
    BODY_FETCH_CONCURRENCY,
} = require('./shared.js');
const {
    defaultBodyBackfillSkipStore,
} = require('./bodyBackfillSkipStore.js');
const {
    Email,
    sequelize,
} = require('../../models');
const {
    buildOperationalEmailWhere,
    findOperationalEmailByPk,
} = require('../mailAccountLifecycleService');
const {
    Op,
} = require('sequelize');

function _getBodyBackfillSkipStore() {
        return this.bodyBackfillSkipStore || defaultBodyBackfillSkipStore;
    }

function _getBodyBackfillSkipConfig() {
        const ttlMs = Number.isFinite(this.bodyBackfillSkipTtlMs)
            ? this.bodyBackfillSkipTtlMs
            : BODY_FETCH_PERMANENT_SKIP_TTL_MS;
        const confirmDelayMs = Number.isFinite(this.bodyBackfillSkipConfirmDelayMs)
            ? this.bodyBackfillSkipConfirmDelayMs
            : BODY_FETCH_SKIP_CONFIRM_DELAY_MS;
        const confirmWindowMs = Number.isFinite(this.bodyBackfillSkipConfirmWindowMs)
            ? this.bodyBackfillSkipConfirmWindowMs
            : BODY_FETCH_SKIP_CONFIRM_WINDOW_MS;
        return { ttlMs, confirmDelayMs, confirmWindowMs };
    }

async function _recordBodyBackfillSkip(email, err) {
        if (!email || !isPermanentBodyFetchError(err)) return null;
        const { ttlMs, confirmDelayMs, confirmWindowMs } = this._getBodyBackfillSkipConfig();
        if (!Number.isFinite(ttlMs) || ttlMs <= 0) return null;
        try {
            const store = this._getBodyBackfillSkipStore();
            if (!store || typeof store.recordFailure !== 'function') return null;
            return await store.recordFailure({
                sequelize,
                emailId: email.id,
                accountId: email.accountId,
                folder: email.folder,
                imapUid: email.imapUid ?? null,
                mailboxFingerprint: err?.sourceGeneration?.mailboxFingerprint ?? null,
                uidValidity: err?.sourceGeneration?.uidValidity ?? null,
                claimSnapshot: err?.claimSnapshot,
                code: err.code,
                immediateSkip: isImmediateBodyBackfillSkipError(err),
                currentTime: Date.now(),
                confirmDelayMs,
                confirmWindowMs,
                skipTtlMs: ttlMs,
            });
        } catch (storeErr) {
            console.warn(
                `[Body Backfill] Failed to persist skip marker for emailId=${email.id}:`,
                storeErr?.message || storeErr,
            );
            return null;
        }
    }

async function _clearBodyBackfillSkip(emailId) {
        const { ttlMs } = this._getBodyBackfillSkipConfig();
        if (!Number.isFinite(ttlMs) || ttlMs <= 0) return false;
        try {
            const store = this._getBodyBackfillSkipStore();
            if (!store || typeof store.clearSkipped !== 'function') return false;
            return await store.clearSkipped({
                sequelize,
                emailId,
                ttlMs,
            });
        } catch (storeErr) {
            console.warn(
                `[Body Backfill] Failed to clear skip marker for emailId=${emailId}:`,
                storeErr?.message || storeErr,
            );
            return false;
        }
    }

async function _clearBodyBackfillSkipsForAccount(accountId) {
        const { ttlMs } = this._getBodyBackfillSkipConfig();
        if (!Number.isFinite(ttlMs) || ttlMs <= 0) return false;
        try {
            const store = this._getBodyBackfillSkipStore();
            if (!store || typeof store.clearSkippedForAccount !== 'function') return false;
            return await store.clearSkippedForAccount({
                sequelize,
                accountId,
                ttlMs,
            });
        } catch (storeErr) {
            console.warn(
                `[Body Backfill] Failed to clear skip markers for accountId=${accountId}:`,
                storeErr?.message || storeErr,
            );
            return false;
        }
    }

async function _clearBodyBackfillSkipsForFolder(accountId, folder) {
        const { ttlMs } = this._getBodyBackfillSkipConfig();
        if (!Number.isFinite(ttlMs) || ttlMs <= 0) return false;
        try {
            const store = this._getBodyBackfillSkipStore();
            if (!store || typeof store.clearSkippedForFolder !== 'function') return false;
            return await store.clearSkippedForFolder({
                sequelize,
                accountId,
                folder,
                ttlMs,
            });
        } catch (storeErr) {
            console.warn(
                `[Body Backfill] Failed to clear skip markers for accountId=${accountId} folder=${folder}:`,
                storeErr?.message || storeErr,
            );
            return false;
        }
    }

function _clearBodyFetchTimer() {
        if (!this._bodyFetchTimer) return;
        clearTimeout(this._bodyFetchTimer);
        this._bodyFetchTimer = null;
    }

function _scheduleBodyFetchWorker(delayMs = 0) {
        const ms = Math.max(0, Number.parseInt(String(delayMs || 0), 10) || 0);
        this._clearBodyFetchTimer();
        this._bodyFetchTimer = setTimeout(() => {
            this._bodyFetchTimer = null;
            this._processBodyFetchQueue().catch((err) => {
                console.error('[Body Backfill] Worker error:', err?.message || err);
            });
        }, ms);
    }

function _computeBackoffMs(attempt) {
        const n = Math.max(1, Number.parseInt(String(attempt || 1), 10) || 1);
        const jitter = Math.floor(Math.random() * 5000);
        const backoff = BODY_FETCH_BASE_DELAY_MS * Math.pow(2, n - 1);
        return Math.min(BODY_FETCH_MAX_DELAY_MS, backoff + jitter);
    }

function _isRetryableBodyFetchError(err) {
        if (!err) return true;
        if (isPermanentBodyFetchError(err) || isNonSkippableTerminalBodyFetchError(err)) return false;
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

function queueBodyFetch(emailId, options = {}) {
        const id = Number.parseInt(String(emailId || ''), 10);
        if (!Number.isFinite(id) || id <= 0) return false;

        const existing = this._bodyFetchQueue.get(id);
        if (existing) {
            // Keep earliest nextAt, but refresh reason/source for debugging.
            existing.reason = existing.reason || options.reason || 'unknown';
            existing.source = existing.source || options.source || 'unknown';
            existing.updatedAt = Date.now();
            if (!existing.accountId && options.accountId) {
                existing.accountId = Number(options.accountId);
            }
            if (existing.nextAt > Date.now()) {
                this._scheduleBodyFetchWorker(Math.min(1000, existing.nextAt - Date.now()));
            } else {
                this._scheduleBodyFetchWorker(0);
            }
            return false;
        }

        this._bodyFetchQueue.set(id, {
            emailId: id,
            accountId: options.accountId ? Number(options.accountId) : null,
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

async function enqueueMissingBodies(options = {}) {
        if (this._missingBodySweepInProgress) return { skipped: true, reason: 'sweep_in_progress' };
        this._missingBodySweepInProgress = true;

        try {
            const limit = Number.isFinite(options.limit) ? options.limit : BODY_FETCH_SWEEP_LIMIT;
            const minAgeMs = Number.isFinite(options.minAgeMs) ? options.minAgeMs : BODY_FETCH_SWEEP_MIN_AGE_MS;
            const cutoff = new Date(Date.now() - Math.max(0, minAgeMs));
            const { ttlMs } = this._getBodyBackfillSkipConfig();
            const store = this._getBodyBackfillSkipStore();
            const sqlExcludeCondition = ttlMs > 0 && store && typeof store.buildSqlExcludeCondition === 'function'
                ? store.buildSqlExcludeCondition({ sequelize, ttlMs })
                : null;

            const andConditions = [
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
            ];
            if (sqlExcludeCondition) {
                andConditions.push(sqlExcludeCondition);
            }

            // Find emails with missing or effectively empty bodies
            // This includes completely empty bodies AND minimal HTML like <p></p>
            const missing = await Email.findAll({
                attributes: ['id', 'imapUid', 'accountId', 'folder', 'receivedAt', 'body', 'htmlBody'],
                where: buildOperationalEmailWhere({
                    [Op.and]: andConditions,
                }),
                order: [['receivedAt', 'DESC']],
                limit: Math.max(1, Math.min(500, Number.parseInt(String(limit || 0), 10) || BODY_FETCH_SWEEP_LIMIT)),
            });

            // Filter further using isEffectivelyEmptyBody for accurate detection
            let effectivelyEmpty = missing.filter(row => isEffectivelyEmptyBody(row.body, row.htmlBody));
            if (!sqlExcludeCondition && ttlMs > 0 && store && typeof store.filterExcludedEmails === 'function') {
                effectivelyEmpty = await store.filterExcludedEmails({
                    sequelize,
                    emails: effectivelyEmpty,
                    currentTime: Date.now(),
                    ttlMs,
                });
            }

            let queued = 0;
            for (const row of effectivelyEmpty) {
                if (this.queueBodyFetch(row.id, {
                    accountId: row.accountId,
                    reason: 'missing_body_sweep',
                    source: 'cron',
                })) queued++;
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

async function _runBodyFetchJob(job) {
        const emailId = job.emailId;
        const startedAt = Date.now();

        if (this.syncInProgress) {
            job.inProgress = false;
            job.nextAt = Date.now() + 30000;
            this._bodyFetchActive = Math.max(0, this._bodyFetchActive - 1);
            this._scheduleBodyFetchWorker(30000);
            return;
        }

        let email = null;
        try {
            email = await findOperationalEmailByPk(emailId);
            if (!email) {
                this._bodyFetchQueue.delete(emailId);
                return;
            }

            const hasBody = Boolean(String(email.body || '').trim());
            const hasHtmlBody = Boolean(String(email.htmlBody || '').trim());
            // Use isEffectivelyEmptyBody to also catch minimal HTML like <p></p>
            if ((hasBody || hasHtmlBody) && !isEffectivelyEmptyBody(email.body, email.htmlBody)) {
                await this._clearBodyBackfillSkip(emailId);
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
                let skipRecord = null;
                if (email && isPermanentBodyFetchError(err)) {
                    skipRecord = await this._recordBodyBackfillSkip(email, err);
                }
                const metaParts = [
                    `retryable=${retryable}`,
                    err?.code ? `code=${err.code}` : null,
                    skipRecord?.state ? `skipState=${skipRecord.state}` : null,
                    skipRecord?.strikes ? `strikes=${skipRecord.strikes}` : null,
                    skipRecord?.state === 'skipped' && skipRecord.expiresAt ? `skipUntil=${skipRecord.expiresAt}` : null,
                    skipRecord?.state === 'pending_confirm' && skipRecord.retryAfter ? `retryAfter=${skipRecord.retryAfter}` : null,
                ].filter(Boolean).join(', ');
                console.warn(
                    `[Body Backfill] ❌ Giving up emailId=${emailId} after ${job.attempts} attempts (${metaParts}): ${job.lastError}`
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

async function _processBodyFetchQueue() {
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

module.exports = {
    _getBodyBackfillSkipStore,
    _getBodyBackfillSkipConfig,
    _recordBodyBackfillSkip,
    _clearBodyBackfillSkip,
    _clearBodyBackfillSkipsForAccount,
    _clearBodyBackfillSkipsForFolder,
    _clearBodyFetchTimer,
    _scheduleBodyFetchWorker,
    _computeBackoffMs,
    _isRetryableBodyFetchError,
    queueBodyFetch,
    enqueueMissingBodies,
    _runBodyFetchJob,
    _processBodyFetchQueue,
};
