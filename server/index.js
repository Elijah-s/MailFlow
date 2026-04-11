// ============================================
// Global Exception Handlers (must be first)
// ============================================
// Prevent process crashes from unhandled exceptions/rejections
// This is a safety net - errors should still be caught at their source
process.on('uncaughtException', (err, origin) => {
    console.error(`[Process] ⚠️ Uncaught Exception (${origin}):`, err.message || err);
    console.error(err.stack);
    // Do not exit - allow the process to continue
});

process.on('unhandledRejection', (reason, promise) => {
    console.error('[Process] ⚠️ Unhandled Rejection at:', promise);
    console.error('Reason:', reason instanceof Error ? reason.message : reason);
    if (reason instanceof Error && reason.stack) {
        console.error(reason.stack);
    }
    // Do not exit - allow the process to continue
});

require('dotenv').config();
const express = require('express');
const http = require('http');
const cors = require('cors');
const cron = require('node-cron');
const { initDatabase, sequelize, TranslationCache } = require('./models');
const { Op } = require('sequelize');
const apiRoutes = require('./routes/api');
const aiRoutes = require('./routes/ai');
const syncRoutes = require('./routes/sync');
const uploadRoutes = require('./routes/upload');
const authRoutes = require('./routes/auth');
const usersRoutes = require('./routes/users');
const ticketsRoutes = require('./routes/tickets');
const analyticsRoutes = require('./routes/analytics');
const externalRoutes = require('./routes/external');
const tokenUsageRoutes = require('./routes/tokenUsage');
const imapSyncService = require('./services/imapSync');
const imapIdleService = require('./services/imapIdleService');
const translationPreloader = require('./services/translationPreloader');
const translationService = require('./services/translationService');
const translationJobs = require('./services/translationJobs');
const { attachUploadWebsocket } = require('./ws/uploadWs');

const DISABLE_SCHEDULED_TASKS = process.env.DISABLE_SCHEDULED_TASKS === 'true';

// Initialize translation service with ai module exports
// This allows translationPreloader and other services to use translation functions directly
translationService.initTranslationService(aiRoutes);
if (DISABLE_SCHEDULED_TASKS) {
    console.warn('[Server] DISABLE_SCHEDULED_TASKS=true, skipping background job workers and cron schedules');
} else {
    translationJobs.recoverStuckJobs().catch(err => console.error('[TranslationJob] Recover failed:', err?.message || err));
    translationJobs.start();
}

const app = express();
const PORT = process.env.PORT || 3001;

// ============================================
// CORS Configuration
// ============================================
const allowedOrigins = process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(',').map(s => s.trim())
    : ['http://localhost:5173', 'http://localhost:3000'];

app.use(cors({
    origin: (origin, callback) => {
        // Allow requests with no origin (like mobile apps or curl requests)
        if (!origin || allowedOrigins.includes(origin)) {
            callback(null, true);
        } else if (process.env.NODE_ENV !== 'production') {
            // In development, allow all origins but log a warning
            console.warn(`[CORS] Allowing non-listed origin in dev mode: ${origin}`);
            callback(null, true);
        } else {
            callback(new Error('CORS not allowed'));
        }
    },
    credentials: true
}));

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Initialize Database
initDatabase();

// ============================================
// Health Check Endpoint (Enhanced)
// ============================================
app.get('/api/health', async (req, res) => {
    try {
        await sequelize.authenticate();
        res.json({
            status: 'ok',
            service: 'mailflow-backend',
            database: 'connected',
            uptime: Math.floor(process.uptime()),
            timestamp: new Date().toISOString(),
            environment: process.env.NODE_ENV || 'development'
        });
    } catch (error) {
        res.status(503).json({
            status: 'error',
            service: 'mailflow-backend',
            database: 'disconnected',
            error: error.message,
            timestamp: new Date().toISOString()
        });
    }
});

// Routes
app.use('/api/auth', authRoutes);
app.use('/api/users', usersRoutes);
app.use('/api', ticketsRoutes);
app.use('/api', apiRoutes);
app.use('/api', aiRoutes);
app.use('/api', syncRoutes);
app.use('/api', uploadRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use('/api/token-usage', tokenUsageRoutes);
app.use('/api', externalRoutes);

// Error handling middleware (must be last)
const errorHandler = require('./middleware/errorHandler');
app.use(errorHandler);

// ============================================
// Cron Jobs
// ============================================

// IMAP IDLE service for real-time email notifications
// Falls back to polling every 30 minutes as a safety net
if (!DISABLE_SCHEDULED_TASKS) {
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
            console.log('[Cron] [1/2] Running fallback IMAP sync...');
            await imapSyncService.syncAllAccounts();
            console.log(`[Cron] [1/2] Fallback IMAP sync completed in ${Date.now() - startTime}ms`);
        } catch (err) {
            console.error('[Cron] [1/2] IMAP sync error:', err.message || err);
        }

        // Task 2: Translation Preloader (runs independently, even if sync failed)
        try {
            console.log('[Cron] [2/2] Running translation preloader...');
            const translationStart = Date.now();
            await translationPreloader.processAllAccounts();
            console.log(`[Cron] [2/2] Translation preloader completed in ${Date.now() - translationStart}ms`);
        } catch (err) {
            console.error('[Cron] [2/2] Translation preloader error:', err.message || err);
        }

        console.log(`[Cron] ========== All tasks completed in ${Date.now() - startTime}ms ==========`);
    });
    console.log('[Cron] Fallback IMAP sync + translation preloader scheduled: every 30 minutes');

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
}

// ============================================
// Start Server with Graceful Shutdown
// ============================================
const httpServer = http.createServer(app);
attachUploadWebsocket(httpServer);

const server = httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`[Server] Running on http://0.0.0.0:${PORT}`);
    console.log(`[Server] Environment: ${process.env.NODE_ENV || 'development'}`);
    console.log('[Server] IMAP sync service initialized');
});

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

    server.close(() => {
        console.log('[Server] HTTP server closed');

        sequelize.close().then(() => {
            console.log('[Server] Database connection closed');
            process.exit(0);
        }).catch(err => {
            console.error('[Server] Error closing database:', err);
            process.exit(1);
        });
    });

    // Force close after 10 seconds
    setTimeout(() => {
        console.error('[Server] Forced shutdown after timeout');
        process.exit(1);
    }, 10000);
};

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
