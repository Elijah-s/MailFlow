const express = require('express');
const router = express.Router();
const { authMiddleware } = require('../middleware/auth');
const { requireQualityReviewAccess } = require('../middleware/permissions');
const qualityReviewService = require('../services/qualityReviewService');

function asyncRoute(handler) {
    return async (req, res, next) => {
        try {
            await handler(req, res, next);
        } catch (error) {
            next(error);
        }
    };
}

router.use(authMiddleware, requireQualityReviewAccess);

router.get('/quality-review/cases', asyncRoute(async (req, res) => {
    res.json(await qualityReviewService.listCases(req.query));
}));

router.get('/quality-review/cases/:id', asyncRoute(async (req, res) => {
    res.json(await qualityReviewService.getCaseDetail(req.params.id, req.query.accountId));
}));

router.patch('/quality-review/cases/:id', asyncRoute(async (req, res) => {
    const { accountId, ...payload } = req.body || {};
    res.json(await qualityReviewService.updateCase(req.params.id, payload, req.user.id, accountId));
}));

router.get('/quality-review/candidates', asyncRoute(async (req, res) => {
    const { accountId, page, limit, ...filters } = req.query;
    res.json(await qualityReviewService.searchCandidates({ accountId, filters, page, limit }));
}));

router.post('/quality-review/batches/manual', asyncRoute(async (req, res) => {
    const { accountId, emailIds, ticketIds, reason } = req.body || {};
    res.json(await qualityReviewService.createManualBatch({
        accountId,
        emailIds: Array.isArray(emailIds) ? emailIds : [],
        ticketIds: Array.isArray(ticketIds) ? ticketIds : [],
        reason,
        userId: req.user.id,
    }));
}));

router.post('/quality-review/batches/random', asyncRoute(async (req, res) => {
    const { accountId, filters = {}, sampleSize } = req.body || {};
    res.json(await qualityReviewService.createFromCandidateFilter({
        accountId,
        filters,
        sampleSize,
        source: qualityReviewService.SOURCES.RANDOM_SAMPLE,
        userId: req.user.id,
    }));
}));

router.post('/quality-review/batches/category', asyncRoute(async (req, res) => {
    const { accountId, filters = {} } = req.body || {};
    res.json(await qualityReviewService.createFromCandidateFilter({
        accountId,
        filters,
        source: qualityReviewService.SOURCES.CATEGORY_FILTER,
        userId: req.user.id,
    }));
}));

router.get('/quality-review/batches', asyncRoute(async (req, res) => {
    res.json(await qualityReviewService.listBatches(req.query));
}));

module.exports = router;
