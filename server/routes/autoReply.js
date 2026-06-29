const express = require('express');
const { authMiddleware } = require('../middleware/auth');
const { hasPermission, requirePermission, PERMISSIONS } = require('../middleware/permissions');
const {
    config: autoReplyConfig,
    policy: autoReplyPolicy,
    knowledge: autoReplyKnowledge,
    embedding: autoReplyEmbedding,
    retriever: autoReplyRetriever,
    queue: autoReplyQueue,
    engine: autoReplyEngine,
} = require('../services/autoReply');
const autoReplyV3Config = require('../services/autoReplyV3/config');

const router = express.Router();
const viewPermission = requirePermission(PERMISSIONS.AUTO_REPLY_VIEW);
const managePermission = requirePermission(PERMISSIONS.AUTO_REPLY_MANAGE);

function serializeConfig(req) {
    const config = autoReplyConfig.loadConfig();
    return {
        ...config,
        status: autoReplyConfig.getStatus(config),
        permissions: {
            canManage: hasPermission(req.user, PERMISSIONS.AUTO_REPLY_MANAGE),
            canPublishKnowledge: hasPermission(req.user, PERMISSIONS.AUTO_REPLY_KNOWLEDGE_PUBLISH),
            canUseKillSwitch: hasPermission(req.user, PERMISSIONS.AUTO_REPLY_KILL_SWITCH),
        },
    };
}

router.get(
    '/auto-reply/config',
    authMiddleware,
    viewPermission,
    (req, res) => {
        res.json(serializeConfig(req));
    }
);

router.put(
    '/auto-reply/config',
    authMiddleware,
    managePermission,
    (req, res) => {
        const current = autoReplyConfig.loadConfig();
        const next = { ...req.body };

        // Kill switch is a separate permissioned action; ignore accidental writes here.
        next.killSwitch = current.killSwitch;

        res.json({
            ...autoReplyConfig.saveConfig(next),
            status: autoReplyConfig.getStatus(),
            permissions: {
                canManage: hasPermission(req.user, PERMISSIONS.AUTO_REPLY_MANAGE),
                canPublishKnowledge: hasPermission(req.user, PERMISSIONS.AUTO_REPLY_KNOWLEDGE_PUBLISH),
                canUseKillSwitch: hasPermission(req.user, PERMISSIONS.AUTO_REPLY_KILL_SWITCH),
            },
        });
    }
);

router.post(
    '/auto-reply/kill-switch',
    authMiddleware,
    requirePermission(PERMISSIONS.AUTO_REPLY_KILL_SWITCH),
    (req, res) => {
        const enabled = req.body?.enabled === true;
        const saved = autoReplyConfig.saveConfig({ killSwitch: enabled });
        res.json({ killSwitch: saved.killSwitch, status: autoReplyConfig.getStatus(saved) });
    }
);

router.get(
    '/auto-reply/account-policies',
    authMiddleware,
    viewPermission,
    async (req, res, next) => {
        try {
            res.json({ items: await autoReplyPolicy.listAccountPolicies() });
        } catch (error) {
            next(error);
        }
    }
);

router.put(
    '/auto-reply/account-policies/:accountId',
    authMiddleware,
    managePermission,
    async (req, res, next) => {
        try {
            const accountId = Number(req.params.accountId);
            if (!Number.isInteger(accountId)) {
                return res.status(400).json({ error: '无效的邮箱账号 ID' });
            }
            const policy = await autoReplyPolicy.upsertAccountPolicy(accountId, req.body, req.user?.id);
            res.json({ policy });
        } catch (error) {
            if (error.status) return res.status(error.status).json({ error: error.message });
            next(error);
        }
    }
);

router.get(
    '/auto-reply/knowledge/articles',
    authMiddleware,
    viewPermission,
    async (req, res, next) => {
        try {
            const articles = await autoReplyKnowledge.listArticles({
                product: req.query.product,
                status: req.query.status,
                limit: req.query.limit,
            });
            res.json({ items: articles });
        } catch (error) {
            next(error);
        }
    }
);

router.post(
    '/auto-reply/knowledge/validate',
    authMiddleware,
    requirePermission(PERMISSIONS.AUTO_REPLY_KNOWLEDGE_PUBLISH),
    async (req, res, next) => {
        try {
            res.json(await autoReplyKnowledge.validateKnowledgeSource());
        } catch (error) {
            next(error);
        }
    }
);

