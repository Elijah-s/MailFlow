const {
    EmailTicket,
    Email,
    MailAccount,
} = require('../../models');
const { HANDLING_EVENT_TYPES } = require('../../utils/processingEvents');
const {
    ACCOUNT_LIFECYCLE_CODES,
    MailAccountLifecycleError,
    assertMailAccountOperational,
    buildOperationalEmailWhere,
    findOperationalEmailByPk,
    sendLifecycleError,
} = require('../../services/mailAccountLifecycleService');
const {
    assertAnalyticsAccountAccess,
    getAuthorizedAnalyticsAccountIds,
    sendAnalyticsScopeError,
} = require('../../services/analyticsScopeService');

const HANDLING_EVENT_TYPE_VALUES = Array.from(HANDLING_EVENT_TYPES);

function toNumericId(value) {
    const id = Number(value);
    return Number.isFinite(id) ? id : null;
}

function buildUserSummary(user) {
    if (!user) return null;
    return {
        id: user.id,
        displayName: user.displayName,
    };
}

function compareDateAsc(left, right) {
    const leftTime = left ? new Date(left).getTime() : Number.MAX_SAFE_INTEGER;
    const rightTime = right ? new Date(right).getTime() : Number.MAX_SAFE_INTEGER;
    return (Number.isNaN(leftTime) ? Number.MAX_SAFE_INTEGER : leftTime)
        - (Number.isNaN(rightTime) ? Number.MAX_SAFE_INTEGER : rightTime);
}

function compareDateDesc(left, right) {
    const leftTime = left ? new Date(left).getTime() : 0;
    const rightTime = right ? new Date(right).getTime() : 0;
    return (Number.isNaN(rightTime) ? 0 : rightTime)
        - (Number.isNaN(leftTime) ? 0 : leftTime);
}

function parsePositiveId(value, label) {
    const id = Number(value);
    if (!Number.isInteger(id) || id <= 0) {
        const error = new Error(`${label} 无效`);
        error.status = 400;
        throw error;
    }
    return id;
}

async function resolveOperationalAccountId(value) {
    if (value === undefined || value === null || value === '') return null;
    const accountId = parsePositiveId(value, 'accountId');
    const account = await MailAccount.findByPk(accountId, {
        attributes: ['id', 'removedAt'],
    });
    assertMailAccountOperational(account);
    return accountId;
}

async function resolveScopedAnalyticsAccountIds(user, rawAccountId) {
    if (rawAccountId !== undefined && rawAccountId !== null && rawAccountId !== '') {
        const accountId = parsePositiveId(rawAccountId, 'accountId');
        const account = await assertAnalyticsAccountAccess(user, accountId);
        return [Number(account.id)];
    }
    return getAuthorizedAnalyticsAccountIds(user);
}

async function assertEmailOperational(emailId) {
    const id = parsePositiveId(emailId, 'emailId');
    const operationalEmail = await findOperationalEmailByPk(id, {
        attributes: ['id'],
    });
    if (operationalEmail) return id;

    const email = await Email.findByPk(id, {
        attributes: ['id'],
        include: [{
            model: MailAccount,
            attributes: ['id', 'removedAt'],
        }],
    });
    if (!email) {
        const error = new MailAccountLifecycleError(
            ACCOUNT_LIFECYCLE_CODES.NOT_FOUND,
            '邮件不存在',
            404,
        );
        throw error;
    }
    assertMailAccountOperational(email.MailAccount);
    return id;
}

async function findTicketWithOperationalEmail(ticketId, options = {}) {
    const id = parsePositiveId(ticketId, 'ticketId');
    const { include = [], emailInclude = {}, ...findOptions } = options;
    const ticket = await EmailTicket.findByPk(id, {
        ...findOptions,
        include: [
            {
                model: Email,
                as: 'email',
                required: true,
                where: buildOperationalEmailWhere(),
                ...emailInclude,
            },
            ...include,
        ],
    });
    if (ticket) return ticket;

    const historicalTicket = await EmailTicket.findByPk(id, {
        attributes: ['id'],
        include: [{
            model: Email,
            as: 'email',
            attributes: ['id'],
            include: [{
                model: MailAccount,
                attributes: ['id', 'removedAt'],
            }],
        }],
    });
    if (!historicalTicket) return null;
    assertMailAccountOperational(historicalTicket.email?.MailAccount);
    return null;
}

function sendRouteError(res, error, fallbackMessage) {
    if (sendLifecycleError(res, error)) return true;
    if (sendAnalyticsScopeError(res, error)) return true;
    if (error?.status === 400 || error?.status === 401 || error?.status === 403) {
        res.status(error.status).json({
            ...(error.code ? { code: error.code } : {}),
            error: error.message,
        });
        return true;
    }
    res.status(500).json({ error: fallbackMessage });
    return true;
}

function applyTicketDisplayHandlers(tickets, outgoingReplies = [], handlingEvents = []) {
    const firstReplyByEmailId = new Map();
    for (const reply of [...outgoingReplies].sort((a, b) => {
        const dateCompare = compareDateAsc(a.sentAt, b.sentAt) || compareDateAsc(a.createdAt, b.createdAt);
        return dateCompare || ((Number(a.id) || 0) - (Number(b.id) || 0));
    })) {
        const replyTo = toNumericId(reply.replyTo);
        if (!replyTo || firstReplyByEmailId.has(replyTo)) continue;
        firstReplyByEmailId.set(replyTo, reply);
    }

    const latestEventByTicketId = new Map();
    for (const event of [...handlingEvents].sort((a, b) => {
        const dateCompare = compareDateDesc(a.eventAt, b.eventAt);
        return dateCompare || ((Number(b.id) || 0) - (Number(a.id) || 0));
    })) {
        const ticketId = toNumericId(event.ticketId);
        if (!ticketId || latestEventByTicketId.has(ticketId)) continue;
        latestEventByTicketId.set(ticketId, event);
    }

    return tickets.map(ticket => {
        const emailId = toNumericId(ticket.email?.id || ticket.emailId);
        const ticketId = toNumericId(ticket.id);
        const outgoingReply = emailId ? firstReplyByEmailId.get(emailId) : null;
        const event = ticketId ? latestEventByTicketId.get(ticketId) : null;

        const replier = buildUserSummary(outgoingReply?.sender);
        const assignee = buildUserSummary(ticket.assignee);
        const eventActor = buildUserSummary(event?.actor);

        let handler = null;
        let handlerSource = null;
        if (replier) {
            handler = replier;
            handlerSource = 'reply';
        } else if (assignee) {
            handler = assignee;
            handlerSource = 'assignment';
        } else if (eventActor) {
            handler = eventActor;
            handlerSource = 'event';
        }

        return {
            ...ticket,
            replier,
            handler,
            handlerSource,
        };
    });
}

module.exports = {
    HANDLING_EVENT_TYPE_VALUES,
    resolveOperationalAccountId,
    resolveScopedAnalyticsAccountIds,
    assertEmailOperational,
    findTicketWithOperationalEmail,
    sendRouteError,
    applyTicketDisplayHandlers,
};
