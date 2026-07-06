const { Op, fn, col, where, literal } = require('sequelize');
const {
    sequelize,
    QualityReviewBatch,
    QualityReviewCase,
    MailAccount,
    Email,
    EmailTicket,
    EmailProcessingEvent,
    EmailCategory,
    User,
} = require('../models');
const { getEmailThread } = require('./emailThreadService');

const SOURCES = Object.freeze({
    EXTERNAL_EMAIL_CHECK: 'external_email_check',
    MANUAL_BATCH: 'manual_batch',
    RANDOM_SAMPLE: 'random_sample',
    CATEGORY_FILTER: 'category_filter',
});

const CASE_STATUSES = new Set(['pending', 'reviewing', 'completed', 'ignored']);
const TERMINAL_STATUSES = new Set(['completed', 'ignored']);
const OPEN_STATUSES = ['pending', 'reviewing'];
const REVIEW_RESULTS = new Set(['passed', 'failed']);
const LEGACY_RESULT_MAP = Object.freeze({
    normal: 'passed',
    support_issue: 'failed',
    policy_issue: 'failed',
    other: 'failed',
});
const MAX_REVIEW_NOTES_LENGTH = 5000;
const MAX_DATE_SPAN_DAYS = 31;
const MAX_SAMPLE_SIZE = 200;
const MAX_CANDIDATE_COUNT = 5000;
const MAX_CLAIM_NEXT_LIMIT = 50;
const TERMINAL_COOLDOWN_DAYS = 30;
const DEFAULT_PAGE_LIMIT = 20;
const MAX_PAGE_LIMIT = 100;
const SPAM_CATEGORY_NAMES = ['spam', 'junk', '垃圾邮件', '垃圾'];
const SPAM_FOLDER_PATTERNS = ['spam', 'junk', '垃圾'];
const ACTIVE_STATUSES = ['pending', 'reviewing'];
const HANDLER_GROUPS = new Set(['agent', 'support', 'all']);
const CLAIM_NEXT_FILTER_KEYS = new Set(['source', 'category', 'handlerGroup', 'from', 'to', 'reviewedHandlerId', 'result']);
const CLAIM_NEXT_FORBIDDEN_FILTER_KEYS = new Set(['status', 'scope', 'assignedReviewerId', 'excludeIgnored', 'page', 'limit']);

function normalizeReviewResult(value) {
    if (value === undefined) return undefined;
    if (value === null || value === '') return null;
    if (!REVIEW_RESULTS.has(value)) {
        throw Object.assign(new Error('Invalid reviewResult'), { status: 400 });
    }
    return value;
}

function serializeReviewResult(value) {
    if (!value) return null;
    return LEGACY_RESULT_MAP[value] || value;
}