router.post(
    '/auto-reply/knowledge/publish',
    authMiddleware,
    requirePermission(PERMISSIONS.AUTO_REPLY_KNOWLEDGE_PUBLISH),
    async (req, res, next) => {
        try {
            res.json(await autoReplyKnowledge.publishKnowledge({ actor: req.user?.id || null }));
        } catch (error) {
            if (error.status) return res.status(error.status).json({ error: error.message, details: error.details });
            next(error);
        }
    }
);

router.post(
    '/auto-reply/knowledge/reindex',
    authMiddleware,
    requirePermission(PERMISSIONS.AUTO_REPLY_KNOWLEDGE_PUBLISH),
    async (req, res, next) => {
        try {
            res.json(await autoReplyKnowledge.rebuildFullTextIndex());
        } catch (error) {
            next(error);
        }
    }
);

router.post(
    '/auto-reply/knowledge/reindex-embeddings',
    authMiddleware,
    requirePermission(PERMISSIONS.AUTO_REPLY_KNOWLEDGE_PUBLISH),
    async (req, res, next) => {
        try {
            const { KnowledgeChunk } = require('../models');
            const limit = Math.min(Number(req.body?.limit) || 100, 500);
            const chunks = await KnowledgeChunk.findAll({
                where: { embeddingHash: null },
                limit,
                order: [['id', 'ASC']],
            });
            res.json(await autoReplyEmbedding.updateChunkEmbeddings(chunks));
        } catch (error) {
            if (error.code === 'EMBEDDING_NOT_CONFIGURED') {
                return res.status(400).json({ error: error.message });
            }
            next(error);
        }
    }
);

router.post(
    '/auto-reply/retrieve',
    authMiddleware,
    viewPermission,
    async (req, res, next) => {
        try {
            const evidence = await autoReplyRetriever.retrieveEvidence({
                originalQuery: req.body?.originalQuery,
                zhQuery: req.body?.zhQuery,
                product: req.body?.product,
                limit: req.body?.limit,
            });
            res.json({ evidence, rerank: evidence.rerankMeta || null });
        } catch (error) {
            next(error);
        }
    }
);

router.get(
    '/auto-reply/jobs',
    authMiddleware,
    viewPermission,
    async (req, res, next) => {
        try {
            res.json({ items: await autoReplyQueue.listJobs({ status: req.query.status, limit: req.query.limit }) });
        } catch (error) {
            next(error);
        }
    }
);

router.post(
    '/auto-reply/jobs',
    authMiddleware,
    managePermission,
    async (req, res, next) => {
        try {
            const emailId = Number(req.body?.emailId);
            if (!Number.isInteger(emailId)) return res.status(400).json({ error: '无效的邮件 ID' });
            const job = await autoReplyQueue.enqueueEmail(emailId, {
                triggerType: 'manual',
                metadata: { actorUserId: req.user?.id || null },
            });
            res.json({ job });
        } catch (error) {
            if (error.status) return res.status(error.status).json({ error: error.message });
            next(error);
        }
    }
);

router.post(
    '/auto-reply/jobs/:id/run',
    authMiddleware,
    managePermission,
    async (req, res, next) => {
        try {
            if (!autoReplyV3Config.isLegacyManualRunEnabled()) {
                return res.status(403).json({
                    error: '旧版 AutoReply v2 手动执行已停用，请使用 AutoReply v3 审批流程',
                    code: 'LEGACY_AUTO_REPLY_MANUAL_RUN_DISABLED',
                });
            }
            const jobId = Number(req.params.id);
            if (!Number.isInteger(jobId)) return res.status(400).json({ error: '无效的任务 ID' });
            const run = await autoReplyEngine.processJob(jobId);
            res.json({ run });
        } catch (error) {
            if (error.status) return res.status(error.status).json({ error: error.message });
            next(error);
        }
    }
);

router.get(
    '/auto-reply/runs',
    authMiddleware,
    viewPermission,
    async (req, res, next) => {
        try {
            res.json({ items: await autoReplyEngine.listRuns({ decision: req.query.decision, limit: req.query.limit }) });
        } catch (error) {
            next(error);
        }
    }
);

module.exports = router;
