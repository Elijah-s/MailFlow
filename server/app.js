if (!process.env.MAIL_TEST_ROOT) require('dotenv').config();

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
const replyFaqRoutes = require('./routes/replyFaqs');
const personnelAuthorizationRoutes = require('./routes/personnelAuthorization');
const errorHandler = require('./middleware/errorHandler');
const securityHeaders = require('./middleware/securityHeaders');
const { getExpressTrustProxy } = require('./utils/requestIp');
const {
    authorizedRoute,
    authorizedFallback,
    mountAuthorizedRouter,
    useInfrastructure,
} = require('./authorization/routeRegistry');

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
    app.disable('x-powered-by');
    const runtimeState = options.runtimeState || createRuntimeState();
    const db = options.sequelize || defaultSequelize;



    app.set('trust proxy', getExpressTrustProxy());

    const allowedOrigins = process.env.ALLOWED_ORIGINS
        ? process.env.ALLOWED_ORIGINS.split(',').map(s => s.trim())
        : ['http://localhost:5173', 'http://localhost:3000'];

    useInfrastructure(app, 'app.runtime-metrics', 'Measure registered requests without request data.', require('./services/runtimeMetrics').observeRequest);
    useInfrastructure(app, 'app.security-headers', 'Security headers are non-terminal response hardening.', securityHeaders);

    useInfrastructure(app, 'app.cors', 'CORS is non-terminal request admission infrastructure.', cors({
        origin: (origin, callback) => {
            if (!origin || allowedOrigins.includes(origin)) {
                callback(null, true);
            } else if (process.env.NODE_ENV !== 'production') {
                console.warn(`[CORS] Allowing non-listed origin in dev mode: ${origin}`);
                callback(null, true);
            } else {
                const err = new Error('CORS not allowed');
                err.status = 403;
                err.code = 'CORS_NOT_ALLOWED';
                callback(err);
            }
        },
        credentials: true,
    }));

    useInfrastructure(app, 'app.json-parser', 'JSON body parsing is non-terminal request infrastructure.', express.json({ limit: '10mb' }));
    useInfrastructure(app, 'app.urlencoded-parser', 'URL-encoded body parsing is non-terminal request infrastructure.', express.urlencoded({ extended: true, limit: '10mb' }));

    authorizedRoute(app, 'get', '/api/health', 'runtime.health', async (req, res) => {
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

    authorizedRoute(app, 'get', '/api/ready', 'runtime.ready', async (req, res) => {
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

    mountAuthorizedRouter(app, '/api/auth', 'auth', authRoutes);
    mountAuthorizedRouter(app, '/api', 'personnel-authorization', personnelAuthorizationRoutes);
    mountAuthorizedRouter(app, '/api/users', 'users', usersRoutes);
    mountAuthorizedRouter(app, '/api', 'tickets', ticketsRoutes);
    mountAuthorizedRouter(app, '/api', 'api', apiRoutes);
    mountAuthorizedRouter(app, '/api', 'ai', aiRoutes);
    mountAuthorizedRouter(app, '/api', 'reply-faq', replyFaqRoutes);
    mountAuthorizedRouter(app, '/api', 'sync', syncRoutes);
    mountAuthorizedRouter(app, '/api', 'upload', uploadRoutes);
    mountAuthorizedRouter(app, '/api/analytics', 'analytics', analyticsRoutes);
    mountAuthorizedRouter(app, '/api/reply-audit', 'reply-audit', replyAuditRoutes);
    mountAuthorizedRouter(app, '/api', 'quality-review', qualityReviewRoutes);
    mountAuthorizedRouter(app, '/api/token-usage', 'token-usage', tokenUsageRoutes);
    mountAuthorizedRouter(app, '/api', 'external', externalRoutes);
    if (process.env.BOT_NOTIFICATION_ENABLED === 'true') {
        mountAuthorizedRouter(app, '/api/bot-notification', 'bot-notification', require('./routes/botNotification'));
    }
    if (process.env.KNOWLEDGE_ENABLED === 'true') {
        mountAuthorizedRouter(app, '/api/knowledge-admin', 'knowledge-admin', require('./routes/knowledgeAdmin').createKnowledgeAdminRouter());
        mountAuthorizedRouter(app, '/api/knowledge-qa', 'knowledge-qa', require('./routes/knowledgeQa').createKnowledgeQaRouter());
        if (process.env.AI_REPLY_SUGGESTIONS_ENABLED === 'true') {
            mountAuthorizedRouter(app, '/api', 'ai-reply', require('./routes/aiReply').createAiReplyRouter());
        }
    }

    authorizedFallback(app, 'not-found', 'http.not-found', (req, res) => {
        res.status(404).json({
            error: 'Not Found',
            code: 'HTTP_NOT_FOUND',
            requestId: req.id || null,
        });
    });

    authorizedFallback(app, 'error', 'http.error', errorHandler);

    return app;
}

module.exports = {
    createApp,
    createRuntimeState,
    serializeError,
};
