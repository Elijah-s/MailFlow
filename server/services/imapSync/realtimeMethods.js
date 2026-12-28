'use strict';

const {
    IMAP_REALTIME_SYNC_SCHEDULER_ENABLED,
    REALTIME_INBOX_SOURCES,
    IMAP_MAINTENANCE_REALTIME_YIELD_LIMIT,
    IMAP_REALTIME_RETRY_DELAY_MS,
} = require('./shared.js');
const {
    mergeSyncOptions,
} = require('./folderState.js');

function _isRealtimeInboxRequest(priority, options = {}) {
        if (!IMAP_REALTIME_SYNC_SCHEDULER_ENABLED) return false;
        const folders = Array.isArray(options.folders) ? options.folders : [];
        const inboxOnly = folders.length === 1 && this._normalizeFolderName(folders[0]).toUpperCase() === 'INBOX';
        if (!inboxOnly) return false;
        return priority >= 10 || REALTIME_INBOX_SOURCES.has(options.source);
    }

function _hasRealtimeWorkForAccount(accountId) {
        const accountKey = `${accountId}:`;
        for (const key of this._realtimeQueue.keys()) {
            if (key.startsWith(accountKey)) return true;
        }
        return this._isFolderLocked(accountId, 'INBOX');
    }

function _shouldYieldMaintenanceForRealtime(accountId) {
        if (!this._hasRealtimeWorkForAccount(accountId)) {
            this._maintenanceRealtimeYieldCounts.delete(String(accountId));
            return false;
        }

        const key = String(accountId);
        const current = this._maintenanceRealtimeYieldCounts.get(key) || 0;
        const limit = this.clamp(IMAP_MAINTENANCE_REALTIME_YIELD_LIMIT, 0, 100);
        if (current >= limit) {
            return false;
        }

        this._maintenanceRealtimeYieldCounts.set(key, current + 1);
        return true;
    }

function _recordMaintenanceAttempt(accountId) {
        this._maintenanceRealtimeYieldCounts.delete(String(accountId));
    }

function _scheduleRealtimeWorker(delayMs = 0) {
        if (this._realtimeRetryTimer) {
            clearTimeout(this._realtimeRetryTimer);
            this._realtimeRetryTimer = null;
        }

        const run = () => {
            this._realtimeRetryTimer = null;
            this._processRealtimeQueue().catch(err => {
                console.error('[IMAP Realtime Queue] Worker error:', err?.message || err);
            });
        };

        if (delayMs > 0) {
            this._realtimeRetryTimer = setTimeout(run, delayMs);
        } else {
            setImmediate(run);
        }
    }

function enqueueRealtimeSync(account, priority = 10, options = {}) {
        const folder = this._normalizeFolderName(options.folders?.[0] || 'INBOX');
        const key = `${account.id}:${folder}`;
        const existing = this._realtimeQueue.get(key);
        const job = existing
            ? {
                ...existing,
                priority: Math.max(existing.priority, priority),
                options: mergeSyncOptions(existing.options, options),
                updatedAt: Date.now(),
            }
            : {
                account,
                folder,
                priority,
                options,
                enqueuedAt: Date.now(),
                updatedAt: Date.now(),
            };

        this._realtimeQueue.set(key, job);
        console.log(`[IMAP Realtime Queue] Enqueued account id=${account.id} folder=${folder} queue=${this._realtimeQueue.size}`);

        if (!this._processingRealtimeQueue) {
            this._scheduleRealtimeWorker();
        }

        return !existing;
    }

async function _processRealtimeQueue() {
        if (this._processingRealtimeQueue) return;
        if (this._realtimeQueue.size === 0) return;

        this._processingRealtimeQueue = true;
        let blockedInDrain = false;
        const blockedKeys = new Set();

        try {
            while (this._realtimeQueue.size > 0) {
                const entries = Array.from(this._realtimeQueue.entries())
                    .sort((a, b) => {
                        const priorityDiff = b[1].priority - a[1].priority;
                        if (priorityDiff !== 0) return priorityDiff;
                        return a[1].enqueuedAt - b[1].enqueuedAt;
                    });

                // A blocked job stays queued for a later drain, but must not be selected again
                // ahead of other ready accounts in this drain.
                const next = entries.find(([entryKey]) => !blockedKeys.has(entryKey));
                if (!next) break;

                const [key, job] = next;
                this._realtimeQueue.delete(key);

                const result = await this.syncFolder(job.account, job.folder, 'realtime', job.options);
                if (result?.skipped && ['account_fetch_slot_busy', 'folder_lock_busy'].includes(result.reason)) {
                    const now = Date.now();
                    const queued = this._realtimeQueue.get(key);
                    if (queued) {
                        // Work for this account/folder may have arrived while the source lock was awaited.
                        // Keep the newer job and merge the older bounds into it; never overwrite it.
                        this._realtimeQueue.set(key, {
                            ...queued,
                            priority: Math.max(Number(queued.priority) || 0, Number(job.priority) || 0),
                            options: mergeSyncOptions(job.options, queued.options),
                            updatedAt: now,
                        });
                    } else {
                        this._realtimeQueue.set(key, { ...job, enqueuedAt: now, updatedAt: now });
                    }
                    blockedKeys.add(key);
                    blockedInDrain = true;
                    continue;
                }
                blockedKeys.delete(key);
            }
        } finally {
            this._processingRealtimeQueue = false;
            if (this._realtimeQueue.size > 0) {
                this._scheduleRealtimeWorker(blockedInDrain ? IMAP_REALTIME_RETRY_DELAY_MS : 0);
            } else if (this._syncQueue.size > 0 && !this._processingQueue && !this.syncInProgress) {
                setImmediate(() => this._processQueue());
            }
        }
    }

module.exports = {
    _isRealtimeInboxRequest,
    _hasRealtimeWorkForAccount,
    _shouldYieldMaintenanceForRealtime,
    _recordMaintenanceAttempt,
    _scheduleRealtimeWorker,
    enqueueRealtimeSync,
    _processRealtimeQueue,
};
