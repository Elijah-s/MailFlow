/**
 * IMAP IDLE Service
 * 
 * Maintains persistent IMAP connections with IDLE support for real-time email notifications.
 * Instead of polling every 5 minutes, this service listens for server push notifications
 * when new emails arrive.
 * 
 * Features:
 * - Long-lived connections per account
 * - Automatic reconnection on disconnect
 * - IDLE refresh every 25 minutes (RFC 2177 recommends < 29 min)
 * - Graceful degradation to polling on IDLE failure
 */

const imaps = require('imap-simple');
const { MailAccount } = require('../models');

// Configuration
const IDLE_REFRESH_INTERVAL_MS = 25 * 60 * 1000; // 25 minutes (RFC 2177: must be < 29 min)
const RECONNECT_DELAY_MS = 30 * 1000; // 30 seconds
const MAX_RECONNECT_ATTEMPTS = 5;
const ALLOW_SELF_SIGNED_CERTS = process.env.ALLOW_SELF_SIGNED_CERTS !== 'false';

class ImapIdleService {
    constructor() {
        this.connections = new Map(); // accountId -> ConnectionState
        this.isRunning = false;
        this.imapSyncService = null; // Will be set after initialization
    }

    /**
     * Set the IMAP sync service reference for fetching new emails
     */
    setImapSyncService(syncService) {
        this.imapSyncService = syncService;
    }

    /**
     * Start IDLE monitoring for all active accounts
     */
    async start() {
        if (this.isRunning) {
            console.log('[IMAP IDLE] Already running');
            return;
        }

        this.isRunning = true;
        console.log('[IMAP IDLE] Starting IDLE service...');

        try {
            const accounts = await MailAccount.findAll({ where: { isActive: true } });
            console.log(`[IMAP IDLE] Found ${accounts.length} active accounts`);

            for (const account of accounts) {
                // Start each account connection in parallel, don't await
                this.startIdleForAccount(account).catch(err => {
                    console.error(`[IMAP IDLE] Failed to start IDLE for ${account.email}:`, err.message);
                });
            }
        } catch (err) {
            console.error('[IMAP IDLE] Failed to start service:', err.message);
        }
    }

    /**
     * Stop all IDLE connections
     */
    async stop() {
        if (!this.isRunning) return;

        console.log('[IMAP IDLE] Stopping IDLE service...');
        this.isRunning = false;

        for (const [accountId, state] of this.connections) {
            this.cleanupConnection(state);
        }
        this.connections.clear();

        console.log('[IMAP IDLE] Stopped');
    }

    /**
     * Start IDLE monitoring for a single account
     */
    async startIdleForAccount(account) {
        const accountId = account.id;

        // Clean up existing connection if any
        if (this.connections.has(accountId)) {
            this.cleanupConnection(this.connections.get(accountId));
        }

        const state = {
            accountId,
            accountEmail: account.email,
            connection: null,
            idleRefreshTimer: null,
            reconnectAttempts: 0,
            isConnecting: false,
            lastActivity: Date.now(),
            initialMailEventReceived: false, // Skip first onmail event (returns total count)
        };

        this.connections.set(accountId, state);

        await this.connect(account, state);
    }

    /**
     * Establish IMAP connection with IDLE support
     */
    async connect(account, state) {
        if (!this.isRunning || state.isConnecting) return;

        state.isConnecting = true;

        const config = {
            imap: {
                user: account.username,
                password: account.password,
                host: account.imapHost,
                port: account.imapPort,
                tls: true,
                tlsOptions: { rejectUnauthorized: !ALLOW_SELF_SIGNED_CERTS },
                authTimeout: 30000,
                keepalive: true,
            },
            // Server event handlers - this is how imap-simple provides IDLE functionality
            onmail: (numNewMail) => {
                this.handleNewMail(account, state, numNewMail);
            },
            onexpunge: (seqno) => {
                console.log(`[IMAP IDLE] ${account.email}: Message expunged (seqno=${seqno})`);
            },
            onupdate: (seqno, info) => {
                console.log(`[IMAP IDLE] ${account.email}: Message updated (seqno=${seqno})`);
            },
        };

        try {
            console.log(`[IMAP IDLE] Connecting to ${account.imapHost} for ${account.email}...`);

            const connection = await imaps.connect(config);

            // Attach error handler to prevent uncaught exceptions
            connection.on('error', (err) => {
                console.error(`[IMAP IDLE] ${account.email} connection error:`, err.message);
                this.scheduleReconnect(account, state);
            });

            // Handle connection close
            connection.on('close', (hadError) => {
                console.log(`[IMAP IDLE] ${account.email} connection closed (hadError=${hadError})`);
                if (this.isRunning) {
                    this.scheduleReconnect(account, state);
                }
            });

            // Attach socket error handler
            if (connection.imap) {
                const socket = connection.imap._sock || connection.imap.socket;
                if (socket && typeof socket.on === 'function') {
                    socket.on('error', (err) => {
                        console.warn(`[IMAP IDLE] ${account.email} socket error:`, err.message);
                    });
                }
            }

            // Open INBOX for IDLE monitoring
            await connection.openBox('INBOX');

            state.connection = connection;
            state.isConnecting = false;
            state.reconnectAttempts = 0;
            state.lastActivity = Date.now();

            console.log(`[IMAP IDLE] ✅ ${account.email} connected and monitoring INBOX`);

            // Mark that we've completed initial connection
            // The first onmail event returns total mailbox count, not new mail count
            // We skip it by setting this flag after a short delay
            setTimeout(() => {
                state.initialMailEventReceived = true;
            }, 2000);

            // Trigger an initial incremental sync after connection
            // This ensures we catch any emails that arrived while IDLE was not running
            setTimeout(() => {
                if (this.imapSyncService && this.isRunning) {
                    console.log(`[IMAP IDLE] ${account.email}: Triggering initial sync after connection...`);
                    this.imapSyncService.enqueueSync(account, 5, {
                        incrementalOnly: false, // Allow full incremental scan with overlap
                        skipOverlapScan: false,
                    });
                }
            }, 5000); // Wait 5 seconds after connection before syncing

            // Schedule IDLE refresh (RFC 2177: must restart IDLE before 29 min)
            this.scheduleIdleRefresh(account, state);

        } catch (err) {
            state.isConnecting = false;
            console.error(`[IMAP IDLE] ${account.email} connection failed:`, err.message);
            this.scheduleReconnect(account, state);
        }
    }

