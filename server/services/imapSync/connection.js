'use strict';

const imaps = require('imap-simple');
const {
    identifyImapClient,
} = require('../imapClientIdentity');
const { assertSafeHost, getSafeAllowLoopback } = require('../../utils/ssrfGuard');

const activeConnections = new Set();

async function createSafeImapConnection(config, label) {
    if (config?.imap?.host) {
        await assertSafeHost(config.imap.host, { allowLoopback: getSafeAllowLoopback() });
    }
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
                } catch {
                    // Ignore cleanup errors
                }
            };
            socket.on('error', socketErrorHandler);
            conn._socketErrorHandler = socketErrorHandler;
            conn._socket = socket;
        }
    }

    try {
        await identifyImapClient(conn, config.imap.host);
    } catch (error) {
        conn.imap.destroy();
        throw error;
    }

    // Track this connection
    activeConnections.add(conn);

    return conn;
}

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
            } catch {
                // Ignore if socket is already destroyed
            }
            conn._socketErrorHandler = null;
        }

        // Force destroy socket before closing to prevent lingering timeouts
        if (conn._socket && conn._socket.destroyed !== true) {
            try {
                conn._socket.destroy();
            } catch {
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

function closeAllImapConnections() {
    console.log(`[IMAP] Closing ${activeConnections.size} active connections...`);
    for (const conn of activeConnections) {
        closeSafeImapConnection(conn);
    }
    activeConnections.clear();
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

module.exports = {
    createSafeImapConnection,
    closeSafeImapConnection,
    closeAllImapConnections,
    withTimeout,
    isFatalImapError,
};
