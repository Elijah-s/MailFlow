// ============================================
// Global Exception Handlers (must be first)
// ============================================
const { installSafeConsole } = require('./utils/safeConsole');
installSafeConsole();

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

if (!process.env.MAIL_TEST_ROOT) require('dotenv').config();
const http = require('http');
const cron = require('node-cron');
const {
    initDatabase,
    sequelize,
    sourceMutationSequelize,
    notificationLockSequelize,
    TranslationCache,
} = require('./models');
const { Op } = require('sequelize');
const {claim} = require('./services/workerOwnership');
const {start}=require('./services/backgroundCommands');
const imapSyncService = require('./services/imapSync');
const imapIdleService = require('./services/imapIdleService');
const translationPreloader = require('./services/translationPreloader');
const threadSummaryPreloader = require('./services/threadSummaryPreloader');
const translationJobs = require('./services/translationJobs');
const botNotificationWorker = require('./services/botNotification/worker');
const botNotificationAnalysisWorker = require('./services/botNotification/analysisWorker');
const botNotificationDeliveryWorker = require('./services/botNotification/deliveryWorker');
const replySuggestionWorker = require('./services/replySuggestions/worker');
const replyShadowJudge = require('./services/replySuggestions/shadowJudge');
const { runDataRetentionCleanup } = require('./services/dataRetention');
const { acquireRuntimeDatabaseLease } = require('./services/databaseMaintenanceLock');
const { attachUploadWebsocket } = require('./ws/uploadWs');
const {
    normalizeProcessRole,
    shouldRunHttpServer,
    shouldRunBackgroundTasks,
} = require('./services/processRole');

const DISABLE_SCHEDULED_TASKS = process.env.DISABLE_SCHEDULED_TASKS === 'true';
const PORT = process.env.PORT || 3001;
const PROCESS_ROLE = normalizeProcessRole();
process.env.PROCESS_ROLE = PROCESS_ROLE;
const httpEnabled = shouldRunHttpServer(PROCESS_ROLE);
const application = httpEnabled ? require('./app') : null;
const runtimeState = application ? application.createRuntimeState() : {ready:false};
const serializeError = error => ({name:error.name, message:error.message});
let owner;
let server = null;
let runtimeDatabaseLease = null;
let shutdownStarted = false;
const scheduledTasks = [];

function failClosedOnRuntimeLeaseLoss(error) {
    runtimeState.ready = false;
    runtimeState.lastBootstrapError = serializeError(error);
    console.error('[Server] Runtime database lease lost; exiting to block concurrent maintenance');
    process.exit(1);
}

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

    require('./services/translationService').ensureTranslationProviderConfigured();
    translationJobs.recoverStuckJobs().catch(err => console.error('[TranslationJob] Recover failed:', err?.message || err));
    translationJobs.start();
    if (process.env.BOT_NOTIFICATION_ENABLED === 'true') {
        const notificationDeps = { sequelize, lockSequelize: notificationLockSequelize };
        botNotificationWorker.start({ deps: notificationDeps });
        botNotificationAnalysisWorker.start({ deps: notificationDeps });
        botNotificationDeliveryWorker.start({ deps: notificationDeps });
    }
    if (process.env.KNOWLEDGE_ENABLED === 'true' && process.env.AI_REPLY_SUGGESTIONS_ENABLED === 'true') {
        replySuggestionWorker.start();
        replyShadowJudge.start();
    }
    imapSyncService.startAttachmentCleanupWorker();

    // Initialize IMAP IDLE service
    imapIdleService.setImapSyncService(imapSyncService);
    imapIdleService.start().catch(err => {
        console.error('[IMAP IDLE] Failed to start:', err.message || err);
    });
    console.log('[IMAP IDLE] Real-time email monitoring enabled');

    scheduledTasks.push(require('./services/backgroundSchedules').scheduleBackground({
        cron,
        sync: () => imapSyncService.syncAllAccounts(),
        translation: () => translationPreloader.processAllAccounts(),
        summary: () => threadSummaryPreloader.processAllAccounts(),
    }));

    // Translation cache cleanup (daily at 3am Asia/Shanghai)
    scheduledTasks.push(cron.schedule('0 3 * * *', async () => {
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
    }, { timezone: 'Asia/Shanghai' }));
    console.log('[Cron] Translation cache cleanup scheduled: daily at 3am (Asia/Shanghai)');

    // Bounded data retention cleanup (daily at 3:30am Asia/Shanghai)
    scheduledTasks.push(cron.schedule('30 3 * * *', async () => {
        try {
            const summary = await runDataRetentionCleanup();
            if (summary.skippedDueToLock) {
                console.warn('[Cron] Data retention cleanup skipped: advisory lock held by another worker');
            } else if (summary.totalDeleted > 0 || summary.errors.length > 0) {
                console.log('[Cron] Data retention cleanup completed:', summary);
            }
        } catch (err) {
            console.error('[Cron] Data retention cleanup error:', err?.message || err);
        }
    }, { timezone: 'Asia/Shanghai' }));
    console.log('[Cron] Data retention cleanup scheduled: daily at 3:30am (Asia/Shanghai)');
    const knowledgeGapTask = require('./services/knowledgeGap').scheduleKnowledgeGaps({ cron });
    if (knowledgeGapTask) scheduledTasks.push(knowledgeGapTask);

    return {
        enabled: true,
        startedAt: new Date().toISOString(),
        reason: null,
    };
}