    /**
     * Handle new mail notification from IMAP server
     */
    async handleNewMail(account, state, numNewMail) {
        state.lastActivity = Date.now();

        // Skip the initial onmail event that fires on connection
        // It returns the total mailbox count, not new mail count
        if (!state.initialMailEventReceived) {
            console.log(`[IMAP IDLE] ${account.email}: Skipping initial mail event (${numNewMail} total emails)`);
            return;
        }

        console.log(`[IMAP IDLE] 📬 ${account.email}: ${numNewMail} new mail(s) arrived`);

        if (!this.imapSyncService) {
            console.warn('[IMAP IDLE] ImapSyncService not set, cannot fetch new mails');
            return;
        }

        // Use sync queue with high priority (10) for IDLE-triggered syncs
        // This ensures new mail is synced even if a scheduled sync is in progress
        // Skip overlap scan to avoid timeout - IDLE already notified us of new mail
        const enqueued = this.imapSyncService.enqueueSync(account, 10, {
            incrementalOnly: true,
            maxNewMessages: numNewMail, // Only fetch the new mails notified by IDLE
            skipOverlapScan: true, // Skip overlap scan to avoid timeout on slow IMAP servers
        });

        if (enqueued) {
            console.log(`[IMAP IDLE] ✓ ${account.email}: Sync request enqueued (${numNewMail} new mails, skip overlap)`);
        } else {
            console.log(`[IMAP IDLE] ${account.email}: Sync already queued or in progress`);
        }
    }

    /**
     * Schedule IDLE refresh to keep connection alive
     */
    scheduleIdleRefresh(account, state) {
        this.clearIdleRefreshTimer(state);

        state.idleRefreshTimer = setTimeout(async () => {
            if (!this.isRunning || !state.connection) return;

            console.log(`[IMAP IDLE] ${account.email}: Refreshing IDLE connection...`);

            try {
                // Close and reopen the box to refresh IDLE
                await state.connection.closeBox(false);
                await state.connection.openBox('INBOX');
                state.lastActivity = Date.now();
                console.log(`[IMAP IDLE] ${account.email}: IDLE refreshed`);

                // Schedule next refresh
                this.scheduleIdleRefresh(account, state);
            } catch (err) {
                console.error(`[IMAP IDLE] ${account.email}: IDLE refresh failed:`, err.message);
                this.scheduleReconnect(account, state);
            }
        }, IDLE_REFRESH_INTERVAL_MS);
    }

    /**
     * Schedule reconnection with backoff
     */
    scheduleReconnect(account, state) {
        this.cleanupConnection(state);

        if (!this.isRunning) return;

        state.reconnectAttempts++;

        if (state.reconnectAttempts > MAX_RECONNECT_ATTEMPTS) {
            console.error(`[IMAP IDLE] ${account.email}: Max reconnect attempts reached, giving up`);
            return;
        }

        const delay = RECONNECT_DELAY_MS * state.reconnectAttempts;
        console.log(`[IMAP IDLE] ${account.email}: Reconnecting in ${delay / 1000}s (attempt ${state.reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`);

        setTimeout(() => {
            if (this.isRunning) {
                this.connect(account, state).catch(err => {
                    console.error(`[IMAP IDLE] ${account.email}: Reconnect failed:`, err.message);
                });
            }
        }, delay);
    }

    /**
     * Clean up connection and timers
     */
    cleanupConnection(state) {
        this.clearIdleRefreshTimer(state);

        if (state.connection) {
            try {
                state.connection.end();
            } catch (err) {
                // Ignore close errors
            }
            state.connection = null;
        }
    }

    /**
     * Clear IDLE refresh timer
     */
    clearIdleRefreshTimer(state) {
        if (state.idleRefreshTimer) {
            clearTimeout(state.idleRefreshTimer);
            state.idleRefreshTimer = null;
        }
    }

    /**
     * Get status of all connections
     */
    getStatus() {
        const status = {
            isRunning: this.isRunning,
            connections: [],
        };

        for (const [accountId, state] of this.connections) {
            status.connections.push({
                accountId,
                email: state.accountEmail,
                connected: !!state.connection,
                isConnecting: state.isConnecting,
                reconnectAttempts: state.reconnectAttempts,
                lastActivity: state.lastActivity,
            });
        }

        return status;
    }
}

// Singleton instance
const imapIdleService = new ImapIdleService();

module.exports = imapIdleService;
