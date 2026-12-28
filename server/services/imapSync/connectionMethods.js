'use strict';

const {
    IMAP_ATTACHMENT_CLEANUP_INTERVAL_MS,
    UPLOADS_DIR,
    IMAP_REALTIME_SYNC_SCHEDULER_ENABLED,
    requireOperationalSourceAccount,
    ALLOW_SELF_SIGNED_CERTS,
} = require('./shared.js');
const {
    acquireAdvisorySharedLock,
} = require('../dbLocks');
const {
    getMailAccountSourceMutationLockName,
} = require('../mailAccountLifecycleService');
const {
    createSafeImapConnection,
    closeSafeImapConnection,
} = require('./connection.js');
const {
    normalizeFolderUidMetadata,
} = require('./folderState.js');

function startAttachmentCleanupWorker() {
        if (this._attachmentCleanupTimer) return;
        const run = () => {
            this.retryStaleAttachmentCleanup().catch(error => {
                console.error('[IMAP Attachment Staging] Cleanup worker failed:', error?.message || error);
            });
        };
        setImmediate(run);
        this._attachmentCleanupTimer = setInterval(run, IMAP_ATTACHMENT_CLEANUP_INTERVAL_MS);
        this._attachmentCleanupTimer.unref?.();
    }

function stopAttachmentCleanupWorker() {
        if (!this._attachmentCleanupTimer) return;
        clearInterval(this._attachmentCleanupTimer);
        this._attachmentCleanupTimer = null;
    }

async function retryStaleAttachmentCleanup() {
        if (this._attachmentCleanupInProgress) return { skipped: true, reason: 'already_running' };
        this._attachmentCleanupInProgress = true;
        try {
            const result = await this.attachmentStaging.cleanupStaleManifests({
                manifestDir: this.attachmentManifestDir,
                uploadsDir: UPLOADS_DIR,
                isReferenced: storedPath => this.isAttachmentPathReferenced(storedPath),
                acquireCleanupLock: manifestId => this.acquireAttachmentCleanupLock(manifestId),
            });
            if (result.scanned > 0 || result.failed > 0) {
                console.log('[IMAP Attachment Staging] Cleanup result:', result);
            }
            return result;
        } finally {
            this._attachmentCleanupInProgress = false;
        }
    }

function removeAccount(accountId) {
        const numericId = Number(accountId);
        this._syncQueue.delete(numericId);
        this._syncQueue.delete(String(accountId));
        this._maintenanceRealtimeYieldCounts.delete(String(accountId));

        const prefix = `${accountId}:`;
        for (const key of this._realtimeQueue.keys()) {
            if (key.startsWith(prefix)) this._realtimeQueue.delete(key);
        }
        for (const [emailId, job] of this._bodyFetchQueue.entries()) {
            if (Number(job.accountId) === numericId) {
                this._bodyFetchQueue.delete(emailId);
            }
        }
        try {
            Promise.resolve(this._clearBodyBackfillSkipsForAccount?.(numericId)).catch((err) => {
                console.warn(`[Body Backfill] Failed to clear skip markers for accountId=${numericId}:`, err?.message || err);
            });
        } catch (err) {
            console.warn(`[Body Backfill] Failed to clear skip markers for accountId=${numericId}:`, err?.message || err);
        }
    }

async function getSyncStatus() {
        const state = await this.loadSyncState();
        return {
            inProgress: this.syncInProgress,
            realtimeSchedulerEnabled: IMAP_REALTIME_SYNC_SCHEDULER_ENABLED,
            queues: {
                maintenance: this._syncQueue.size,
                realtime: this._realtimeQueue.size,
                processingMaintenance: this._processingQueue,
                processingRealtime: this._processingRealtimeQueue,
            },
            locks: {
                folders: Array.from(this._folderLocks),
                accountFetchCounts: Object.fromEntries(this._accountFetchCounts.entries()),
            },
            state,
        };
    }

/**
 * Mark email as read on IMAP server
 * @param {Object} email - Email record from database
 * @returns {Promise<boolean>} - Success status
 */
async function markAsReadOnServer(email) {
        return this.updateEmailFlags(email, true);
    }