function normalizeEmail(value) {
    return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function parsePositiveInt(value, fieldName) {
    const parsed = Number.parseInt(String(value), 10);
    if (!Number.isInteger(parsed) || parsed <= 0) {
        throw Object.assign(new Error(`${fieldName} must be a positive integer`), { status: 400 });
    }
    return parsed;
}

function parseOptionalPositiveInt(value, fieldName) {
    if (value === undefined || value === null || value === '') return null;
    return parsePositiveInt(value, fieldName);
}

function requireAccountId(value) {
    return parsePositiveInt(value, 'accountId');
}

function parseLimit(value) {
    if (value === undefined || value === null || value === '') return DEFAULT_PAGE_LIMIT;
    const parsed = parsePositiveInt(value, 'limit');
    return Math.min(parsed, MAX_PAGE_LIMIT);
}

function parseOffset(page, limit) {
    const parsedPage = page ? parsePositiveInt(page, 'page') : 1;
    return (parsedPage - 1) * limit;
}

function parseDate(value, fieldName) {
    if (!value) {
        throw Object.assign(new Error(`${fieldName} is required`), { status: 400 });
    }
    let date;
    if (isDateOnly(value)) {
        const [year, month, day] = value.split('-').map(Number);
        date = new Date(year, month - 1, day);
    } else {
        date = new Date(value);
    }
    if (Number.isNaN(date.getTime())) {
        throw Object.assign(new Error(`${fieldName} must be a valid date`), { status: 400 });
    }
    return date;
}

function isDateOnly(value) {
    return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function validateDateRange(receivedFrom, receivedTo) {
    const from = parseDate(receivedFrom, 'receivedFrom');
    const to = parseDate(receivedTo, 'receivedTo');
    if (isDateOnly(receivedTo)) {
        to.setHours(23, 59, 59, 999);
    }
    if (to < from) {
        throw Object.assign(new Error('receivedTo must be after receivedFrom'), { status: 400 });
    }
    const spanMs = to.getTime() - from.getTime();
    const maxSpanMs = MAX_DATE_SPAN_DAYS * 24 * 60 * 60 * 1000;
    if (spanMs > maxSpanMs) {
        throw Object.assign(new Error(`date range must not exceed ${MAX_DATE_SPAN_DAYS} days`), { status: 400 });
    }
    return { from, to };
}

function buildSourceMetadata(currentMetadata, nextMetadata) {
    return {
        ...(currentMetadata || {}),
        ...nextMetadata,
        lastUpdatedAt: new Date().toISOString(),
    };
}

function buildEmptyOutcomeSummary() {
    return {
        created: [],
        updated: [],
        skippedDuplicate: [],
        cooldownSkipped: [],
        invalid: [],
    };
}

function buildTicketExistsCondition(fieldName, value) {
    const allowedFields = new Set(['category', 'assignedTo']);
    if (!allowedFields.has(fieldName)) {
        throw Object.assign(new Error('Invalid ticket filter field'), { status: 500 });
    }
    return literal(`EXISTS (
        SELECT 1
        FROM "EmailTickets" AS "quality_review_ticket_filter"
        WHERE "quality_review_ticket_filter"."emailId" = "Email"."id"
          AND "quality_review_ticket_filter"."${fieldName}" = ${sequelize.escape(value)}
    )`);
}

function buildTicketAssigneeDepartmentExistsCondition(department) {
    return literal(`EXISTS (
        SELECT 1
        FROM "EmailTickets" AS "quality_review_ticket_department_filter"
        INNER JOIN "Users" AS "quality_review_ticket_department_user"
          ON "quality_review_ticket_department_user"."id" = "quality_review_ticket_department_filter"."assignedTo"
        WHERE "quality_review_ticket_department_filter"."emailId" = "Email"."id"
          AND "quality_review_ticket_department_user"."department" = ${sequelize.escape(department)}
    )`);
}

function buildEmailAssigneeDepartmentExistsCondition(department) {
    return literal(`EXISTS (
        SELECT 1
        FROM "Users" AS "quality_review_email_department_user"
        WHERE "quality_review_email_department_user"."id" = "Email"."assignedTo"
          AND "quality_review_email_department_user"."department" = ${sequelize.escape(department)}
    )`);
}

function buildCandidateHandlerDepartmentCondition(department) {
    return literal(`(
        EXISTS (
            SELECT 1
            FROM "EmailTickets" AS "quality_review_ticket_department_filter"
            INNER JOIN "Users" AS "quality_review_ticket_department_user"
              ON "quality_review_ticket_department_user"."id" = "quality_review_ticket_department_filter"."assignedTo"
            WHERE "quality_review_ticket_department_filter"."emailId" = "Email"."id"
              AND "quality_review_ticket_department_filter"."id" = (
                  SELECT MIN("quality_review_primary_ticket"."id")
                  FROM "EmailTickets" AS "quality_review_primary_ticket"
                  WHERE "quality_review_primary_ticket"."emailId" = "Email"."id"
              )
              AND "quality_review_ticket_department_user"."department" = ${sequelize.escape(department)}
        )
        OR (
            NOT EXISTS (
                SELECT 1
                FROM "EmailTickets" AS "quality_review_primary_ticket_exists"
                WHERE "quality_review_primary_ticket_exists"."emailId" = "Email"."id"
            )
            AND EXISTS (
                SELECT 1
                FROM "Users" AS "quality_review_email_department_user"
                WHERE "quality_review_email_department_user"."id" = "Email"."assignedTo"
                  AND "quality_review_email_department_user"."department" = ${sequelize.escape(department)}
            )
        )
    )`);
}

function buildExcludeSpamConditions() {
    return [
        {
            [Op.or]: [
                { category: { [Op.is]: null } },
                { category: { [Op.notIn]: SPAM_CATEGORY_NAMES } },
            ],
        },
        {
            [Op.and]: SPAM_FOLDER_PATTERNS.map(pattern => ({
                [Op.or]: [
                    { folder: { [Op.is]: null } },
                    { folder: { [Op.notILike]: `%${pattern}%` } },
                ],
            })),
        },
        literal(`NOT EXISTS (
            SELECT 1
            FROM "EmailTickets" AS "quality_review_spam_ticket_filter"
            WHERE "quality_review_spam_ticket_filter"."emailId" = "Email"."id"
              AND "quality_review_spam_ticket_filter"."category" IN (${SPAM_CATEGORY_NAMES.map(value => sequelize.escape(value)).join(', ')})
        )`),
    ];
}

function buildReviewableReplyCondition() {
    return buildDirectReplyExistsCondition();
}

function buildDirectReplyExistsCondition() {
    return literal(`EXISTS (
        SELECT 1
        FROM "Emails" AS "quality_review_reply_filter"
        WHERE "quality_review_reply_filter"."replyTo" = "Email"."id"
          AND "quality_review_reply_filter"."direction" = 'outgoing'
    )`);
}

function pushOutcome(summary, key, target) {
    if (!summary[key]) summary[key] = [];
    summary[key].push(target);
}

function serializeUser(user) {
    if (!user) return null;
    return {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        role: user.role,
        department: user.department,
    };
}

function serializeAccount(account) {
    if (!account) return null;
    return {
        id: account.id,
        email: account.email,
        externalCode: account.externalCode,
    };
}

function serializeTicket(ticket) {
    if (!ticket) return null;
    return {
        id: ticket.id,
        emailId: ticket.emailId,
        category: ticket.category,
        priority: ticket.priority,
        status: ticket.status,
        assignedTo: ticket.assignedTo,
        assignedAt: ticket.assignedAt,
        resolvedAt: ticket.resolvedAt,
        closedAt: ticket.closedAt,
        responseTime: ticket.responseTime,
        resolutionTime: ticket.resolutionTime,
        assignee: serializeUser(ticket.assignee),
    };
}

function serializeEmail(email, options = {}) {
    const ticketCategory = options.ticket?.category || null;
    if (!email) return null;
    return {
        id: email.id,
        messageId: email.messageId,
        rfcInReplyTo: email.rfcInReplyTo,
        rfcReferences: email.rfcReferences,
        accountId: email.accountId,
        folder: email.folder,
        subject: email.subject,
        from: email.from,
        fromName: email.fromName,
        to: email.to,
        cc: email.cc,
        direction: email.direction,
        replyTo: email.replyTo,
        receivedAt: email.receivedAt,
        category: email.category || ticketCategory,
        emailCategory: email.category,
        ticketCategory,
        body: email.body,
        htmlBody: email.htmlBody,
        handlingStatus: email.handlingStatus,
        status: email.status,
        isReplied: email.isReplied,
        isForwarded: email.isForwarded,
        assignedTo: email.assignedTo,
        assignee: serializeUser(email.assignee),
        preview: email.preview,
        ticket: options.ticket ? serializeTicket(options.ticket) : undefined,
        processingEvents: options.processingEvents,
    };
}

function findDirectReplies(threadEmails, targetEmailId) {
    const targetId = Number(targetEmailId);
    return (threadEmails || [])
        .filter(email => email?.direction === 'outgoing' && Number(email.replyTo) === targetId)
        .sort((a, b) => {
            const left = new Date(a.receivedAt || 0).getTime();
            const right = new Date(b.receivedAt || 0).getTime();
            if (left !== right) return left - right;
            return Number(a.id) - Number(b.id);
        });
}

function serializeCase(row) {
    return {
        id: Number(row.id),
        source: row.source,
        batchId: row.batchId ? Number(row.batchId) : null,
        externalApiLogId: row.externalApiLogId,
        account: serializeAccount(row.account),
        accountId: row.accountId,
        targetType: row.targetType,
        targetEmailId: row.targetEmailId,
        targetTicketId: row.targetTicketId,
        queryEmail: row.queryEmail,
        contextEmailCount: row.contextEmailCount,
        latestMatchedEmailAt: row.latestMatchedEmailAt,
        firstMatchedEmailAt: row.firstMatchedEmailAt,
        status: row.status,
        priority: row.priority,
        category: row.category,
        reviewedHandler: serializeUser(row.reviewedHandler),
        reviewedHandlerDepartmentSnapshot: row.reviewedHandlerDepartmentSnapshot,
        assignedReviewer: serializeUser(row.assignedReviewer),
        assignedReviewerAt: row.assignedReviewerAt,
        reviewResult: serializeReviewResult(row.reviewResult),
        legacyReviewResult: row.legacyReviewResult,
        reviewNotes: row.reviewNotes,
        reviewer: serializeUser(row.reviewer),
        reviewedAt: row.reviewedAt,
        lastMatchedAt: row.lastMatchedAt,
        autoClaimedOnComplete: Boolean(row.autoClaimedOnComplete),
        sourceMetadata: row.sourceMetadata || {},
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
    };
}

async function findPrimaryTicket(emailId, transaction = null) {
    return EmailTicket.findOne({
        where: { emailId },
        include: [{ model: User, as: 'assignee', attributes: ['id', 'username', 'displayName', 'role', 'department'] }],
        order: [['id', 'ASC']],
        transaction,
    });
}

async function loadPrimaryTicketsByEmailIds(emailIds, transaction = null) {
    const uniqueIds = [...new Set((emailIds || []).map(Number).filter(Number.isInteger))];
    const map = new Map();
    if (uniqueIds.length === 0) return map;
    const tickets = await EmailTicket.findAll({
        where: { emailId: { [Op.in]: uniqueIds } },
        include: [{ model: User, as: 'assignee', attributes: ['id', 'username', 'displayName', 'role', 'department'] }],
        order: [['id', 'ASC']],
        transaction,
    });
    for (const ticket of tickets) {
        if (!map.has(ticket.emailId)) {
            map.set(ticket.emailId, ticket);
        }
    }
    return map;
}

async function loadContextEmails({ accountId, senderEmail, excludeEmailId, limit = 10, transaction = null }) {
    const normalizedSender = normalizeEmail(senderEmail);
    if (!normalizedSender) return [];
    return Email.findAll({
        where: {
            accountId,
            direction: 'incoming',
            id: { [Op.ne]: excludeEmailId },
            [Op.and]: [where(fn('LOWER', col('from')), normalizedSender)],
        },
        include: [{ model: User, as: 'assignee', attributes: ['id', 'username', 'displayName', 'role', 'department'] }],
        attributes: [
            'id', 'accountId', 'subject', 'from', 'fromName', 'receivedAt', 'category',
            'handlingStatus', 'status', 'isReplied', 'isForwarded', 'assignedTo', 'preview',
        ],
        order: [['receivedAt', 'DESC']],
        limit,
        transaction,
    });
}

function getReviewedHandlerId(email, ticket) {
    return ticket?.assignedTo || email.assignedTo || null;
}

function getReviewedHandlerDepartmentSnapshot(email, ticket) {
    return ticket?.assignee?.department || email.assignee?.department || 'unknown';
}

function getTargetRef(emailId) {
    return { targetEmailId: emailId };
}

async function createOrUpdateCaseForEmail({
    email,
    ticket = null,
    source,
    batchId,
    externalApiLogId = null,
    queryEmail = null,
    sourceMetadata = {},
    now = new Date(),
    transaction = null,
}) {
    const targetRef = getTargetRef(email.id);
    const existingOpen = await QualityReviewCase.findOne({
        where: {
            accountId: email.accountId,
            targetEmailId: email.id,
            status: { [Op.in]: OPEN_STATUSES },
        },
        order: [['updatedAt', 'DESC']],
        transaction,
    });

    const contextEmails = await loadContextEmails({
        accountId: email.accountId,
        senderEmail: email.from,
        excludeEmailId: email.id,
        transaction,
    });
    const contextEmailIds = contextEmails.map(item => item.id);

    const baseFields = {
        source,
        batchId,
        externalApiLogId,
        queryEmail,
        contextEmailIds,
        contextEmailCount: contextEmailIds.length,
        latestMatchedEmailAt: email.receivedAt,
        firstMatchedEmailAt: email.receivedAt,
        lastMatchedAt: source === SOURCES.EXTERNAL_EMAIL_CHECK ? now : null,
        targetTicketId: ticket?.id || null,
        reviewedHandlerId: getReviewedHandlerId(email, ticket),
        reviewedHandlerDepartmentSnapshot: getReviewedHandlerDepartmentSnapshot(email, ticket),
        category: ticket?.category || email.category || null,
        sourceMetadata,
    };

    if (existingOpen) {
        if (source !== SOURCES.EXTERNAL_EMAIL_CHECK) {
            return { outcome: 'skippedDuplicate', case: existingOpen, ...targetRef };
        }
        await existingOpen.update({
            externalApiLogId,
            queryEmail,
            contextEmailIds,
            contextEmailCount: contextEmailIds.length,
            lastMatchedAt: now,
            sourceMetadata: buildSourceMetadata(existingOpen.sourceMetadata, sourceMetadata),
        }, { transaction });
        return { outcome: 'updated', case: existingOpen, ...targetRef };
    }

    const latestTerminal = await QualityReviewCase.findOne({
        where: {
            accountId: email.accountId,
            targetEmailId: email.id,
            status: { [Op.in]: [...TERMINAL_STATUSES] },
        },
        order: [['updatedAt', 'DESC']],
        transaction,
    });

    if (latestTerminal) {
        const referenceAt = latestTerminal.lastMatchedAt || latestTerminal.reviewedAt || latestTerminal.updatedAt;
        const ageMs = now.getTime() - new Date(referenceAt).getTime();
        const cooldownMs = TERMINAL_COOLDOWN_DAYS * 24 * 60 * 60 * 1000;
        if (ageMs <= cooldownMs) {
            await latestTerminal.update({
                externalApiLogId,
                lastMatchedAt: source === SOURCES.EXTERNAL_EMAIL_CHECK ? now : latestTerminal.lastMatchedAt,
                sourceMetadata: buildSourceMetadata(latestTerminal.sourceMetadata, {
                    ...sourceMetadata,
                    cooldownRepeatAt: now.toISOString(),
                }),
            }, { transaction });
            return { outcome: 'cooldownSkipped', case: latestTerminal, ...targetRef };
        }
    }

    const created = await QualityReviewCase.create({
        ...baseFields,
        accountId: email.accountId,
        targetType: 'email',
        targetEmailId: email.id,
        status: 'pending',
        priority: 'normal',
    }, { transaction });
    return { outcome: 'created', case: created, ...targetRef };
}

async function finalizeBatch(batch, results, transaction = null) {
    const summary = buildEmptyOutcomeSummary();
    for (const result of results) {
        pushOutcome(summary, result.outcome, { targetEmailId: result.targetEmailId, caseId: result.case?.id ? Number(result.case.id) : null });
    }
    await batch.update({
        createdCount: summary.created.length,
        updatedCount: summary.updated.length,
        skippedDuplicateCount: summary.skippedDuplicate.length,
        cooldownSkippedCount: summary.cooldownSkipped.length,
        outcomeSummary: summary,
        status: 'completed',
    }, { transaction });
    return batch;
}

async function createFromExternalEmailCheck({ externalApiLog, accountId, queryEmail, matchedEmails }) {
    if (!matchedEmails?.length) return null;
    return sequelize.transaction(async (transaction) => {
        const batch = await QualityReviewBatch.create({
            source: SOURCES.EXTERNAL_EMAIL_CHECK,
            accountId,
            createdBy: null,
            filters: {
                queryEmail,
                externalApiLogId: externalApiLog?.id || null,
                matchedEmailIds: matchedEmails.map(email => email.id),
            },
            candidateCount: matchedEmails.length,
        }, { transaction });

        const results = [];
        for (const email of matchedEmails) {
            const ticket = await findPrimaryTicket(email.id, transaction);
            const result = await createOrUpdateCaseForEmail({
                email,
                ticket,
                source: SOURCES.EXTERNAL_EMAIL_CHECK,
                batchId: batch.id,
                externalApiLogId: externalApiLog?.id || null,
                queryEmail,
                sourceMetadata: {
                    externalApiLogId: externalApiLog?.id || null,
                    queryEmail,
                    source: SOURCES.EXTERNAL_EMAIL_CHECK,
                },
                transaction,
            });
            results.push(result);
        }

        await finalizeBatch(batch, results, transaction);
        return { batch, results };
    });
}

async function canonicalizeTargets({ accountId, emailIds = [], ticketIds = [], transaction = null }) {
    const targetMap = new Map();
    const normalizedEmailIds = [...new Set(emailIds.map(Number).filter(Number.isInteger))];
    const normalizedTicketIds = [...new Set(ticketIds.map(Number).filter(Number.isInteger))];

    if (normalizedEmailIds.length === 0 && normalizedTicketIds.length === 0) {
        throw Object.assign(new Error('emailIds or ticketIds is required'), { status: 400 });
    }

    if (normalizedEmailIds.length > 0) {
        const emails = await Email.findAll({
            where: { id: { [Op.in]: normalizedEmailIds } },
            include: [
                { model: User, as: 'assignee', attributes: ['id', 'username', 'displayName', 'role', 'department'] },
                {
                    model: EmailTicket,
                    as: 'tickets',
                    limit: 1,
                    separate: true,
                    order: [['id', 'ASC']],
                    include: [{ model: User, as: 'assignee', attributes: ['id', 'username', 'displayName', 'role', 'department'] }],
                },
            ],
            transaction,
        });
        const foundEmailIds = new Set(emails.map(email => Number(email.id)));
        const missingEmailIds = normalizedEmailIds.filter(id => !foundEmailIds.has(id));
        if (missingEmailIds.length > 0) {
            throw Object.assign(new Error(`emailIds not found: ${missingEmailIds.join(',')}`), { status: 400 });
        }
        for (const email of emails) {
            if (email.direction !== 'incoming') {
                throw Object.assign(new Error(`email ${email.id} is not incoming`), { status: 400 });
            }
            if (email.accountId !== accountId) {
                throw Object.assign(new Error(`email ${email.id} does not belong to selected account`), { status: 400 });
            }
            targetMap.set(email.id, { email, ticket: email.tickets?.[0] || null });
        }
    }

    const selectedEmailIds = new Set(targetMap.keys());

    if (normalizedTicketIds.length > 0) {
        const tickets = await EmailTicket.findAll({
            where: { id: { [Op.in]: normalizedTicketIds } },
            include: [
                { model: User, as: 'assignee', attributes: ['id', 'username', 'displayName', 'role', 'department'] },
                {
                    model: Email,
                    as: 'email',
                    include: [{ model: User, as: 'assignee', attributes: ['id', 'username', 'displayName', 'role', 'department'] }],
                },
            ],
            transaction,
        });
        const foundTicketIds = new Set(tickets.map(ticket => Number(ticket.id)));
        const missingTicketIds = normalizedTicketIds.filter(id => !foundTicketIds.has(id));
        if (missingTicketIds.length > 0) {
            throw Object.assign(new Error(`ticketIds not found: ${missingTicketIds.join(',')}`), { status: 400 });
        }
        for (const ticket of tickets) {
            const email = ticket.email;
            if (!email) {
                throw Object.assign(new Error(`ticket ${ticket.id} has no related email`), { status: 400 });
            }
            if (email.direction !== 'incoming') {
                throw Object.assign(new Error(`ticket ${ticket.id} email is not incoming`), { status: 400 });
            }
            if (email.accountId !== accountId) {
                throw Object.assign(new Error(`ticket ${ticket.id} does not belong to selected account`), { status: 400 });
            }
            if (selectedEmailIds.size > 0 && !selectedEmailIds.has(email.id)) {
                throw Object.assign(new Error(`ticket ${ticket.id} does not match selected emailIds`), { status: 400 });
            }
            targetMap.set(email.id, { email, ticket });
        }
    }

    return [...targetMap.values()];
}

async function createManualBatch({ accountId, emailIds = [], ticketIds = [], reason = null, userId }) {
    const parsedAccountId = requireAccountId(accountId);
    return sequelize.transaction(async (transaction) => {
        const targets = await canonicalizeTargets({ accountId: parsedAccountId, emailIds, ticketIds, transaction });
        const batch = await QualityReviewBatch.create({
            source: SOURCES.MANUAL_BATCH,
            accountId: parsedAccountId,
            createdBy: userId,
            filters: { emailIds, ticketIds, reason },
            candidateCount: targets.length,
        }, { transaction });

        const results = [];
        for (const target of targets) {
            const result = await createOrUpdateCaseForEmail({
                email: target.email,
                ticket: target.ticket,
                source: SOURCES.MANUAL_BATCH,
                batchId: batch.id,
                sourceMetadata: { reason, source: SOURCES.MANUAL_BATCH },
                transaction,
            });
            results.push(result);
        }

        await finalizeBatch(batch, results, transaction);
        return { batch, results };
    });
}

function buildCandidateQuery({ accountId, filters = {}, requireDateRange = false, includeTicketCategory = false }) {
    const whereClause = {
        accountId,
        direction: 'incoming',
    };
    const andConditions = [];
    if (filters.receivedFrom || filters.receivedTo || requireDateRange) {
        const { from, to } = validateDateRange(filters.receivedFrom, filters.receivedTo);
        whereClause.receivedAt = { [Op.between]: [from, to] };
    }
    const include = [];
    if (filters.excludeSpam !== false && filters.excludeSpam !== 'false') {
        andConditions.push(...buildExcludeSpamConditions());
    }
    if (filters.requireReply !== false && filters.requireReply !== 'false') {
        andConditions.push(buildReviewableReplyCondition());
    }
    if (filters.category) {
        if (includeTicketCategory) {
            andConditions.push({
                [Op.or]: [
                    { category: filters.category },
                    buildTicketExistsCondition('category', filters.category),
                ],
            });
        } else {
            whereClause.category = filters.category;
        }
    }
    if (filters.handlingStatus) whereClause.handlingStatus = filters.handlingStatus;
    if (filters.reviewedHandlerId) {
        const handlerId = parsePositiveInt(filters.reviewedHandlerId, 'reviewedHandlerId');
        andConditions.push({
            [Op.or]: [
                { assignedTo: handlerId },
                buildTicketExistsCondition('assignedTo', handlerId),
            ],
        });
    }
    if (filters.handlerGroup && filters.handlerGroup !== 'all') {
        if (!HANDLER_GROUPS.has(filters.handlerGroup)) {
            throw Object.assign(new Error('Invalid handlerGroup'), { status: 400 });
        }
        andConditions.push(buildCandidateHandlerDepartmentCondition(filters.handlerGroup));
    }
    if (filters.isReplied !== undefined) whereClause.isReplied = filters.isReplied === true || filters.isReplied === 'true';
    if (filters.isForwarded !== undefined) whereClause.isForwarded = filters.isForwarded === true || filters.isForwarded === 'true';
    if (andConditions.length > 0) {
        whereClause[Op.and] = andConditions;
    }
    return { whereClause, include };
}

async function searchCandidates({ accountId, filters = {}, page, limit }) {
    const parsedAccountId = requireAccountId(accountId);
    const parsedLimit = parseLimit(limit);
    const offset = parseOffset(page, parsedLimit);
    const { whereClause, include: filterIncludes } = buildCandidateQuery({ accountId: parsedAccountId, filters, includeTicketCategory: true });
    const count = await Email.count({ where: whereClause, include: filterIncludes, distinct: true, col: 'id' });
    const candidateRows = await Email.findAll({
        where: whereClause,
        include: filterIncludes,
        attributes: ['id', 'receivedAt'],
        group: ['Email.id', 'Email.receivedAt'],
        order: [['receivedAt', 'DESC']],
        limit: parsedLimit,
        offset,
        subQuery: false,
        raw: true,
    });
    const candidateEmailIds = candidateRows.map(row => Number(row.id)).filter(Number.isInteger);
    const rows = candidateEmailIds.length > 0 ? await Email.findAll({
        where: { id: { [Op.in]: candidateEmailIds } },
        include: [{ model: User, as: 'assignee', attributes: ['id', 'username', 'displayName', 'role', 'department'] }],
        attributes: [
            'id', 'accountId', 'subject', 'from', 'fromName', 'receivedAt', 'category',
            'handlingStatus', 'status', 'isReplied', 'isForwarded', 'assignedTo', 'preview',
        ],
        order: [['receivedAt', 'DESC']],
    }) : [];
    const emailIds = rows.map(row => row.id);
    const ticketsByEmailId = await loadPrimaryTicketsByEmailIds(emailIds);
    return {
        candidates: rows.map(email => serializeEmail(email, { ticket: ticketsByEmailId.get(email.id) || null })),
        count,
        page: page ? parsePositiveInt(page, 'page') : 1,
        limit: parsedLimit,
    };
}

async function createFromCandidateFilter({ accountId, filters = {}, source, sampleSize = null, userId }) {
    const parsedAccountId = requireAccountId(accountId);
    validateCandidateIntakeRequest({ source, filters });
    const { whereClause, include: filterIncludes } = buildCandidateQuery({
        accountId: parsedAccountId,
        filters,
        requireDateRange: true,
        includeTicketCategory: Boolean(filters.category),
    });
    const candidateCount = await Email.count({ where: whereClause, include: filterIncludes, distinct: true, col: 'id' });
    if (candidateCount > MAX_CANDIDATE_COUNT) {
        throw Object.assign(new Error(`candidate count ${candidateCount} exceeds maximum ${MAX_CANDIDATE_COUNT}; narrow filters`), { status: 400 });
    }

    const limit = source === SOURCES.RANDOM_SAMPLE
        ? Math.min(parsePositiveInt(sampleSize, 'sampleSize'), MAX_SAMPLE_SIZE)
        : Math.min(candidateCount, MAX_CANDIDATE_COUNT);

    const order = source === SOURCES.RANDOM_SAMPLE ? sequelize.random() : [['receivedAt', 'DESC']];
    const candidateRows = await Email.findAll({
        where: whereClause,
        include: filterIncludes,
        attributes: ['id', 'receivedAt'],
        group: ['Email.id', 'Email.receivedAt'],
        order,
        limit,
        subQuery: false,
        raw: true,
    });
    const selectedEmailIds = candidateRows.map(row => Number(row.id)).filter(Number.isInteger);
    const emails = selectedEmailIds.length > 0 ? await Email.findAll({
        where: { id: { [Op.in]: selectedEmailIds } },
        include: [{ model: User, as: 'assignee', attributes: ['id', 'username', 'displayName', 'role', 'department'] }],
        order: [['receivedAt', 'DESC']],
    }) : [];
    const emailsById = new Map(emails.map(email => [Number(email.id), email]));
    const orderedEmails = selectedEmailIds.map(id => emailsById.get(id)).filter(Boolean);
    const ticketsByEmailId = await loadPrimaryTicketsByEmailIds(orderedEmails.map(email => email.id));

    return sequelize.transaction(async (transaction) => {
        const batch = await QualityReviewBatch.create({
            source,
            accountId: parsedAccountId,
            createdBy: userId,
            filters: { ...filters, sampleSize: source === SOURCES.RANDOM_SAMPLE ? limit : undefined },
            candidateCount,
        }, { transaction });

        const results = [];
        for (const email of orderedEmails) {
            const result = await createOrUpdateCaseForEmail({
                email,
                ticket: ticketsByEmailId.get(email.id) || null,
                source,
                batchId: batch.id,
                sourceMetadata: { filters, source },
                transaction,
            });
            results.push(result);
        }

        await finalizeBatch(batch, results, transaction);
        return { batch, results };
    });
}

function normalizeDateRangeParams(params = {}) {
    const receivedFrom = params.from || params.receivedFrom;
    const receivedTo = params.to || params.receivedTo;
    if (!receivedFrom && !receivedTo) return null;
    return validateDateRange(receivedFrom, receivedTo);
}

function buildCaseWhere(params = {}, currentUser = null) {
    const whereClause = {};
    whereClause.accountId = requireAccountId(params.accountId);
    if (params.scope && params.assignedReviewerId) {
        throw Object.assign(new Error('scope and assignedReviewerId cannot be combined'), { status: 400 });
    }
    if (params.scope && params.status) {
        throw Object.assign(new Error('scope and status cannot be combined'), { status: 400 });
    }
    if (params.status) {
        if (!CASE_STATUSES.has(params.status)) {
            throw Object.assign(new Error('Invalid status'), { status: 400 });
        }
        whereClause.status = params.status;
    } else if (params.scope) {
        switch (params.scope) {
            case 'mine_active':
                if (!currentUser?.id) throw Object.assign(new Error('current user is required for mine scope'), { status: 500 });
                whereClause.assignedReviewerId = currentUser.id;
                whereClause.status = { [Op.in]: ACTIVE_STATUSES };
                break;
            case 'mine_all':
                if (!currentUser?.id) throw Object.assign(new Error('current user is required for mine scope'), { status: 500 });
                whereClause.assignedReviewerId = currentUser.id;
                whereClause.status = { [Op.ne]: 'ignored' };
                break;
            case 'unassigned':
                whereClause.assignedReviewerId = { [Op.is]: null };
                whereClause.status = { [Op.in]: ACTIVE_STATUSES };
                break;
            case 'active':
                whereClause.status = { [Op.in]: ACTIVE_STATUSES };
                break;
            case 'all':
                whereClause.status = { [Op.ne]: 'ignored' };
                break;
            default:
                throw Object.assign(new Error('Invalid scope'), { status: 400 });
        }
    } else if (params.excludeIgnored === undefined || params.excludeIgnored === true || params.excludeIgnored === 'true') {
        whereClause.status = { [Op.ne]: 'ignored' };
    }
    if (params.source) whereClause.source = params.source;
    if (params.category) whereClause.category = params.category;
    if (params.reviewedHandlerId) whereClause.reviewedHandlerId = parsePositiveInt(params.reviewedHandlerId, 'reviewedHandlerId');
    if (params.assignedReviewerId) {
        if (params.assignedReviewerId === 'unassigned') {
            whereClause.assignedReviewerId = { [Op.is]: null };
        } else if (params.assignedReviewerId === 'mine') {
            throw Object.assign(new Error('assignedReviewerId=mine is not supported; use scope=mine_active or scope=mine_all'), { status: 400 });
        } else {
            whereClause.assignedReviewerId = parsePositiveInt(params.assignedReviewerId, 'assignedReviewerId');
        }
    }
    if (params.handlerGroup && params.handlerGroup !== 'all') {
        if (!HANDLER_GROUPS.has(params.handlerGroup)) {
            throw Object.assign(new Error('Invalid handlerGroup'), { status: 400 });
        }
        whereClause.reviewedHandlerDepartmentSnapshot = params.handlerGroup;
    }
    if (params.queryEmail) whereClause.queryEmail = normalizeEmail(params.queryEmail);
    const resultFilter = params.result || params.reviewResult;
    if (resultFilter) whereClause.reviewResult = normalizeReviewResult(resultFilter);
    if (params.nonNormalOnly === true || params.nonNormalOnly === 'true') {
        whereClause.reviewResult = 'failed';
    }
    const range = normalizeDateRangeParams(params);
    if (range) {
        whereClause.createdAt = { [Op.between]: [range.from, range.to] };
    }
    return whereClause;
}

function buildCaseIdentityWhere(id, accountId) {
    return {
        id: parsePositiveInt(id, 'id'),
        accountId: requireAccountId(accountId),
    };
}

function buildCaseUpdatePayload(payload, currentCase, reviewerId, now = new Date()) {
    const updates = {};
    if (payload.status !== undefined) {
        if (!CASE_STATUSES.has(payload.status)) {
            throw Object.assign(new Error('Invalid status'), { status: 400 });
        }
        updates.status = payload.status;
    }
    if (payload.reviewResult !== undefined) {
        updates.reviewResult = normalizeReviewResult(payload.reviewResult);
    }
    if (payload.reviewNotes !== undefined) {
        const notes = String(payload.reviewNotes || '').trim();
        if (notes.length > MAX_REVIEW_NOTES_LENGTH) {
            throw Object.assign(new Error(`reviewNotes must not exceed ${MAX_REVIEW_NOTES_LENGTH} characters`), { status: 400 });
        }
        updates.reviewNotes = notes || null;
    }
    const nextResult = updates.reviewResult !== undefined ? updates.reviewResult : serializeReviewResult(currentCase.reviewResult);
    const nextNotes = updates.reviewNotes !== undefined ? updates.reviewNotes : currentCase.reviewNotes;
    if (nextResult === 'failed' && !String(nextNotes || '').trim()) {
        throw Object.assign(new Error('reviewNotes is required for failed results'), { status: 400 });
    }
    const nextStatus = updates.status !== undefined ? updates.status : currentCase.status;
    const shouldAutoAssignReviewer = nextStatus !== 'ignored' && (
        updates.status === 'reviewing'
        || updates.status === 'completed'
        || updates.reviewResult !== undefined
        || updates.reviewNotes !== undefined
    );
    if (!currentCase.assignedReviewerId && shouldAutoAssignReviewer) {
        updates.assignedReviewerId = reviewerId;
        updates.assignedReviewerAt = now;
        if (updates.status === 'completed') {
            updates.autoClaimedOnComplete = true;
        }
    }
    if (updates.status === 'completed') {
        if (!nextResult) {
            throw Object.assign(new Error('reviewResult is required when completing a case'), { status: 400 });
        }
        updates.reviewedBy = reviewerId;
        updates.reviewedAt = now;
    }
    return updates;
}

function assertCanUpdateCase(row, reviewerId, payload = {}) {
    if (!row.assignedReviewerId) return;
    if (Number(row.assignedReviewerId) === Number(reviewerId)) return;
    throw Object.assign(new Error('Quality review case is claimed by another reviewer'), { status: 409 });
}

function buildCaseClaimPayload(currentCase, reviewerId, now = new Date()) {
    if (!['pending', 'reviewing'].includes(currentCase.status)) {
        throw Object.assign(new Error('Only active quality review cases can be claimed'), { status: 400 });
    }
    if (currentCase.assignedReviewerId && Number(currentCase.assignedReviewerId) !== Number(reviewerId)) {
        throw Object.assign(new Error('Quality review case is already claimed'), { status: 409 });
    }

    const updates = {
        assignedReviewerId: reviewerId,
        assignedReviewerAt: currentCase.assignedReviewerAt || now,
    };
    if (currentCase.status === 'pending') {
        updates.status = 'reviewing';
    }
    return updates;
}

function validateCandidateIntakeRequest({ source, filters = {} }) {
    if (source === SOURCES.CATEGORY_FILTER && !filters.category) {
        throw Object.assign(new Error('category is required for category filter intake'), { status: 400 });
    }
}

async function listCases(params = {}, currentUser = null) {
    const limit = parseLimit(params.limit);
    const page = params.page ? parsePositiveInt(params.page, 'page') : 1;
    const offset = (page - 1) * limit;
    const { count, rows } = await QualityReviewCase.findAndCountAll({
        where: buildCaseWhere(params, currentUser),
        include: [
            { model: MailAccount, as: 'account', attributes: ['id', 'email', 'externalCode'] },
            { model: User, as: 'reviewedHandler', attributes: ['id', 'username', 'displayName', 'role', 'department'] },
            { model: User, as: 'assignedReviewer', attributes: ['id', 'username', 'displayName', 'role', 'department'] },
            { model: User, as: 'reviewer', attributes: ['id', 'username', 'displayName', 'role', 'department'] },
        ],
        order: [['updatedAt', 'DESC']],
        limit,
        offset,
        distinct: true,
    });
    return {
        cases: rows.map(serializeCase),
        count,
        page,
        limit,
    };
}

async function getCaseDetail(id, accountId) {
    const row = await QualityReviewCase.findOne({
        where: buildCaseIdentityWhere(id, accountId),
        include: [
            { model: MailAccount, as: 'account', attributes: ['id', 'email', 'externalCode'] },
            { model: User, as: 'reviewedHandler', attributes: ['id', 'username', 'displayName', 'role', 'department'] },
            { model: User, as: 'assignedReviewer', attributes: ['id', 'username', 'displayName', 'role', 'department'] },
            { model: User, as: 'reviewer', attributes: ['id', 'username', 'displayName', 'role', 'department'] },
        ],
    });
    if (!row) {
        throw Object.assign(new Error('Quality review case not found'), { status: 404 });
    }

    const primaryEmail = await Email.findByPk(row.targetEmailId, {
        include: [{ model: User, as: 'assignee', attributes: ['id', 'username', 'displayName', 'role', 'department'] }],
    });
    const ticket = row.targetTicketId ? await EmailTicket.findByPk(row.targetTicketId, {
        include: [{ model: User, as: 'assignee', attributes: ['id', 'username', 'displayName', 'role', 'department'] }],
    }) : await findPrimaryTicket(row.targetEmailId);
    const processingEvents = await EmailProcessingEvent.findAll({
        where: { emailId: row.targetEmailId },
        include: [{ model: User, as: 'actor', attributes: ['id', 'username', 'displayName', 'role', 'department'] }],
        order: [['eventAt', 'ASC']],
        limit: 100,
    });
    const contextIds = Array.isArray(row.contextEmailIds) ? row.contextEmailIds : [];
    const contextEmails = contextIds.length > 0
        ? await Email.findAll({
            where: { id: { [Op.in]: contextIds } },
            include: [{ model: User, as: 'assignee', attributes: ['id', 'username', 'displayName', 'role', 'department'] }],
            order: [['receivedAt', 'DESC']],
        })
        : [];
    const thread = await getEmailThread(row.targetEmailId);
    const threadEmails = thread?.emails || (primaryEmail ? [primaryEmail] : []);
    const directReplies = findDirectReplies(threadEmails, row.targetEmailId);

    return {
        case: serializeCase(row),
        primaryEmail: serializeEmail(primaryEmail, {
            ticket,
            processingEvents: processingEvents.map(event => ({
                id: event.id,
                type: event.eventType,
                eventAt: event.eventAt,
                metadata: event.metadata,
                actor: serializeUser(event.actor),
            })),
        }),
        contextEmails: contextEmails.map(email => serializeEmail(email)),
        threadEmails: threadEmails.map(email => serializeEmail(email)),
        directReplies: directReplies.map(email => serializeEmail(email)),
    };
}

async function updateCase(id, payload, reviewerId, accountId) {
    const rowId = await sequelize.transaction(async (transaction) => {
        const row = await QualityReviewCase.findOne({
            where: buildCaseIdentityWhere(id, accountId),
            transaction,
            lock: transaction.LOCK.UPDATE,
        });
        if (!row) {
            throw Object.assign(new Error('Quality review case not found'), { status: 404 });
        }

        assertCanUpdateCase(row, reviewerId, payload);
        const updates = buildCaseUpdatePayload(payload, row, reviewerId);
        await row.update(updates, { transaction });
        return row.id;
    });
    return getCaseDetail(rowId, accountId);
}

async function bulkClaimCases({ accountId, caseIds = [], userId, now = new Date() }) {
    const parsedAccountId = requireAccountId(accountId);
    const ids = [...new Set((caseIds || []).map(Number).filter(Number.isInteger))];
    if (ids.length === 0) {
        throw Object.assign(new Error('caseIds is required'), { status: 400 });
    }

    return sequelize.transaction(async (transaction) => {
        const rows = await QualityReviewCase.findAll({
            where: { accountId: parsedAccountId, id: { [Op.in]: ids } },
            transaction,
            lock: transaction.LOCK.UPDATE,
        });
        const claimedIds = [];
        let skippedAlreadyClaimed = 0;
        let skippedInactive = 0;
        for (const row of rows) {
            if (!ACTIVE_STATUSES.includes(row.status)) {
                skippedInactive += 1;
                continue;
            }
            if (row.assignedReviewerId && Number(row.assignedReviewerId) !== Number(userId)) {
                skippedAlreadyClaimed += 1;
                continue;
            }
            await row.update(buildCaseClaimPayload(row, userId, now), { transaction });
            claimedIds.push(row.id);
        }
        const cases = claimedIds.length > 0 ? await QualityReviewCase.findAll({
            where: { id: { [Op.in]: claimedIds } },
            include: [
                { model: MailAccount, as: 'account', attributes: ['id', 'email', 'externalCode'] },
                { model: User, as: 'reviewedHandler', attributes: ['id', 'username', 'displayName', 'role', 'department'] },
                { model: User, as: 'assignedReviewer', attributes: ['id', 'username', 'displayName', 'role', 'department'] },
                { model: User, as: 'reviewer', attributes: ['id', 'username', 'displayName', 'role', 'department'] },
            ],
            transaction,
        }) : [];
        return {
            claimedCount: claimedIds.length,
            skippedAlreadyClaimed,
            skippedInactive,
            cases: cases.map(serializeCase),
        };
    });
}

function sanitizeClaimNextFilters(filters = {}) {
    for (const key of Object.keys(filters || {})) {
        if (CLAIM_NEXT_FORBIDDEN_FILTER_KEYS.has(key) || !CLAIM_NEXT_FILTER_KEYS.has(key)) {
            throw Object.assign(new Error(`Invalid claim-next filter: ${key}`), { status: 400 });
        }
    }
    return { ...(filters || {}) };
}

async function claimNextCases({ accountId, filters = {}, limit = 10, userId, now = new Date() }) {
    const parsedAccountId = requireAccountId(accountId);
    const parsedLimit = Math.min(parsePositiveInt(limit, 'limit'), MAX_CLAIM_NEXT_LIMIT);
    const safeFilters = sanitizeClaimNextFilters(filters);
    const whereClause = buildCaseWhere({
        accountId: parsedAccountId,
        ...safeFilters,
        scope: 'unassigned',
        limit: undefined,
    }, { id: userId });
    const rows = await QualityReviewCase.findAll({
        where: whereClause,
        order: [['priority', 'DESC'], ['createdAt', 'ASC'], ['id', 'ASC']],
        limit: parsedLimit,
    });
    return bulkClaimCases({
        accountId: parsedAccountId,
        caseIds: rows.map(row => row.id),
        userId,
        now,
    });
}

function getDefaultRange() {
    const now = new Date();
    return {
        from: new Date(now.getFullYear(), now.getMonth(), 1),
        to: now,
    };
}

function parseOptionalDateRange(params = {}) {
    if (!params.from && !params.to && !params.receivedFrom && !params.receivedTo) return getDefaultRange();
    return normalizeDateRangeParams(params);
}

function parseStatsDateRange(params = {}) {
    if (!params.from && !params.to) return null;
    return normalizeDateRangeParams(params);
}

function buildOptionalDateCondition(fieldName, range) {
    return range ? { [fieldName]: { [Op.between]: [range.from, range.to] } } : {};
}

function isWithinOptionalRange(value, range) {
    if (!range) return Boolean(value);
    if (!value) return false;
    const date = new Date(value);
    return date >= range.from && date <= range.to;
}

async function getOverview({ accountId, from, to, userId }) {
    const parsedAccountId = requireAccountId(accountId);
    const range = parseOptionalDateRange({ from, to });
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayEnd = new Date();
    todayEnd.setHours(23, 59, 59, 999);
    const base = { accountId: parsedAccountId };
    const [pending, unassigned, mineActive, mineCompletedToday, completed, failed] = await Promise.all([
        QualityReviewCase.count({ where: { ...base, status: { [Op.in]: ACTIVE_STATUSES } } }),
        QualityReviewCase.count({ where: { ...base, status: { [Op.in]: ACTIVE_STATUSES }, assignedReviewerId: { [Op.is]: null } } }),
        QualityReviewCase.count({ where: { ...base, status: { [Op.in]: ACTIVE_STATUSES }, assignedReviewerId: userId } }),
        QualityReviewCase.count({ where: { ...base, status: 'completed', assignedReviewerId: userId, reviewedAt: { [Op.between]: [todayStart, todayEnd] } } }),
        QualityReviewCase.count({ where: { ...base, status: 'completed', reviewedAt: { [Op.between]: [range.from, range.to] } } }),
        QualityReviewCase.count({ where: { ...base, status: 'completed', reviewResult: 'failed', reviewedAt: { [Op.between]: [range.from, range.to] } } }),
    ]);
    return {
        range: { from: range.from.toISOString(), to: range.to.toISOString() },
        accountId: parsedAccountId,
        pending,
        unassigned,
        mineActive,
        mineCompletedToday,
        completed,
        failed,
        failedRate: completed > 0 ? failed / completed : 0,
    };
}

async function getStats({ accountId, businessScope = 'single', from, to, handlerGroup = 'agent', reviewerId } = {}) {
    const range = parseStatsDateRange({ from, to });
    const accountWhere = {};
    if (businessScope === 'single') {
        accountWhere.accountId = requireAccountId(accountId);
    } else if (businessScope !== 'all') {
        throw Object.assign(new Error('Invalid businessScope'), { status: 400 });
    }
    const handlerWhere = {};
    if (handlerGroup && handlerGroup !== 'all') {
        if (!HANDLER_GROUPS.has(handlerGroup)) throw Object.assign(new Error('Invalid handlerGroup'), { status: 400 });
        handlerWhere.reviewedHandlerDepartmentSnapshot = handlerGroup;
    }
    const reviewerFilter = reviewerId ? { assignedReviewerId: parsePositiveInt(reviewerId, 'reviewerId') } : {};
    const reviewedWhere = {
        ...accountWhere,
        ...handlerWhere,
        status: { [Op.ne]: 'ignored' },
        ...buildOptionalDateCondition('createdAt', range),
    };

    const reviewerRows = await QualityReviewCase.findAll({
        where: {
            ...accountWhere,
            ...handlerWhere,
            ...reviewerFilter,
            assignedReviewerId: reviewerFilter.assignedReviewerId || { [Op.ne]: null },
        },
        include: [{ model: User, as: 'assignedReviewer', attributes: ['id', 'username', 'displayName', 'role', 'department'] }],
        attributes: ['id', 'assignedReviewerId', 'assignedReviewerAt', 'reviewedAt', 'reviewResult', 'status', 'autoClaimedOnComplete'],
    });
    const reviewerWorkload = buildReviewerWorkload(reviewerRows, range);

    const handlerRows = await QualityReviewCase.findAll({
        where: reviewedWhere,
        include: [{ model: User, as: 'reviewedHandler', attributes: ['id', 'username', 'displayName', 'role', 'department'] }],
        attributes: ['id', 'reviewedHandlerId', 'reviewResult', 'reviewedAt', 'status', 'category'],
    });
    const handlerQuality = buildHandlerQuality(handlerRows, range);

    return {
        range: range ? { from: range.from.toISOString(), to: range.to.toISOString() } : { from: null, to: null },
        reviewerWorkload,
        handlerQuality,
    };
}

function buildReviewerWorkload(rows, range) {
    const reviewerMap = new Map();
    for (const row of rows) {
        const id = row.assignedReviewerId;
        if (!id) continue;
        if (!reviewerMap.has(id)) {
            reviewerMap.set(id, {
                reviewerId: id,
                reviewerName: row.assignedReviewer?.displayName || row.assignedReviewer?.username || String(id),
                claimedCount: 0,
                completedCount: 0,
                activeCount: 0,
                passedCount: 0,
                failedCount: 0,
                autoClaimCompletedCount: 0,
            });
        }
        const item = reviewerMap.get(id);
        if (isWithinOptionalRange(row.assignedReviewerAt, range)) item.claimedCount += 1;
        if (ACTIVE_STATUSES.includes(row.status)) item.activeCount += 1;
        if (row.status === 'completed' && isWithinOptionalRange(row.reviewedAt, range)) {
            item.completedCount += 1;
            if (serializeReviewResult(row.reviewResult) === 'passed') item.passedCount += 1;
            if (serializeReviewResult(row.reviewResult) === 'failed') item.failedCount += 1;
            if (row.autoClaimedOnComplete) item.autoClaimCompletedCount += 1;
        }
    }
    return [...reviewerMap.values()];
}

function buildHandlerQuality(rows, range) {
    const handlerMap = new Map();
    for (const row of rows) {
        const id = row.reviewedHandlerId || 0;
        if (!handlerMap.has(id)) {
            handlerMap.set(id, {
                handlerId: row.reviewedHandlerId,
                handlerName: row.reviewedHandler?.displayName || row.reviewedHandler?.username || '未分配',
                reviewedCount: 0,
                passedCount: 0,
                failedCount: 0,
                categoryCounts: new Map(),
            });
        }
        const item = handlerMap.get(id);
        item.reviewedCount += 1;
        if (row.status === 'completed' && isWithinOptionalRange(row.reviewedAt, range)) {
            if (serializeReviewResult(row.reviewResult) === 'passed') item.passedCount += 1;
            if (serializeReviewResult(row.reviewResult) === 'failed') item.failedCount += 1;
        }
        if (row.category) {
            item.categoryCounts.set(row.category, (item.categoryCounts.get(row.category) || 0) + 1);
        }
    }
    return [...handlerMap.values()].map(item => {
        const completedCount = item.passedCount + item.failedCount;
        return {
            handlerId: item.handlerId,
            handlerName: item.handlerName,
            reviewedCount: item.reviewedCount,
            passedCount: item.passedCount,
            failedCount: item.failedCount,
            passedRate: completedCount > 0 ? item.passedCount / completedCount : 0,
            failedRate: completedCount > 0 ? item.failedCount / completedCount : 0,
            topCategories: [...item.categoryCounts.entries()]
                .sort((a, b) => b[1] - a[1])
                .slice(0, 5)
                .map(([category, count]) => ({ category, count })),
        };
    });
}

async function claimCase(id, userId, accountId, now = new Date()) {
    const rowId = await sequelize.transaction(async (transaction) => {
        const row = await QualityReviewCase.findOne({
            where: buildCaseIdentityWhere(id, accountId),
            transaction,
            lock: transaction.LOCK.UPDATE,
        });
        if (!row) {
            throw Object.assign(new Error('Quality review case not found'), { status: 404 });
        }

        await row.update(buildCaseClaimPayload(row, userId, now), { transaction });
        return row.id;
    });
    return getCaseDetail(rowId, accountId);
}

async function listBatches(params = {}) {
    const limit = parseLimit(params.limit);
    const page = params.page ? parsePositiveInt(params.page, 'page') : 1;
    const whereClause = { accountId: requireAccountId(params.accountId) };
    if (params.source) whereClause.source = params.source;
    const { count, rows } = await QualityReviewBatch.findAndCountAll({
        where: whereClause,
        include: [
            { model: MailAccount, as: 'account', attributes: ['id', 'email', 'externalCode'] },
            { model: User, as: 'creator', attributes: ['id', 'username', 'displayName', 'role', 'department'] },
        ],
        order: [['createdAt', 'DESC']],
        limit,
        offset: (page - 1) * limit,
    });
    return {
        batches: rows.map(row => ({
            id: Number(row.id),
            source: row.source,
            account: serializeAccount(row.account),
            createdBy: serializeUser(row.creator),
            filters: row.filters,
            candidateCount: row.candidateCount,
            createdCount: row.createdCount,
            updatedCount: row.updatedCount,
            skippedDuplicateCount: row.skippedDuplicateCount,
            cooldownSkippedCount: row.cooldownSkippedCount,
            outcomeSummary: row.outcomeSummary,
            status: row.status,
            error: row.error,
            createdAt: row.createdAt,
        })),
        count,
        page,
        limit,
    };
}

async function listReviewers() {
    const rows = await User.findAll({
        where: {
            department: 'support',
        },
        attributes: ['id', 'username', 'displayName', 'role', 'department'],
        order: [['displayName', 'ASC']],
    });
    return { reviewers: rows.map(serializeUser) };
}

function escapeCsvValue(value) {
    if (value === null || value === undefined) return '';
    const text = String(value);
    if (!/[",\n\r]/.test(text)) return text;
    return `"${text.replace(/"/g, '""')}"`;
}

async function getCategoryLabelMap() {
    const rows = await EmailCategory.findAll({
        attributes: ['name', 'displayName'],
        raw: true,
    });
    return Object.fromEntries(rows.map(row => [row.name, row.displayName || row.name]));
}

function formatTopCategories(topCategories = [], categoryLabels = {}) {
    return topCategories
        .map(item => `${categoryLabels[item.category] || item.category}:${item.count}`)
        .join('; ');
}

function buildStatsCsv(stats, categoryLabels = {}) {
    const lines = [];
    lines.push(['统计类型', '人员ID', '人员', '接单数', '完成数', '待完成', '通过数', '不通过数', '自动接单即完成', '通过率'].map(escapeCsvValue).join(','));
    for (const row of stats.reviewerWorkload || []) {
        lines.push([
            '质检人工作量',
            row.reviewerId,
            row.reviewerName,
            row.claimedCount,
            row.completedCount,
            row.activeCount,
            row.passedCount,
            row.failedCount,
            row.autoClaimCompletedCount,
            row.completedCount > 0 ? (row.passedCount / row.completedCount).toFixed(4) : '0',
        ].map(escapeCsvValue).join(','));
    }
    lines.push('');
    lines.push(['统计类型', '人员ID', '人员', '被质检量', '通过数', '不通过数', '通过率', '不通过率', '主要问题类型'].map(escapeCsvValue).join(','));
    for (const row of stats.handlerQuality || []) {
        lines.push([
            '客服质量',
            row.handlerId || '',
            row.handlerName,
            row.reviewedCount,
            row.passedCount,
            row.failedCount,
            Number(row.passedRate || 0).toFixed(4),
            Number(row.failedRate || 0).toFixed(4),
            formatTopCategories(row.topCategories || [], categoryLabels),
        ].map(escapeCsvValue).join(','));
    }
    return `\uFEFF${lines.join('\n')}`;
}

module.exports = {
    SOURCES,
    MAX_DATE_SPAN_DAYS,
    MAX_SAMPLE_SIZE,
    MAX_CANDIDATE_COUNT,
    createFromExternalEmailCheck,
    createManualBatch,
    createFromCandidateFilter,
    searchCandidates,
    listCases,
    getCaseDetail,
    updateCase,
    claimCase,
    bulkClaimCases,
    claimNextCases,
    getOverview,
    getStats,
    getCategoryLabelMap,
    buildStatsCsv,
    listReviewers,
    listBatches,
    _internal: {
        normalizeReviewResult,
        serializeReviewResult,
        canonicalizeTargets,
        buildCandidateQuery,
        buildExcludeSpamConditions,
        buildReviewableReplyCondition,
        buildDirectReplyExistsCondition,
        buildTicketExistsCondition,
        buildCaseWhere,
        buildCaseIdentityWhere,
        buildCaseUpdatePayload,
        buildCaseClaimPayload,
        assertCanUpdateCase,
        sanitizeClaimNextFilters,
        getReviewedHandlerDepartmentSnapshot,
        parseStatsDateRange,
        buildOptionalDateCondition,
        isWithinOptionalRange,
        buildReviewerWorkload,
        buildHandlerQuality,
        buildStatsCsv,
        formatTopCategories,
        claimCase,
        findDirectReplies,
        validateCandidateIntakeRequest,
        validateDateRange,
        isDateOnly,
    },
};
