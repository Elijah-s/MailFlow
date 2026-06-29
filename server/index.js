// ============================================
// Global Exception Handlers (must be first)
// ============================================
const EXIT_ON_FATAL_PROCESS_ERROR = process.env.NODE_ENV === 'production';

process.on('uncaughtException', (err, origin) => {
    console.error(`[Process] ⚠️ Uncaught Exception (${origin}):`, err.message || err);
    console.error(err.stack);
    if (EXIT_ON_FATAL_PROCESS_ERROR) {
        process.exit(1);
    }
});

process.on('unhandledRejection', (reason, promise) => {
    console.error('[Process] ⚠️ Unhandled Rejection at:', promise);
    console.error('Reason:', reason instanceof Error ? reason.message : reason);
    if (reason instanceof Error && reason.stack) {
        console.error(reason.stack);
    }
    if (EXIT_ON_FATAL_PROCESS_ERROR) {
        process.exit(1);
    }
});

require('dotenv').config();
const http = require('http');
const cron = require('node-cron');
const { initDatabase, sequelize, TranslationCache } = require('./models');
const { Op } = require('sequelize');
const { createApp, createRuntimeState, serializeError } = require('./app');
const imapSyncService = require('./services/imapSync');
const imapIdleService = require('./services/imapIdleService');
const translationPreloader = require('./services/translationPreloader');
const threadSummaryPreloader = require('./services/threadSummaryPreloader');
const translationJobs = require('./services/translationJobs');
const { attachUploadWebsocket } = require('./ws/uploadWs');
const {
    normalizeProcessRole,
    shouldRunHttpServer,
    shouldRunBackgroundTasks,
} = require('./services/processRole');

const DISABLE_SCHEDULED_TASKS = process.env.DISABLE_SCHEDULED_TASKS === 'true';
const PORT = process.env.PORT || 3001;
const PROCESS_ROLE = normalizeProcessRole();
const runtimeState = createRuntimeState();
const app = createApp({ runtimeState });
let server = null;

function startBackgroundTasks() {
    if (!shouldRunBackgroundTasks(PROCESS_ROLE)) {
        console.warn(`[Server] PROCESS_ROLE=${PROCESS_ROLE}, skipping background job workers and cron schedules`);
        return {
            enabled: false,
            startedAt: null,
            reason: `PROCESS_ROLE=${PROCESS_ROLE}`,
        };
    }

    if (DISABLE_SCHEDULED_TASKS) {
        console.warn('[Server] DISABLE_SCHEDULED_TASKS=true, skipping background job workers and cron schedules');
        return {
            enabled: false,
            startedAt: null,
            reason: 'DISABLE_SCHEDULED_TASKS=true',
        };
    }

    translationJobs.recoverStuckJobs().catch(err => console.error('[TranslationJob] Recover failed:', err?.message || err));
    translationJobs.start();

    // Initialize IMAP IDLE service
    imapIdleService.setImapSyncService(imapSyncService);
    imapIdleService.start().catch(err => {
        console.error('[IMAP IDLE] Failed to start:', err.message || err);
    });
    console.log('[IMAP IDLE] Real-time email monitoring enabled');

    // Fallback sync every 30 minutes (reduced from 5 min since IDLE handles new mail)
    cron.schedule('*/30 * * * *', async () => {
        const startTime = Date.now();
        console.log('[Cron] ========== Starting scheduled tasks (fallback) ==========');

        // Task 1: IMAP Sync (fallback for any missed emails)
        try {
            console.log('[Cron] [1/3] Running fallback IMAP sync...');
            await imapSyncService.syncAllAccounts();
            console.log(`[Cron] [1/3] Fallback IMAP sync completed in ${Date.now() - startTime}ms`);
        } catch (err) {
            console.error('[Cron] [1/3] IMAP sync error:', err.message || err);
        }

        // Task 2: Translation Preloader (runs independently, even if sync failed)
        try {
            console.log('[Cron] [2/3] Running translation preloader...');
            const translationStart = Date.now();
            await translationPreloader.processAllAccounts();
            console.log(`[Cron] [2/3] Translation preloader completed in ${Date.now() - translationStart}ms`);
        } catch (err) {
            console.error('[Cron] [2/3] Translation preloader error:', err.message || err);
        }

        // Task 3: Thread Summary Preloader (cache warmer; bounded by service config)
        try {
            console.log('[Cron] [3/3] Running thread summary preloader...');
            const summaryStart = Date.now();
            await threadSummaryPreloader.processAllAccounts();
            console.log(`[Cron] [3/3] Thread summary preloader completed in ${Date.now() - summaryStart}ms`);
        } catch (err) {
            console.error('[Cron] [3/3] Thread summary preloader error:', err.message || err);
        }

        console.log(`[Cron] ========== All tasks completed in ${Date.now() - startTime}ms ==========`);
    });
    console.log('[Cron] Fallback IMAP sync + translation + thread summary preload scheduled: every 30 minutes');

    // Translation cache cleanup (daily at 3am)
    cron.schedule('0 3 * * *', async () => {
        try {
            const deleted = await TranslationCache.destroy({
                where: { expiresAt: { [Op.lt]: new Date() } }
            });
            if (deleted > 0) {
                console.log(`[Cron] Cleaned ${deleted} expired translation cache entries`);
            }
        } catch (err) {
            console.error('[Cron] Translation cache cleanup error:', err);
        }
    });
    console.log('[Cron] Translation cache cleanup scheduled: daily at 3am');

    return {
        enabled: true,
        startedAt: new Date().toISOString(),
        reason: null,
    };
}

