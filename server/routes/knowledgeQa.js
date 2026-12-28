'use strict';

const express = require('express');
const { authMiddleware } = require('../middleware/auth');
const { requirePermission } = require('../middleware/permissions');
const { aiLimiter } = require('../middleware/rateLimit');
const {
    assertMailAccountOperational,
    sendLifecycleError,
} = require('../services/mailAccountLifecycleService');

const CHAT_PERMISSION = 'knowledge:chat:use';
const CONFIG_PERMISSION = 'knowledge:config:manage';
const IMAGE_REF_PATTERN = /^resource:\/\/[0-9A-Za-z_-]{22}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function createKnowledgeQaRouter({ models = require('../models'), qaService, feedbackService, weknoraClient = require('../services/knowledgeQa/weknoraClient'),
    getAiConfig = () => require('./ai').getAiConfig() } = {}) {
    const router = express.Router();
    const { Email, MailAccount, KnowledgeMailboxSource } = models;
    const service = qaService || require('../services/knowledgeQa/qaService').createQaService({ models, getAiConfig });
    const saveFeedback = feedbackService || require('../services/knowledgeQa/feedbackService').createFeedbackService({ models });

    async function loadEmail(emailId) {
        const id = Number.parseInt(String(emailId || ''), 10);
        const email = Number.isInteger(id) && id > 0 ? await Email.findByPk(id, {
            attributes: ['id', 'accountId', 'from', 'fromName', 'subject', 'body', 'htmlBody', 'receivedAt'],
            include: [{ model: MailAccount, attributes: ['id', 'removedAt'], required: false }],
        }) : null;
        if (!email) {
            const error = new Error('邮件不存在');
            error.statusCode = 404;
            throw error;
        }
        assertMailAccountOperational(email.MailAccount);
        return email;
    }

    function sendFailure(res, error) {
        if (sendLifecycleError(res, error)) return;
        const status = error.statusCode || error.status;
        if (status) return res.status(status).json({ error: error.message });
        console.error('[Knowledge QA] Error:', error);
        return res.status(500).json({ error: '知识库服务暂时不可用' });
    }

    router.post('/emails/:emailId/ask', authMiddleware, requirePermission(CHAT_PERMISSION), aiLimiter, async (req, res) => {
        const controller = new AbortController();
        const abort = () => { if (!res.writableEnded) controller.abort(); };
        req.once?.('aborted', abort);
        res.once?.('close', abort);
        let started = false;
        const send = (event, data) => {
            if (controller.signal.aborted) return;
            if (!started) {
                started = true;
                res.setHeader('Content-Type', 'text/event-stream');
                res.setHeader('Cache-Control', 'no-cache');
                res.setHeader('Connection', 'keep-alive');
                res.setHeader('X-Accel-Buffering', 'no');
                res.flushHeaders();
            }
            res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        try {
            const email = await loadEmail(req.params.emailId);
            await service.ask({ email, user: req.user, mode: req.body?.mode === 'question' ? 'question' : 'analyze',
                question: req.body?.question, signal: controller.signal, send });
            if (!controller.signal.aborted && started) res.end();
        } catch (error) {
            if (controller.signal.aborted) return;
            if (started) { send('error', { message: error.message || '知识库服务暂时不可用' }); return res.end(); }
            return sendFailure(res, error);
        } finally {
            req.removeListener?.('aborted', abort);
            res.removeListener?.('close', abort);
        }
    });

    router.get('/emails/:emailId/messages', authMiddleware, requirePermission(CHAT_PERMISSION), async (req, res) => {
        try {
            const email = await loadEmail(req.params.emailId);
            res.json({ messages: await service.listMessages(email.id) });
        } catch (error) { sendFailure(res, error); }
    });

    router.delete('/emails/:emailId/messages', authMiddleware, requirePermission(CHAT_PERMISSION), async (req, res) => {
        try {
            const email = await loadEmail(req.params.emailId);
            res.json({ deleted: await service.clearMessages(email.id) });
        } catch (error) { sendFailure(res, error); }
    });

    router.post('/messages/:id/feedback', authMiddleware, requirePermission(CHAT_PERMISSION), async (req, res) => {
        try { res.json(await saveFeedback({ id: req.params.id, user: req.user, value: req.body?.value, reason: req.body?.reason })); }
        catch (error) { sendFailure(res, error); }
    });

    router.get('/images', authMiddleware, requirePermission(CHAT_PERMISSION), async (req, res) => {
        const controller = new AbortController();
        const abort = () => { if (!res.writableEnded) controller.abort(); };
        res.once?.('close', abort);
        try {
            const { kb, ref } = req.query;
            if (typeof kb !== 'string' || !UUID_PATTERN.test(kb) || typeof ref !== 'string' || !IMAGE_REF_PATTERN.test(ref)) {
                return res.status(400).json({ error: '图片参数无效' });
            }
            const sources = await KnowledgeMailboxSource.findAll({ where: { enabled: true } });
            const allowed = sources.some(source => source.enabled !== false && Array.isArray(source.knowledgeBaseIds)
                && source.knowledgeBaseIds.some(id => String(id).toLowerCase() === kb.toLowerCase()));
            if (!allowed) return res.status(403).json({ error: '没有权限查看这张图片' });
            const image = await weknoraClient.fetchImage({ knowledgeBaseId: kb, ref, signal: controller.signal });
            if (controller.signal.aborted) return;
            res.set({ 'Content-Type': image.contentType, 'Cache-Control': 'private, max-age=86400',
                'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'" });
            res.send(image.body);
        } catch (error) { if (!controller.signal.aborted) sendFailure(res, error); }
        finally { res.removeListener?.('close', abort); }
    });

    router.get('/config/mailboxes', authMiddleware, requirePermission(CONFIG_PERMISSION), async (req, res) => {
        try {
            const [accounts, sources] = await Promise.all([
                MailAccount.findAll({ where: { removedAt: null }, attributes: ['id', 'email', 'externalCode'], order: [['id', 'ASC']] }),
                KnowledgeMailboxSource.findAll(),
            ]);
            const byAccount = new Map(sources.map(source => [Number(source.accountId), source]));
            res.json({ mailboxes: accounts.map(account => {
                const source = byAccount.get(Number(account.id));
                return { accountId: account.id, name: account.email, externalCode: account.externalCode || null,
                    knowledgeBaseIds: source?.knowledgeBaseIds || [], enabled: source ? source.enabled : false };
            }) });
        } catch (error) { sendFailure(res, error); }
    });

    router.get('/config/knowledge-bases', authMiddleware, requirePermission(CONFIG_PERMISSION), async (req, res) => {
        try { res.json({ knowledgeBases: await weknoraClient.listKnowledgeBases({}) }); }
        catch (error) { sendFailure(res, error); }
    });

    router.put('/config/mailboxes/:accountId', authMiddleware, requirePermission(CONFIG_PERMISSION), async (req, res) => {
        try {
            const accountId = Number.parseInt(String(req.params.accountId), 10);
            const { knowledgeBaseIds, enabled } = req.body || {};
            if (!Number.isInteger(accountId) || accountId <= 0 || !Array.isArray(knowledgeBaseIds) || knowledgeBaseIds.length > 20
                || !knowledgeBaseIds.every(id => typeof id === 'string' && UUID_PATTERN.test(id)) || typeof enabled !== 'boolean') {
                return res.status(400).json({ error: '配置内容无效' });
            }
            const account = await MailAccount.findByPk(accountId, { attributes: ['id', 'removedAt'] });
            assertMailAccountOperational(account);
            const values = { knowledgeBaseIds: [...new Set(knowledgeBaseIds)], enabled, updatedBy: req.user.id };
            const existing = await KnowledgeMailboxSource.findOne({ where: { accountId } });
            const affected = new Set([...(existing?.knowledgeBaseIds || []), ...values.knowledgeBaseIds]);
            if (existing) await existing.update(values);
            else await KnowledgeMailboxSource.create({ accountId, ...values });
            for (const id of affected) require('../services/knowledgeQa/catalog').invalidateCatalog(id);
            res.json({ accountId, knowledgeBaseIds: values.knowledgeBaseIds, enabled });
        } catch (error) { sendFailure(res, error); }
    });

    return router;
}

module.exports = { createKnowledgeQaRouter };
