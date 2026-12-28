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
const { identifyImapClient } = require('./imapClientIdentity');
const { MailAccount } = require('../models');
const {
    MailAccountLifecycleError,
    findOperationalAccountByPk,
    withOperationalSourceMutation,
} = require('./mailAccountLifecycleService');
const { assertSafeHost, getSafeAllowLoopback } = require('../utils/ssrfGuard');

// Configuration
const IDLE_REFRESH_INTERVAL_MS = 25 * 60 * 1000; // 25 minutes (RFC 2177: must be < 29 min)
const RECONNECT_DELAY_MS = 30 * 1000; // 30 seconds
const MAX_RECONNECT_ATTEMPTS = 5;
const IDLE_SYNC_WINDOW_MESSAGES = 20;
const ALLOW_SELF_SIGNED_CERTS = process.env.NODE_ENV !== 'production' && process.env.ALLOW_SELF_SIGNED_CERTS === 'true';

function readMailboxTotal(connection) {
    const total = Number.parseInt(String(connection?.imap?.box?.messages?.total ?? ''), 10);
    return Number.isFinite(total) && total >= 0 ? total : null;
}

function setKnownInboxTotal(state, connection) {
    const total = readMailboxTotal(connection);
    if (total !== null) state.knownInboxTotal = total;
    return total;
}

class ImapIdleService {
    constructor() {
        this.connections = new Map(); // accountId -> ConnectionState
        this.isRunning = false;
        this.imapSyncService = null; // Will be set after initialization
        this.imapConnect = imaps.connect;
        this.findOperationalAccountByPk = accountId => findOperationalAccountByPk(accountId);
        this.withOperationalSourceMutation = withOperationalSourceMutation;
    }

    /**
     * Set the IMAP sync service reference for fetching new emails
     */
    setImapSyncService(syncService) {
        this.imapSyncService = syncService;
    }