// ============================================
// Start Server with Graceful Shutdown
// ============================================
let knowledgeSweepTimer = null;

async function bootstrapRuntime() {
    runtimeDatabaseLease = await acquireRuntimeDatabaseLease(sourceMutationSequelize, {
        onLost: failClosedOnRuntimeLeaseLoss,
    });
    try {
        const background = shouldRunBackgroundTasks(PROCESS_ROLE) && !DISABLE_SCHEDULED_TASKS;
        if (background) owner = await claim(sourceMutationSequelize, sequelize, failClosedOnRuntimeLeaseLoss);
        await initDatabase({readOnly: PROCESS_ROLE==='web'});
        if (background && process.env.KNOWLEDGE_ENABLED === 'true') {
            knowledgeSweepTimer = await require('./services/knowledgeAdmin/publishService').startInterruptedSweep(
                require('./services/knowledgeAdmin').getKnowledgeAdminServices().publisher);
        }
        runtimeState.backgroundTasks = startBackgroundTasks();
        if (owner) {
            scheduledTasks.push(await start(owner.epoch));
            await owner.start(async () => ({sync:await imapSyncService.getSyncStatus(),idle:imapIdleService.getStatus()}));
        }
        runtimeState.ready = true;
        runtimeState.bootstrappedAt = new Date().toISOString();
        runtimeState.lastBootstrapError = null;
    } catch (error) {
        await runtimeDatabaseLease.release();
        runtimeDatabaseLease = null;
        throw error;
    }
}

async function startServer() {
    try {
        await bootstrapRuntime();
        require('./services/runtimeMetrics').startProcessMetrics();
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

    const httpServer = http.createServer(application.createApp({runtimeState}));
    attachUploadWebsocket(httpServer);
    server = httpServer.listen(PORT, process.env.MAIL_TEST_ROOT ? '127.0.0.1' : '0.0.0.0', () => {
        console.log(`[Server] Running on http://0.0.0.0:${PORT}`);
        console.log(`[Server] Environment: ${process.env.NODE_ENV || 'development'}`);
        console.log(`[Server] Process role: ${PROCESS_ROLE}`);
        console.log('[Server] Runtime bootstrap completed');
    });
}

startServer();

// Graceful shutdown handling
const gracefulShutdown = (signal) => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    imapSyncService.stopping = true;
    runtimeState.ready = false;
    setTimeout(() => process.exit(1), 10000).unref();
    console.log(`\n[Server] ${signal} received, shutting down gracefully...`);

    const drains = [];
    for (const task of scheduledTasks.splice(0)) {
        try {
            task.stop();
            if (task.drain) drains.push(task.drain());
        } catch (err) {
            console.error('[Cron] Stop error:', err.message || err);
        }
    }

    let translationStop;
    try {
        translationStop = translationJobs.stop();
    } catch (err) {
        console.error('[TranslationJob] Stop error:', err.message || err);
    }

    const notificationShutdown = Promise.all([
        botNotificationWorker, botNotificationAnalysisWorker, botNotificationDeliveryWorker,
        replySuggestionWorker, replyShadowJudge,
    ].map(async worker => worker.stop()));
    clearTimeout(knowledgeSweepTimer);
    notificationShutdown.catch(err => {
        console.error('[BotNotification] Stop error:', err?.code || err?.message);
    });

    try {
        imapIdleService.stop();
    } catch (err) {
        console.error('[IMAP IDLE] Stop error:', err.message || err);
    }

    try {
        imapSyncService.stopAttachmentCleanupWorker();
        imapSyncService.closeAllImapConnections();
    } catch (err) {
        console.error('[IMAP Attachment Staging] Stop error:', err.message || err);
    }

    const closeDatabaseAndExit = () => {
        (async () => {
            await Promise.all([notificationShutdown, translationStop, ...drains]);
            await imapSyncService._stateWrites;
            await owner?.stop();
            await require('./models').outboundSendLockSequelize.close();
            await notificationLockSequelize.close();
            await sequelize.close();
            console.log('[Server] Database connections closed');
            // Keep the runtime lease checked out until process death. Releasing it
            // earlier would let maintenance start while queued JS work can still run.
            process.exit(0);
        })().catch(err => {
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


};

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
// nodemon trigger 1766593343
