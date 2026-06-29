const { Op, fn, col, where } = require('sequelize');
const {
    sequelize,
    QualityReviewBatch,
    QualityReviewCase,
    MailAccount,
    Email,
    EmailTicket,
    EmailProcessingEvent,
    User,
} = require('../models');

const SOURCES = Object.freeze({
    EXTERNAL_EMAIL_CHECK: 'external_email_check',
    MANUAL_BATCH: 'manual_batch',
    RANDOM_SAMPLE: 'random_sample',
    CATEGORY_FILTER: 'category_filter',
});

const CASE_STATUSES = new Set(['pending', 'reviewing', 'completed', 'ignored']);
const TERMINAL_STATUSES = new Set(['completed', 'ignored']);
const OPEN_STATUSES = ['pending', 'reviewing'];
const REVIEW_RESULTS = new Set(['normal', 'support_issue', 'policy_issue', 'other']);
const NON_NORMAL_RESULTS = new Set(['support_issue', 'policy_issue', 'other']);
const MAX_REVIEW_NOTES_LENGTH = 5000;
const MAX_DATE_SPAN_DAYS = 31;
const MAX_SAMPLE_SIZE = 200;
const MAX_CANDIDATE_COUNT = 5000;
const TERMINAL_COOLDOWN_DAYS = 30;
const DEFAULT_PAGE_LIMIT = 20;
const MAX_PAGE_LIMIT = 100;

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
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
        throw Object.assign(new Error(`${fieldName} must be a valid date`), { status: 400 });
    }
    return date;
}

function validateDateRange(receivedFrom, receivedTo) {
    const from = parseDate(receivedFrom, 'receivedFrom');
    const to = parseDate(receivedTo, 'receivedTo');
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

function addTicketInclude(include) {
    if (!include.some(item => item.as === 'tickets')) {
        include.push({ model: EmailTicket, as: 'tickets', attributes: [], required: false });
    }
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
    if (!email) return null;
    return {
        id: email.id,
        accountId: email.accountId,
        subject: email.subject,
        from: email.from,
        fromName: email.fromName,
        receivedAt: email.receivedAt,
        category: email.category,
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
        reviewResult: row.reviewResult,
        reviewNotes: row.reviewNotes,
        reviewer: serializeUser(row.reviewer),
        reviewedAt: row.reviewedAt,
        lastMatchedAt: row.lastMatchedAt,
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
            include: [{ model: EmailTicket, as: 'tickets', limit: 1, separate: true, order: [['id', 'ASC']] }],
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
            include: [{ model: Email, as: 'email' }],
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
    if (filters.category) {
        if (includeTicketCategory) {
            andConditions.push({
                [Op.or]: [
                    { category: filters.category },
                    { '$tickets.category$': filters.category },
                ],
            });
            addTicketInclude(include);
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
                { '$tickets.assignedTo$': handlerId },
            ],
        });
        addTicketInclude(include);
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
    const count = await Email.count({ where: whereClause, include: filterIncludes, distinct: true, col: 'Email.id' });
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
    const candidateCount = await Email.count({ where: whereClause, include: filterIncludes, distinct: true, col: 'Email.id' });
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

function buildCaseWhere(params = {}) {
    const whereClause = {};
    whereClause.accountId = requireAccountId(params.accountId);
    if (params.status) whereClause.status = params.status;
    if (params.source) whereClause.source = params.source;
    if (params.category) whereClause.category = params.category;
    if (params.reviewedHandlerId) whereClause.reviewedHandlerId = parsePositiveInt(params.reviewedHandlerId, 'reviewedHandlerId');
    if (params.queryEmail) whereClause.queryEmail = normalizeEmail(params.queryEmail);
    if (params.reviewResult) whereClause.reviewResult = params.reviewResult;
    if (params.nonNormalOnly === true || params.nonNormalOnly === 'true') {
        whereClause.reviewResult = { [Op.in]: [...NON_NORMAL_RESULTS] };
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
        if (payload.reviewResult !== null && !REVIEW_RESULTS.has(payload.reviewResult)) {
            throw Object.assign(new Error('Invalid reviewResult'), { status: 400 });
        }
        updates.reviewResult = payload.reviewResult;
    }
    if (payload.reviewNotes !== undefined) {
        const notes = String(payload.reviewNotes || '').trim();
        if (notes.length > MAX_REVIEW_NOTES_LENGTH) {
            throw Object.assign(new Error(`reviewNotes must not exceed ${MAX_REVIEW_NOTES_LENGTH} characters`), { status: 400 });
        }
        updates.reviewNotes = notes || null;
    }
    const nextResult = updates.reviewResult !== undefined ? updates.reviewResult : currentCase.reviewResult;
    const nextNotes = updates.reviewNotes !== undefined ? updates.reviewNotes : currentCase.reviewNotes;
    if (NON_NORMAL_RESULTS.has(nextResult) && !String(nextNotes || '').trim()) {
        throw Object.assign(new Error('reviewNotes is required for non-normal results'), { status: 400 });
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

function validateCandidateIntakeRequest({ source, filters = {} }) {
    if (source === SOURCES.CATEGORY_FILTER && !filters.category) {
        throw Object.assign(new Error('category is required for category filter intake'), { status: 400 });
    }
}

async function listCases(params = {}) {
    const limit = parseLimit(params.limit);
    const page = params.page ? parsePositiveInt(params.page, 'page') : 1;
    const offset = (page - 1) * limit;
    const { count, rows } = await QualityReviewCase.findAndCountAll({
        where: buildCaseWhere(params),
        include: [
            { model: MailAccount, as: 'account', attributes: ['id', 'email', 'externalCode'] },
            { model: User, as: 'reviewedHandler', attributes: ['id', 'username', 'displayName', 'role', 'department'] },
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
    };
}

async function updateCase(id, payload, reviewerId, accountId) {
    const row = await QualityReviewCase.findOne({ where: buildCaseIdentityWhere(id, accountId) });
    if (!row) {
        throw Object.assign(new Error('Quality review case not found'), { status: 404 });
    }

    const updates = buildCaseUpdatePayload(payload, row, reviewerId);

    await row.update(updates);
    return getCaseDetail(row.id, accountId);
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
    listBatches,
    _internal: {
        canonicalizeTargets,
        buildCandidateQuery,
        buildCaseWhere,
        buildCaseIdentityWhere,
        buildCaseUpdatePayload,
        validateCandidateIntakeRequest,
        validateDateRange,
    },
};
