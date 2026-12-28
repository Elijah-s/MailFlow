const express = require('express');
const router = express.Router();
const { authMiddleware } = require('../middleware/auth');
const { requireQualityReviewAccess, requireQualityReviewManage } = require('../middleware/permissions');
const qualityReviewService = require('../services/qualityReviewService');
const { useInfrastructure } = require('../authorization/routeRegistry');

function asyncRoute(handler) {
    return async (req, res, next) => {
        try {
            await handler(req, res, next);
        } catch (error) {
            next(error);
        }
    };
}

useInfrastructure(router, '/quality-review', 'quality-review.auth', 'Quality review routes require primary application authentication.', authMiddleware);
useInfrastructure(router, '/quality-review', 'quality-review.access', 'Quality review routes share the current legacy access gate until operation-level cutover.', requireQualityReviewAccess);

router.get('/quality-review/reviewers', asyncRoute(async (req, res) => {
    res.json(await qualityReviewService.listReviewers());
}));

router.get('/quality-review/handlers', asyncRoute(async (req, res) => {
    res.json(await qualityReviewService.listReviewedHandlers(req.query));
}));

router.get('/quality-review/overview', asyncRoute(async (req, res) => {
    res.json(await qualityReviewService.getOverview({
        ...req.query,
        userId: req.user.id,
    }));
}));

router.get('/quality-review/case-summary', asyncRoute(async (req, res) => {
    res.json(await qualityReviewService.getCaseSummary(req.query));
}));

router.get('/quality-review/cases', asyncRoute(async (req, res) => {
    const params = { ...req.query };
    res.json(await qualityReviewService.listCases(params, req.user));
}));

router.post('/quality-review/cases/bulk-claim', requireQualityReviewManage, asyncRoute(async (req, res) => {
    const { accountId, caseIds } = req.body || {};
    res.json(await qualityReviewService.bulkClaimCases({
        accountId,
        caseIds,
        userId: req.user.id,
    }));
}));

router.post('/quality-review/cases/claim-next', requireQualityReviewManage, asyncRoute(async (req, res) => {
    const { accountId, filters = {}, limit } = req.body || {};
    res.json(await qualityReviewService.claimNextCases({
        accountId,
        filters,
        limit,
        userId: req.user.id,
    }));
}));

router.get('/quality-review/stats', asyncRoute(async (req, res) => {
    res.json(await qualityReviewService.getStats(req.query));
}));

router.get('/quality-review/stats/export', asyncRoute(async (req, res) => {
    const stats = await qualityReviewService.getStats(req.query);
    const categoryLabels = await qualityReviewService.getCategoryLabelMap();
    const csv = qualityReviewService.buildStatsCsv(stats, categoryLabels);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="quality-review-stats.csv"');
    res.send(csv);
}));

router.get('/quality-review/cases/:id', asyncRoute(async (req, res) => {
    res.json(await qualityReviewService.getCaseDetail(req.params.id, req.query.accountId));
}));

router.patch('/quality-review/cases/:id', requireQualityReviewManage, asyncRoute(async (req, res) => {
    const { accountId, ...payload } = req.body || {};
    res.json(await qualityReviewService.updateCase(req.params.id, payload, req.user.id, accountId));
}));

router.post('/quality-review/cases/:id/claim', requireQualityReviewManage, asyncRoute(async (req, res) => {
    const { accountId } = req.body || {};
    res.json(await qualityReviewService.claimCase(req.params.id, req.user.id, accountId));
}));

router.get('/quality-review/candidates', asyncRoute(async (req, res) => {
    const { accountId, page, limit, ...filters } = req.query;
    res.json(await qualityReviewService.searchCandidates({ accountId, filters, page, limit }));
}));

router.post('/quality-review/batches/manual', requireQualityReviewManage, asyncRoute(async (req, res) => {
    const { accountId, emailIds, ticketIds, reason } = req.body || {};
    res.json(await qualityReviewService.createManualBatch({
        accountId,
        emailIds: Array.isArray(emailIds) ? emailIds : [],
        ticketIds: Array.isArray(ticketIds) ? ticketIds : [],
        reason,
        userId: req.user.id,
    }));
}));

router.post('/quality-review/batches/random', requireQualityReviewManage, asyncRoute(async (req, res) => {
    const { accountId, filters = {}, sampleSize } = req.body || {};
    res.json(await qualityReviewService.createFromCandidateFilter({
        accountId,
        filters,
        sampleSize,
        source: qualityReviewService.SOURCES.RANDOM_SAMPLE,
        userId: req.user.id,
    }));
}));

router.post('/quality-review/batches/category', requireQualityReviewManage, asyncRoute(async (req, res) => {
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