/**
 * Mark email as unread on IMAP server
 * @param {Object} email - Email record from database
 * @returns {Promise<boolean>} - Success status
 */
async function markAsUnreadOnServer(email) {
        return this.updateEmailFlags(email, false);
    }

/**
 * Update email flags on IMAP server (read/unread)
 * @param {Object} email - Email record from database
 * @param {boolean} isRead - Whether to mark as read (true) or unread (false)
 * @returns {Promise<boolean>} - Success status
 */
async function updateEmailFlags(email, isRead) {
        let connection = null;
        let sourceMutationLock = null;

        try {
            sourceMutationLock = await acquireAdvisorySharedLock(
                this.sourceMutationSequelize,
                getMailAccountSourceMutationLockName(email.accountId),
            );
            // Get the mail account
            const account = await requireOperationalSourceAccount(email.accountId);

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
                console.log(`[IMAP] Email id=${email.id} not found on server`);
                return false;
            }

            const uid = messages[0].attributes.uid;

            // Update the \Seen flag
            if (isRead) {
                await connection.addFlags(uid, ['\\Seen']);
                console.log(`[IMAP] Marked email id=${email.id} as read on server`);
            } else {
                await connection.delFlags(uid, ['\\Seen']);
                console.log(`[IMAP] Marked email id=${email.id} as unread on server`);
            }

            return true;
        } catch (error) {
            console.error(`[IMAP] Error updating flags:`, error.message);
            return false;
        } finally {
            closeSafeImapConnection(connection);
            await sourceMutationLock?.release();
        }
    }

/**
 * Move email to another folder on IMAP server
 * @param {Object} email - Email record from database
 * @param {string} targetFolder - Target folder name
 * @returns {Promise<boolean>} - Success status
 */
async function moveEmailOnServer(email, targetFolder) {
        let connection = null;
        let sourceMutationLock = null;

        try {
            sourceMutationLock = await acquireAdvisorySharedLock(
                this.sourceMutationSequelize,
                getMailAccountSourceMutationLockName(email.accountId),
            );
            // Get the mail account
            const account = await requireOperationalSourceAccount(email.accountId);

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
            const boxInfo = await connection.openBox(sourceFolder);

            // Resolve the UID only for the generation that the folder currently reports.
            // A stored UID from another UIDVALIDITY/mailbox generation may now point at a different message.
            const uidMetadata = normalizeFolderUidMetadata(boxInfo, account);
            const uid = await this.resolveSourceUidForEmail(email, {
                account,
                folder: sourceFolder,
                uidMetadata,
                connection,
            });
            if (!uid) {
                throw new Error(
                    `未在文件夹 ${sourceFolder} 找到邮件 id=${email.id}（Message-ID=${email.messageId || '无'}）`
                );
            }
            console.log(`[IMAP] Using UID ${uid} for email id=${email.id}`);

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

            console.log(`[IMAP] Moved email id=${email.id} from ${sourceFolder} to ${targetFolder}`);
            return true;
        } catch (error) {
            console.error(`[IMAP] Error moving email:`, error.message);
            throw error;
        } finally {
            closeSafeImapConnection(connection);
            await sourceMutationLock?.release();
        }
    }

/**
 * Mark all emails in a folder as read on IMAP server
 * @param {number} accountId - Account ID
 * @param {string} folder - Folder name
 * @returns {Promise<number>} - Number of emails marked as read
 */
async function markAllAsReadOnServer(accountId, folder) {
        let connection = null;
        let sourceMutationLock = null;

        try {
            sourceMutationLock = await acquireAdvisorySharedLock(
                this.sourceMutationSequelize,
                getMailAccountSourceMutationLockName(accountId),
            );
            // Get the mail account
            const account = await requireOperationalSourceAccount(accountId);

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
            await sourceMutationLock?.release();
        }
    }

module.exports = {
    startAttachmentCleanupWorker,
    stopAttachmentCleanupWorker,
    retryStaleAttachmentCleanup,
    removeAccount,
    getSyncStatus,
    markAsReadOnServer,
    markAsUnreadOnServer,
    updateEmailFlags,
    moveEmailOnServer,
    markAllAsReadOnServer,
};