// ============================================
// Start Server with Graceful Shutdown
// ============================================
async function bootstrapRuntime() {
    await initDatabase();
    runtimeState.backgroundTasks = startBackgroundTasks();
    runtimeState.ready = true;
    runtimeState.bootstrappedAt = new Date().toISOString();
    runtimeState.lastBootstrapError = null;
}

async function startServer() {
    try {
        await bootstrapRuntime();
    } catch (err) {
        runtimeState.ready = false;
        runtimeState.lastBootstrapError = serializeError(err);
        console.error('[Server] Runtime bootstrap failed:', err.message || err);
        process.exit(1);
    }

    if (!shouldRunHttpServer(PROCESS_ROLE)) {
        console.log(`[Server] PROCESS_ROLE=${PROCESS_ROLE}, runtime ready without public HTTP listener`);
        return;
    }

    const httpServer = http.createServer(app);
    attachUploadWebsocket(httpServer);

    server = httpServer.listen(PORT, '0.0.0.0', () => {
        console.log(`[Server] Running on http://0.0.0.0:${PORT}`);
        console.log(`[Server] Environment: ${process.env.NODE_ENV || 'development'}`);
        console.log(`[Server] Process role: ${PROCESS_ROLE}`);
        console.log('[Server] Runtime bootstrap completed');
    });
}

startServer();

// Graceful shutdown handling
const gracefulShutdown = (signal) => {
    console.log(`\n[Server] ${signal} received, shutting down gracefully...`);

    try {
        translationJobs.stop();
    } catch (err) {
        console.error('[TranslationJob] Stop error:', err.message || err);
    }

    try {
        imapIdleService.stop();
    } catch (err) {
        console.error('[IMAP IDLE] Stop error:', err.message || err);
    }

    const closeDatabaseAndExit = () => {
        sequelize.close().then(() => {
            console.log('[Server] Database connection closed');
            process.exit(0);
        }).catch(err => {
            console.error('[Server] Error closing database:', err);
            process.exit(1);
        });
    };

    if (!server) {
        closeDatabaseAndExit();
        return;
    }

    server.close(() => {
        console.log('[Server] HTTP server closed');
        closeDatabaseAndExit();
    });

    // Force close after 10 seconds
    setTimeout(() => {
        console.error('[Server] Forced shutdown after timeout');
        process.exit(1);
    }, 10000);
};

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
// nodemon trigger 1766593343
