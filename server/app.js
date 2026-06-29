require('dotenv').config();

const express = require('express');
const cors = require('cors');
const { sequelize: defaultSequelize } = require('./models');
const apiRoutes = require('./routes/api');
const aiRoutes = require('./routes/ai');
const syncRoutes = require('./routes/sync');
const uploadRoutes = require('./routes/upload');
const authRoutes = require('./routes/auth');
const usersRoutes = require('./routes/users');
const ticketsRoutes = require('./routes/tickets');
const analyticsRoutes = require('./routes/analytics');
const replyAuditRoutes = require('./routes/replyAudit');
const qualityReviewRoutes = require('./routes/qualityReview');
const externalRoutes = require('./routes/external');
const tokenUsageRoutes = require('./routes/tokenUsage');
const draftReplyRoutes = require('./routes/draftReply');
const autoReplyV3Routes = require('./routes/autoReplyV3');
const autoReplyLegacyDisabledRoutes = require('./routes/autoReplyLegacyDisabled');
const replyFaqRoutes = require('./routes/replyFaqs');
const errorHandler = require('./middleware/errorHandler');

function createRuntimeState() {
    return {
        ready: false,
        bootstrappedAt: null,
        lastBootstrapError: null,
        backgroundTasks: {
            enabled: false,
            startedAt: null,
            reason: null,
        },
    };
}

function serializeError(error) {
    if (!error) return null;
    return {
        name: error.name || 'Error',
        message: error.message || String(error),
    };
}

function createApp(options = {}) {
    const app = express();
    const runtimeState = options.runtimeState || createRuntimeState();
    const db = options.sequelize || defaultSequelize;

    const allowedOrigins = process.env.ALLOWED_ORIGINS
        ? process.env.ALLOWED_ORIGINS.split(',').map(s => s.trim())
        : ['http://localhost:5173', 'http://localhost:3000'];

    app.use(cors({
        origin: (origin, callback) => {
            if (!origin || allowedOrigins.includes(origin)) {
                callback(null, true);
            } else if (process.env.NODE_ENV !== 'production') {
                console.warn(`[CORS] Allowing non-listed origin in dev mode: ${origin}`);
                callback(null, true);
            } else {
                callback(new Error('CORS not allowed'));
            }
        },
        credentials: true,
    }));

    app.use(express.json({ limit: '50mb' }));
    app.use(express.urlencoded({ extended: true, limit: '50mb' }));

    app.get('/api/health', async (req, res) => {
        try {
            await db.authenticate();
            res.json({
                status: 'ok',
                service: 'mailflow-backend',
                database: 'connected',
                ready: runtimeState.ready,
                uptime: Math.floor(process.uptime()),
                timestamp: new Date().toISOString(),
                environment: process.env.NODE_ENV || 'development',
            });
        } catch (error) {
            res.status(503).json({
                status: 'error',
                service: 'mailflow-backend',
                database: 'disconnected',
                ready: false,
                error: error.message,
                timestamp: new Date().toISOString(),
            });
        }
    });

    app.get('/api/ready', async (req, res) => {
        if (!runtimeState.ready) {
            return res.status(503).json({
                status: 'not_ready',
                ready: false,
                error: runtimeState.lastBootstrapError,
                backgroundTasks: runtimeState.backgroundTasks,
                timestamp: new Date().toISOString(),
            });
        }

        try {
            await db.authenticate();
            return res.json({
                status: 'ready',
                ready: true,
                bootstrappedAt: runtimeState.bootstrappedAt,
                backgroundTasks: runtimeState.backgroundTasks,
                timestamp: new Date().toISOString(),
            });
        } catch (error) {
            return res.status(503).json({
                status: 'not_ready',
                ready: false,
                database: 'disconnected',
                error: serializeError(error),
                timestamp: new Date().toISOString(),
            });
        }
    });

    app.use('/api/auth', authRoutes);
    app.use('/api/users', usersRoutes);
    app.use('/api', ticketsRoutes);
    app.use('/api', apiRoutes);
    app.use('/api', aiRoutes);
    app.use('/api', draftReplyRoutes);
    app.use('/api', autoReplyV3Routes);
    app.use('/api', autoReplyLegacyDisabledRoutes);
    app.use('/api', replyFaqRoutes);
    app.use('/api', syncRoutes);
    app.use('/api', uploadRoutes);
    app.use('/api/analytics', analyticsRoutes);
    app.use('/api/reply-audit', replyAuditRoutes);
    app.use('/api', qualityReviewRoutes);
    app.use('/api/token-usage', tokenUsageRoutes);
    app.use('/api', externalRoutes);

    app.use(errorHandler);

    return app;
}

module.exports = {
    createApp,
    createRuntimeState,
    serializeError,
};
