const express = require('express');
const router = express.Router();

const emailsRouter = require('./api/emails');
const personnelRouter = require('./api/personnel');
const emailsActionsRouter = require('./api/emailsActions');
const accountsRouter = require('./api/accounts');
const outboundRouter = require('./api/outbound');
const announcementRouter = require('./api/announcement');
const disputeRouter = require('./api/dispute');
const externalApiRouter = require('./api/externalApi');
const imapIdleRouter = require('./api/imapIdle');

router.use(emailsRouter);
router.use(personnelRouter);
router.use(emailsActionsRouter);
router.use(accountsRouter);
router.use(outboundRouter);
router.use(announcementRouter);
router.use(disputeRouter);
router.use(externalApiRouter);
router.use(imapIdleRouter);

module.exports = router;
module.exports._internal = {
    getReplyErrorResponse: outboundRouter.getReplyErrorResponse,
    parseOptionalPositiveInteger: disputeRouter.parseOptionalPositiveInteger,
    buildDisputeEmailInclude: disputeRouter.buildDisputeEmailInclude,
    buildDisputeStatsCountOptions: disputeRouter.buildDisputeStatsCountOptions,
    buildEmptyDisputeStats: disputeRouter.buildEmptyDisputeStats,
    shouldHideDisputeLogsForAccount: disputeRouter.shouldHideDisputeLogsForAccount,
};