    isCurrentState(state) {
        if (!state || state.disposed === true) return false;
        return this.connections.get(state.accountId) === state;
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
            const accounts = await MailAccount.findAll({
                where: { isActive: true, removedAt: null },
            });
            if (!this.isRunning) return;
            console.log(`[IMAP IDLE] Found ${accounts.length} active accounts`);

            for (const account of accounts) {
                if (!this.isRunning) break;
                // Start each account connection in parallel, don't await
                this.startIdleForAccount(account).catch(err => {
                    console.error(`[IMAP IDLE] Failed to start IDLE for account id=${account.id}:`, err.message);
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
        if (!this.isRunning && this.connections.size === 0) return;

        console.log('[IMAP IDLE] Stopping IDLE service...');
        this.isRunning = false;

        for (const accountId of Array.from(this.connections.keys())) {
            this.removeAccount(accountId);
        }

        console.log('[IMAP IDLE] Stopped');
    }

    /**
     * Reconcile a single account after create/update
     */
    async syncAccount(account) {
        if (!this.isRunning || !account) return;

        if (!account.isActive || account.removedAt) {
            this.removeAccount(account.id);
            return;
        }

        const operationalAccount = await this.findOperationalAccountByPk(account.id, account);
        if (!operationalAccount || !operationalAccount.isActive) {
            this.removeAccount(account.id);
            return;
        }

        await this.startIdleForAccount(operationalAccount);
    }

    /**
     * Remove a single account connection after delete/disable
     */
    removeAccount(accountId) {
        const state = this.connections.get(accountId);
        if (!state) return false;

        state.disposed = true;
        this.connections.delete(accountId);
        this.cleanupConnection(state);
        return true;
    }

    /**
     * Start IDLE monitoring for a single account
     */
    async startIdleForAccount(account) {
        if (!this.isRunning) return;
        account = await this.findOperationalAccountByPk(account?.id, account);
        if (!this.isRunning) return;
        if (!account || !account.isActive) {
            if (account?.id) this.removeAccount(account.id);
            return;
        }
        const accountId = account.id;

        // Clean up existing connection if any
        if (this.connections.has(accountId)) {
            this.removeAccount(accountId);
        }

        const state = {
            accountId,
            accountEmail: account.email,
            connection: null,
            idleRefreshTimer: null,
            reconnectTimer: null,
            initialMailEventTimer: null,
            initialSyncTimer: null,
            reconnectAttempts: 0,
            isConnecting: false,
            lastActivity: Date.now(),
            initialMailEventReceived: false, // Skip first onmail event (returns total count)
            suppressNextMailEvent: false,
            knownInboxTotal: null,
            disposed: false,
            connectAttempt: null,
        };

        this.connections.set(accountId, state);

        await this.connect(account, state);
    }

    /**
     * Establish IMAP connection with IDLE support
     */
    async connect(account, state) {
        if (!this.isRunning || !this.isCurrentState(state) || state.isConnecting) return;

        state.isConnecting = true;
        const attempt = { connection: null };
        state.connectAttempt = attempt;

        try {
            await this.withOperationalSourceMutation(
                account?.id,
                async operationalAccount => {
                    if (!this.isRunning || !this.isCurrentConnectAttempt(state, attempt)) return;
                    await this.connectOperationalAccount(operationalAccount, state, attempt);
                },
                {
                    accountModel: {
                        findByPk: () => this.findOperationalAccountByPk(account?.id, account),
                    },
                },
            );
        } catch (err) {
            if (err instanceof MailAccountLifecycleError) {
                this.removeAccount(state.accountId);
                return;
            }
            console.error(`[IMAP IDLE] account id=${account.id} connection failed:`, err.message);
            this.scheduleReconnect(account, state);
        } finally {
            if (state.connectAttempt === attempt) {
                state.connectAttempt = null;
                state.isConnecting = false;
            }
        }
    }

    isCurrentConnectAttempt(state, attempt) {
        return this.isCurrentState(state) && state.connectAttempt === attempt;
    }

    closeConnection(connection) {
        if (!connection) return;
        try {
            connection.end();
        } catch {
            // Closing a stale or failed connection is best-effort.
        }
    }

    async connectOperationalAccount(account, state, attempt) {
        if (this.imapConnect === imaps.connect) {
            await assertSafeHost(account.imapHost, { allowLoopback: getSafeAllowLoopback() });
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
                keepalive: true,
            },
            // Server event handlers - this is how imap-simple provides IDLE functionality
            onmail: (numNewMail) => {
                this.handleNewMail(account, state, numNewMail);
            },
            onexpunge: (seqno) => {
                console.log(`[IMAP IDLE] account id=${account.id}: Message expunged (seqno=${seqno})`);
            },
            onupdate: (seqno) => {
                console.log(`[IMAP IDLE] account id=${account.id}: Message updated (seqno=${seqno})`);
            },
        };

        console.log(`[IMAP IDLE] Connecting account id=${account.id}`);

        const connection = await this.imapConnect(config);
        attempt.connection = connection;
        if (!this.isRunning || !this.isCurrentConnectAttempt(state, attempt)) {
            if (attempt.connection === connection) {
                attempt.connection = null;
                this.closeConnection(connection);
            }
            return;
        }

        // Attach error handler to prevent uncaught exceptions
        connection.on('error', (err) => {
            console.error(`[IMAP IDLE] account id=${account.id} connection error:`, err.message);
            if (this.isCurrentState(state) && state.connection === connection) {
                this.scheduleReconnect(account, state);
            }
        });

        // Handle connection close
        connection.on('close', (hadError) => {
            console.log(`[IMAP IDLE] account id=${account.id} connection closed (hadError=${hadError})`);
            if (this.isRunning && this.isCurrentState(state) && state.connection === connection) {
                this.scheduleReconnect(account, state);
            }
        });

        // Attach socket error handler
        if (connection.imap) {
            const socket = connection.imap._sock || connection.imap.socket;
            if (socket && typeof socket.on === 'function') {
                socket.on('error', (err) => {
                    console.warn(`[IMAP IDLE] account id=${account.id} socket error:`, err.message);
                });
            }
        }

        // Open INBOX for IDLE monitoring
        try {
            await identifyImapClient(connection, account.imapHost);
            await connection.openBox('INBOX');
        } catch (error) {
            if (attempt.connection === connection) {
                attempt.connection = null;
                this.closeConnection(connection);
            }
            throw error;
        }
        if (!this.isRunning || !this.isCurrentConnectAttempt(state, attempt)) {
            if (attempt.connection === connection) {
                attempt.connection = null;
                this.closeConnection(connection);
            }
            return;
        }
        setKnownInboxTotal(state, connection);

        attempt.connection = null;
        state.connection = connection;
        state.reconnectAttempts = 0;
        state.lastActivity = Date.now();

        console.log(`[IMAP IDLE] account id=${account.id} connected and monitoring INBOX`);

        // Mark that we've completed initial connection
        // The first onmail event returns total mailbox count, not new mail count
        // We skip it by setting this flag after a short delay
        state.initialMailEventTimer = setTimeout(() => {
            if (this.isCurrentState(state)) state.initialMailEventReceived = true;
        }, 2000);

        // Trigger an initial incremental sync after connection
        // This ensures we catch any emails that arrived while IDLE was not running
        state.initialSyncTimer = setTimeout(() => {
            if (this.imapSyncService && this.isRunning && this.isCurrentState(state)) {
                console.log(`[IMAP IDLE] account id=${account.id}: Triggering initial INBOX catch-up after connection...`);
                this.imapSyncService.enqueueSync(account, 8, {
                    incrementalOnly: true,
                    folders: ['INBOX'],
                    maxNewMessages: IDLE_SYNC_WINDOW_MESSAGES,
                    skipOverlapScan: false,
                    source: 'idle_initial',
                });
            }
        }, 5000); // Wait 5 seconds after connection before syncing

        // Schedule IDLE refresh (RFC 2177: must restart IDLE before 29 min)
        this.scheduleIdleRefresh(account, state);
    }

    /**
     * Handle new mail notification from IMAP server
     */
    async handleNewMail(account, state, numNewMail) {
        if (!this.isCurrentState(state)) return;
        const operationalAccount = await this.findOperationalAccountByPk(account?.id, account);
        if (!this.isCurrentState(state)) return;
        if (!operationalAccount || !operationalAccount.isActive) {
            this.removeAccount(state.accountId);
            return;
        }
        account = operationalAccount;
        state.lastActivity = Date.now();

        // Skip the initial onmail event that fires on connection
        // It returns the total mailbox count, not new mail count
        if (!state.initialMailEventReceived) {
            console.log(`[IMAP IDLE] account id=${account.id}: Skipping initial mail event (${numNewMail} total emails)`);
            const total = Number.parseInt(String(numNewMail ?? ''), 10);
            if (Number.isFinite(total) && total >= 0) state.knownInboxTotal = total;
            return;
        }

        const reportedCount = Number.parseInt(String(numNewMail ?? ''), 10);
        if (state.suppressNextMailEvent) {
            state.suppressNextMailEvent = false;
            const knownTotal = Number.isFinite(state.knownInboxTotal) ? state.knownInboxTotal : null;
            if (knownTotal !== null && reportedCount === knownTotal) {
                console.log(`[IMAP IDLE] account id=${account.id}: Ignoring post-refresh mailbox total event (${reportedCount})`);
                return;
            }
        }

        console.log(`[IMAP IDLE] account id=${account.id}: ${numNewMail} mail event received`);

        if (!this.imapSyncService) {
            console.warn('[IMAP IDLE] ImapSyncService not set, cannot fetch new mails');
            return;
        }

        // Use sync queue with high priority (10) for IDLE-triggered syncs
        // This ensures new mail is synced even if a scheduled sync is in progress
        // Fetch a bounded INBOX window; providers may report mailbox totals instead of exact deltas.
        const enqueued = this.imapSyncService.enqueueSync(account, 10, {
            incrementalOnly: true,
            folders: ['INBOX'],
            maxNewMessages: IDLE_SYNC_WINDOW_MESSAGES,
            skipOverlapScan: false,
            source: 'idle',
        });

        if (enqueued) {
            console.log(`[IMAP IDLE] account id=${account.id}: INBOX sync request enqueued (window=${IDLE_SYNC_WINDOW_MESSAGES})`);
        } else {
            console.log(`[IMAP IDLE] account id=${account.id}: Sync already queued or in progress; existing request updated when possible`);
        }
    }

    /**
     * Schedule IDLE refresh to keep connection alive
     */
    scheduleIdleRefresh(account, state) {
        this.clearIdleRefreshTimer(state);

        state.idleRefreshTimer = setTimeout(async () => {
            if (!this.isRunning || !this.isCurrentState(state) || !state.connection) return;
            const connection = state.connection;

            console.log(`[IMAP IDLE] account id=${account.id}: Refreshing IDLE connection...`);

            try {
                // Close and reopen the box to refresh IDLE
                await connection.closeBox(false);
                if (!this.isRunning || !this.isCurrentState(state) || state.connection !== connection) return;
                await connection.openBox('INBOX');
                if (!this.isRunning || !this.isCurrentState(state) || state.connection !== connection) return;
                setKnownInboxTotal(state, connection);
                state.suppressNextMailEvent = true;
                state.lastActivity = Date.now();
                console.log(`[IMAP IDLE] account id=${account.id}: IDLE refreshed`);

                // Schedule next refresh
                this.scheduleIdleRefresh(account, state);
            } catch (err) {
                console.error(`[IMAP IDLE] account id=${account.id}: IDLE refresh failed:`, err.message);
                this.scheduleReconnect(account, state);
            }
        }, IDLE_REFRESH_INTERVAL_MS);
    }

    /**
     * Schedule reconnection with backoff
     */
    scheduleReconnect(account, state) {
        if (!this.isCurrentState(state)) return;
        this.cleanupConnection(state);

        if (!this.isRunning || !this.isCurrentState(state)) return;

        state.reconnectAttempts++;

        if (state.reconnectAttempts > MAX_RECONNECT_ATTEMPTS) {
            console.error(`[IMAP IDLE] account id=${account.id}: Max reconnect attempts reached, giving up`);
            return;
        }

        const delay = RECONNECT_DELAY_MS * state.reconnectAttempts;
        console.log(`[IMAP IDLE] account id=${account.id}: Reconnecting in ${delay / 1000}s (attempt ${state.reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`);

        state.reconnectTimer = setTimeout(() => {
            if (this.isRunning && this.isCurrentState(state)) {
                this.connect(account, state).catch(err => {
                    console.error(`[IMAP IDLE] account id=${account.id}: Reconnect failed:`, err.message);
                });
            }
        }, delay);
    }

    /**
     * Clean up connection and timers
     */
    cleanupConnection(state) {
        this.clearIdleRefreshTimer(state);
        this.clearReconnectTimer(state);
        this.clearInitialTimers(state);

        const connection = state.connection;
        const pendingConnection = state.connectAttempt?.connection;
        state.connection = null;
        if (state.connectAttempt) state.connectAttempt.connection = null;
        state.isConnecting = false;
        this.closeConnection(connection);
        if (pendingConnection && pendingConnection !== connection) {
            this.closeConnection(pendingConnection);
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
     * Clear reconnect timer
     */
    clearReconnectTimer(state) {
        if (state.reconnectTimer) {
            clearTimeout(state.reconnectTimer);
            state.reconnectTimer = null;
        }
    }

    /**
     * Clear initial connection timers
     */
    clearInitialTimers(state) {
        if (state.initialMailEventTimer) {
            clearTimeout(state.initialMailEventTimer);
            state.initialMailEventTimer = null;
        }

        if (state.initialSyncTimer) {
            clearTimeout(state.initialSyncTimer);
            state.initialSyncTimer = null;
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
module.exports._internal = {
    IDLE_SYNC_WINDOW_MESSAGES,
    readMailboxTotal,
    setKnownInboxTotal,
};
