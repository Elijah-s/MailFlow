const express = require('express');
const router = express.Router();

const { buildAgentProcessingStats } = require('../utils/agentProcessingStats');
const { applyTicketDisplayHandlers } = require('./tickets/shared');
const categoriesRoutes = require('./tickets/categories');
const ticketRoutes = require('./tickets/ticketRoutes');
const ticketUpdateRoutes = require('./tickets/ticketUpdates');
const statisticsRoutes = require('./tickets/statistics');
const agentStatisticsRoutes = require('./tickets/agentStatistics');

router.use(categoriesRoutes);
router.use(ticketRoutes);
router.use(ticketUpdateRoutes);
router.use(statisticsRoutes);
router.use(agentStatisticsRoutes);

module.exports = router;
module.exports._internal = {
    buildAgentProcessingStats,
    applyTicketDisplayHandlers,
};
