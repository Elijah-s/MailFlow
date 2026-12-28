const {
    Email,
    MailAccount,
    EmailTicket,
    sequelize,
} = require('../../models');
const {
    recordProcessingEvents,
} = require('../../utils/processingEvents');
const {
    manualHandlingEventType,
} = require('../../utils/manualSpamDecision');
const {
    ACCOUNT_LIFECYCLE_CODES,
    assertMailAccountOperational,
    findOperationalEmailByPk,
    sendLifecycleError,
} = require('../../services/mailAccountLifecycleService');

async function requireOperationalEmail(req, res, next) {
    try {
        const email = await findOperationalEmailByPk(req.params.id, {
            attributes: ['id'],
        });
        if (!email) {
            return res.status(404).json({
                code: ACCOUNT_LIFECYCLE_CODES.NOT_FOUND,
                error: '邮件不存在或所属邮箱已解除接入',
            });
        }
        return next();
    } catch (error) {
        console.error('[API] Operational email guard error:', error);
        return res.status(500).json({ error: 'Failed to validate mail account state' });
    }
}

async function requireMutableOperationalEmail(req, res, next) {
    try {
        const email = await Email.findByPk(req.params.id, {
            attributes: ['id', 'accountId'],
        });
        if (!email) {
            return res.status(404).json({
                code: ACCOUNT_LIFECYCLE_CODES.NOT_FOUND,
                error: '邮件不存在',
            });
        }

        const account = await MailAccount.findByPk(email.accountId, {
            attributes: ['id', 'removedAt'],
        });
        assertMailAccountOperational(account);
        return next();
    } catch (error) {
        if (sendLifecycleError(res, error)) return;
        console.error('[API] Mutable operational email guard error:', error);
        return res.status(500).json({ error: 'Failed to validate mail account state' });
    }
}

async function recordManualHandlingEventForEmail({
    email,
    actorUserId,
    handlingStatus,
    category,
    source,
    transaction,
} = {}) {
    const eventType = await manualHandlingEventType({ category, handlingStatus }, email?.id, transaction, sequelize);
    if (!email?.id || !eventType) return [];

    const tickets = await EmailTicket.findAll({
        where: { emailId: email.id },
        attributes: ['id'],
        raw: true,
        transaction,
    });
    const ticketIds = tickets.map(ticket => Number(ticket.id)).filter(Number.isFinite);
    return recordProcessingEvents({
        emailId: email.id,
        ticketIds,
        actorUserId: Number.isFinite(Number(actorUserId)) ? Number(actorUserId) : null,
        eventType,
        eventAt: new Date(),
        metadata: {
            source,
            handlingStatus: handlingStatus !== undefined ? handlingStatus : email.handlingStatus,
            category: category !== undefined ? category : email.category ?? null,
        },
        transaction,
    });
}

module.exports = {
    requireOperationalEmail,
    requireMutableOperationalEmail,
    recordManualHandlingEventForEmail,
};
