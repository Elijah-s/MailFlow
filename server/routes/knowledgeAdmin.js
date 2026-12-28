'use strict';

const express = require('express');
const multer = require('multer');
const { authMiddleware } = require('../middleware/auth');
const { requirePermission, requireSuperAdmin } = require('../middleware/permissions');
const { aiLimiter } = require('../middleware/rateLimit');
const { MAX_FILE_BYTES } = require('../services/knowledgeAdmin/draftService');

function createKnowledgeAdminRouter({ drafts, publisher, gaps } = {}) {
    if (!drafts || !publisher) ({ drafts, publisher } = require('../services/knowledgeAdmin').getKnowledgeAdminServices());
    const router = express.Router();
    const queue=require('../services/backgroundCommands');
    const guards = [authMiddleware, requireSuperAdmin, requirePermission('knowledge:config:manage')];
    const gapService = () => gaps || require('../services/knowledgeGap').getKnowledgeGapService();
    const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE_BYTES, files: 1, fields: 3 } }).single('file');
    const failure = (res, error) => {
        if (error instanceof multer.MulterError) return res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400)
            .json({ error: error.code === 'LIMIT_FILE_SIZE' ? '文件不能超过 20 MB' : '上传文件或字段数量不正确' });
        if (!error.statusCode && !error.status) console.error('[Knowledge Admin] Request failed:', error.message);
        return res.status(error.statusCode || error.status || 500).json({ error: error.statusCode || error.status ? error.message : '知识库更新失败，请稍后重试',
            ...(error.code && (error.statusCode || error.status) ? { code: error.code } : {}) });
    };
    const handle = (fn, status = 200) => async (req, res) => {
        try { res.status(status).json(await fn(req)); } catch (error) { failure(res, error); }
    };

    router.get('/knowledge-bases', ...guards, handle(async () => ({ knowledgeBases: await drafts.listKnowledgeBases() })));
    router.get('/documents/content', ...guards, handle(req => drafts.documentContent({ knowledgeBaseId: req.query.knowledgeBaseId, fileName: req.query.fileName })));
    router.get('/documents', ...guards, handle(async req => ({ documents: await drafts.documents(req.query.knowledgeBaseId) })));
    router.post('/drafts', ...guards, aiLimiter, handle(req => drafts.fromInstruction({ knowledgeBaseId: req.body?.knowledgeBaseId,
        instruction: req.body?.instruction, fileName: req.body?.fileName, images: req.body?.images, userId: req.user.id })));
    router.post('/drafts/new-topic', ...guards, aiLimiter, handle(req => drafts.fromNewTopic({ knowledgeBaseId: req.body?.knowledgeBaseId,
        instruction: req.body?.instruction, topicName: req.body?.topicName || undefined, images: req.body?.images, userId: req.user.id })));
    router.post('/drafts/file', ...guards, aiLimiter, (req, res) => {
        upload(req, res, error => {
            if (error) return failure(res, error);
            return handle(request => drafts.fromFile({ knowledgeBaseId: request.body?.knowledgeBaseId, fileName: request.body?.fileName,
                newFileName: request.body?.newFileName, file: request.file, userId: request.user.id }))(req, res);
        });
    });
    router.get('/drafts/:id', ...guards, handle(req => drafts.get(req.params.id)));
    router.post('/drafts/:id/publish', ...guards, handle(async req => queue.web() ? queue.wait(await queue.submit('publish',{id:req.params.id},req.user.id)) : publisher.start(req.params.id, req.user.id), 202));
    router.post('/drafts/:id/discard', ...guards, handle(req => drafts.discard(req.params.id)));
    router.get('/revisions', ...guards, handle(async req => ({ revisions: await drafts.revisions({ knowledgeBaseId: req.query.knowledgeBaseId, fileName: req.query.fileName }) })));
    router.post('/revisions/:id/rollback', ...guards, handle(req => drafts.rollback(req.params.id, req.user.id)));
    router.get('/gaps', ...guards, handle(req => gapService().list({ knowledgeBaseId: req.query.knowledgeBaseId, status: req.query.status })));
    router.post('/gaps/regroup', ...guards, aiLimiter, handle(async req => queue.web() ? queue.wait(await queue.submit('gap',{},req.user.id)) : gapService().start(), 202));
    router.post('/gaps/:id/ignore', ...guards, handle(req => gapService().change(req.params.id, 'ignore', req.user.id)));
    router.post('/gaps/:id/resolve', ...guards, handle(req => gapService().change(req.params.id, 'resolve', req.user.id)));
    router.post('/gaps/:id/reopen', ...guards, handle(req => gapService().change(req.params.id, 'reopen', req.user.id)));
    router.post('/gaps/:id/link-revision', ...guards, handle(req => gapService().change(req.params.id, 'link-revision', req.user.id, req.body?.revisionId)));
    return router;
}

module.exports = { createKnowledgeAdminRouter };
