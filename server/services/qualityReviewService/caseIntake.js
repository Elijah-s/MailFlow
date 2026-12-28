const { Op } = require('sequelize');
const {
    sequelize,
    QualityReviewBatch,
    QualityReviewCase,
    Email,
    EmailTicket,
    User,
} = require('../../models');
const {
    SOURCES,
    MAX_SAMPLE_SIZE,
    MAX_CANDIDATE_COUNT,
    TERMINAL_STATUSES,
    OPEN_STATUSES,
    TERMINAL_COOLDOWN_DAYS,
    BALANCED_RANDOM_STRATEGY,
    HANDLER_GROUPS,
    requireAccountId,
    requireOperationalAccountId,
    parsePositiveInt,
    parseLimit,
    parseOffset,
    validateDateRange,
    normalizeDateRangeParams,
    buildSourceMetadata,
    buildEmptyOutcomeSummary,
    buildTicketExistsCondition,
    buildCandidateHandlerDepartmentCondition,
    buildExcludeSpamConditions,
    buildReviewableReplyCondition,
    pushOutcome,
    serializeEmail,
    findPrimaryTicket,
    loadPrimaryTicketsByEmailIds,
    loadContextEmails,
    getReviewedHandlerId,
    getReviewedHandlerDepartmentSnapshot,
    getUserDisplayName,
    selectBalancedCandidateRows,
} = require('./shared');

const INTAKE_EMAIL_ATTRIBUTES = [
    'id',
    'accountId',
    'direction',
    'from',
    'receivedAt',
    'category',
    'assignedTo',
];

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
    const parsedAccountId = requireAccountId(accountId);
    return sequelize.transaction(async (transaction) => {
        await requireOperationalAccountId(parsedAccountId, { transaction, lock: transaction.LOCK?.UPDATE });
        const batch = await QualityReviewBatch.create({
            source: SOURCES.EXTERNAL_EMAIL_CHECK,
            accountId: parsedAccountId,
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
            attributes: INTAKE_EMAIL_ATTRIBUTES,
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
                    attributes: INTAKE_EMAIL_ATTRIBUTES,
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
        await requireOperationalAccountId(parsedAccountId, { transaction, lock: transaction.LOCK?.UPDATE });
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
    const parsedAccountId = await requireOperationalAccountId(accountId);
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
    const parsedAccountId = await requireOperationalAccountId(accountId);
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

    const order = source === SOURCES.RANDOM_SAMPLE ? [['receivedAt', 'DESC']] : [['receivedAt', 'DESC']];
    const candidateRows = await Email.findAll({
        where: whereClause,
        include: filterIncludes,
        attributes: ['id', 'receivedAt'],
        group: ['Email.id', 'Email.receivedAt'],
        order,
        limit: source === SOURCES.RANDOM_SAMPLE ? Math.min(candidateCount, MAX_CANDIDATE_COUNT) : limit,
        subQuery: false,
        raw: true,
    });
    const candidateEmailIds = candidateRows.map(row => Number(row.id)).filter(Number.isInteger);
    const emails = candidateEmailIds.length > 0 ? await Email.findAll({
        where: { id: { [Op.in]: candidateEmailIds } },
        attributes: INTAKE_EMAIL_ATTRIBUTES,
        include: [{ model: User, as: 'assignee', attributes: ['id', 'username', 'displayName', 'role', 'department'] }],
        order: [['receivedAt', 'DESC']],
    }) : [];
    const emailsById = new Map(emails.map(email => [Number(email.id), email]));
    const orderedCandidateEmails = candidateEmailIds.map(id => emailsById.get(id)).filter(Boolean);
    const ticketsByEmailId = await loadPrimaryTicketsByEmailIds(orderedCandidateEmails.map(email => email.id));
    let orderedEmails = orderedCandidateEmails.slice(0, limit);
    let samplingMetadata = null;

    if (source === SOURCES.RANDOM_SAMPLE) {
        const range = normalizeDateRangeParams(filters);
        const candidateItems = orderedCandidateEmails.map(email => {
            const ticket = ticketsByEmailId.get(email.id) || null;
            const reviewedHandlerId = getReviewedHandlerId(email, ticket);
            const handlerUser = ticket?.assignee || email.assignee || null;
            return {
                email,
                reviewedHandlerId,
                reviewedHandlerName: getUserDisplayName(handlerUser),
            };
        });
        const reviewedHandlerIds = [...new Set(candidateItems.map(item => Number(item.reviewedHandlerId)).filter(Number.isInteger))];
        const existingCounts = new Map();
        if (range && reviewedHandlerIds.length > 0) {
            const existingRows = await QualityReviewCase.findAll({
                where: {
                    accountId: parsedAccountId,
                    status: { [Op.ne]: 'ignored' },
                    reviewedHandlerId: { [Op.in]: reviewedHandlerIds },
                    latestMatchedEmailAt: { [Op.between]: [range.from, range.to] },
                    ...(filters.handlerGroup && filters.handlerGroup !== 'all' ? { reviewedHandlerDepartmentSnapshot: filters.handlerGroup } : {}),
                },
                attributes: ['reviewedHandlerId'],
            });
            for (const row of existingRows) {
                const handlerId = Number(row.reviewedHandlerId);
                existingCounts.set(handlerId, (existingCounts.get(handlerId) || 0) + 1);
            }
        }
        const { selected, handlerDistribution } = selectBalancedCandidateRows({
            candidates: candidateItems,
            existingCounts,
            limit,
        });
        orderedEmails = selected.map(item => item.email);
        samplingMetadata = {
            strategy: BALANCED_RANDOM_STRATEGY,
            loadDateField: 'latestMatchedEmailAt',
            handlerDistribution,
        };
    }

    return sequelize.transaction(async (transaction) => {
        await requireOperationalAccountId(parsedAccountId, { transaction, lock: transaction.LOCK?.UPDATE });
        const batch = await QualityReviewBatch.create({
            source,
            accountId: parsedAccountId,
            createdBy: userId,
            filters: {
                ...filters,
                sampleSize: source === SOURCES.RANDOM_SAMPLE ? limit : undefined,
                sampling: samplingMetadata || undefined,
            },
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

function validateCandidateIntakeRequest({ source, filters = {} }) {
    if (source === SOURCES.CATEGORY_FILTER && !filters.category) {
        throw Object.assign(new Error('category is required for category filter intake'), { status: 400 });
    }
}

module.exports = {
    createFromExternalEmailCheck,
    createManualBatch,
    createFromCandidateFilter,
    searchCandidates,
    canonicalizeTargets,
    buildCandidateQuery,
    validateCandidateIntakeRequest,
};
