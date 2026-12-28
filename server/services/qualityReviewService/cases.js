const { Op } = require('sequelize');
const {
    sequelize,
    QualityReviewCase,
    MailAccount,
    Email,
    EmailTicket,
    EmailProcessingEvent,
    User,
} = require('../../models');
const { getEmailThread } = require('../emailThreadService');
const {
    CASE_STATUSES,
    ACTIVE_STATUSES,
    HANDLER_GROUPS,
    CLAIM_NEXT_FILTER_KEYS,
    CLAIM_NEXT_FORBIDDEN_FILTER_KEYS,
    MAX_REVIEW_NOTES_LENGTH,
    MAX_CLAIM_NEXT_LIMIT,
    QUALITY_REVIEW_THREAD_ATTRIBUTES,
    normalizeReviewResult,
    serializeReviewResult,
    normalizeEmail,
    requireAccountId,
    requireOperationalAccountId,
    parsePositiveInt,
    parseLimit,
    getCaseDateField,
    normalizeDateRangeParams,
    buildOperationalCaseIncludes,
    serializeUser,
    serializeEmail,
    findDirectReplies,
    serializeCase,
    findPrimaryTicket,
} = require('./shared');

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
        whereClause[getCaseDateField(params)] = { [Op.between]: [range.from, range.to] };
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

function assertCanUpdateCase(row, reviewerId) {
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

async function listCases(params = {}, currentUser = null) {
    await requireOperationalAccountId(params.accountId);
    const limit = parseLimit(params.limit);
    const page = params.page ? parsePositiveInt(params.page, 'page') : 1;
    const offset = (page - 1) * limit;
    const { count, rows } = await QualityReviewCase.findAndCountAll({
        where: buildCaseWhere(params, currentUser),
        include: buildOperationalCaseIncludes([
            { model: User, as: 'reviewedHandler', attributes: ['id', 'username', 'displayName', 'role', 'department'] },
            { model: User, as: 'assignedReviewer', attributes: ['id', 'username', 'displayName', 'role', 'department'] },
            { model: User, as: 'reviewer', attributes: ['id', 'username', 'displayName', 'role', 'department'] },
        ]),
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

function buildHandlerUserWhere(handlerGroup = 'agent') {
    if (!HANDLER_GROUPS.has(handlerGroup)) {
        throw Object.assign(new Error('Invalid handlerGroup'), { status: 400 });
    }
    if (handlerGroup === 'all') {
        return { department: { [Op.in]: ['agent', 'support'] } };
    }
    return { department: handlerGroup };
}

function buildCaseWhereWithoutHandlerFilter(params = {}) {
    const filters = { ...params };
    delete filters.page;
    delete filters.limit;
    delete filters.reviewedHandlerId;
    return buildCaseWhere(filters);
}

function buildCaseWhereWithoutPagination(params = {}) {
    const filters = { ...params };
    delete filters.page;
    delete filters.limit;
    return buildCaseWhere(filters);
}

async function listReviewedHandlers(params = {}) {
    await requireOperationalAccountId(params.accountId);
    const handlerGroup = params.handlerGroup || 'agent';
    const users = await User.findAll({
        where: buildHandlerUserWhere(handlerGroup),
        attributes: ['id', 'username', 'displayName', 'role', 'department'],
        order: [['displayName', 'ASC'], ['username', 'ASC']],
    });
    const userIds = users.map(user => Number(user.id)).filter(Number.isInteger);
    const counts = new Map(userIds.map(id => [id, { reviewedCount: 0, passedCount: 0, failedCount: 0 }]));
    if (userIds.length > 0) {
        const rows = await QualityReviewCase.findAll({
            where: {
                ...buildCaseWhereWithoutHandlerFilter(params),
                reviewedHandlerId: { [Op.in]: userIds },
            },
            attributes: ['reviewedHandlerId', 'status', 'reviewResult'],
        });
        for (const row of rows) {
            const handlerId = Number(row.reviewedHandlerId);
            const item = counts.get(handlerId);
            if (!item) continue;
            item.reviewedCount += 1;
            if (row.status === 'completed') {
                const result = serializeReviewResult(row.reviewResult);
                if (result === 'passed') item.passedCount += 1;
                if (result === 'failed') item.failedCount += 1;
            }
        }
    }

    return {
        handlers: users.map(user => {
            const count = counts.get(Number(user.id)) || { reviewedCount: 0, passedCount: 0, failedCount: 0 };
            return {
                id: Number(user.id),
                username: user.username,
                displayName: user.displayName,
                role: user.role,
                department: user.department,
                ...count,
            };
        }).sort((left, right) => {
            const leftTotal = left.reviewedCount;
            const rightTotal = right.reviewedCount;
            if (leftTotal !== rightTotal) return rightTotal - leftTotal;
            return (left.displayName || left.username).localeCompare(right.displayName || right.username, 'zh-Hans-CN');
        }),
    };
}

async function getCaseSummary(params = {}) {
    await requireOperationalAccountId(params.accountId);
    const rows = await QualityReviewCase.findAll({
        where: buildCaseWhereWithoutPagination(params),
        attributes: ['status', 'reviewResult'],
    });
    let passed = 0;
    let failed = 0;
    for (const row of rows) {
        if (row.status !== 'completed') continue;
        const result = serializeReviewResult(row.reviewResult);
        if (result === 'passed') passed += 1;
        if (result === 'failed') failed += 1;
    }
    const completed = passed + failed;
    return {
        total: rows.length,
        passed,
        failed,
        failedRate: completed > 0 ? failed / completed : 0,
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
            attributes: QUALITY_REVIEW_THREAD_ATTRIBUTES,
            order: [['receivedAt', 'DESC']],
        })
        : [];
    const thread = await getEmailThread(row.targetEmailId, { attributes: QUALITY_REVIEW_THREAD_ATTRIBUTES });
    const threadEmails = thread?.emails || (primaryEmail ? [primaryEmail] : []);
    const directReplyRefs = findDirectReplies(threadEmails, row.targetEmailId);
    const directReplyIds = directReplyRefs.map(email => email.id);
    const directReplyRows = directReplyIds.length > 0
        ? await Email.findAll({
            where: { id: { [Op.in]: directReplyIds } },
            include: [{ model: User, as: 'sender', attributes: ['id', 'username', 'displayName', 'role', 'department'] }],
        })
        : [];
    const directReplyMap = new Map(directReplyRows.map(email => [Number(email.id), email]));
    const directReplies = directReplyRefs.map(email => directReplyMap.get(Number(email.id)) || email);

    return {
        case: serializeCase(row),
        primaryEmail: serializeEmail(primaryEmail, {
            ticket,
            bodyMode: 'readable',
            includeHtmlBody: false,
            processingEvents: processingEvents.map(event => ({
                id: event.id,
                type: event.eventType,
                eventAt: event.eventAt,
                metadata: event.metadata,
                actor: serializeUser(event.actor),
            })),
        }),
        contextEmails: contextEmails.map(email => serializeEmail(email, { bodyMode: 'preview', includeHtmlBody: false })),
        threadEmails: threadEmails.map(email => serializeEmail(email, { bodyMode: 'preview', includeHtmlBody: false })),
        directReplies: directReplies.map(email => serializeEmail(email, { bodyMode: 'readable', includeHtmlBody: false })),
    };
}

async function updateCase(id, payload, reviewerId, accountId) {
    const rowId = await sequelize.transaction(async (transaction) => {
        await requireOperationalAccountId(accountId, { transaction, lock: transaction.LOCK?.UPDATE });
        const row = await QualityReviewCase.findOne({
            where: buildCaseIdentityWhere(id, accountId),
            transaction,
            lock: transaction.LOCK?.UPDATE,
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
        await requireOperationalAccountId(parsedAccountId, { transaction, lock: transaction.LOCK?.UPDATE });
        const rows = await QualityReviewCase.findAll({
            where: { accountId: parsedAccountId, id: { [Op.in]: ids } },
            transaction,
            lock: transaction.LOCK?.UPDATE,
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
    const parsedAccountId = await requireOperationalAccountId(accountId);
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

async function claimCase(id, userId, accountId, now = new Date()) {
    const rowId = await sequelize.transaction(async (transaction) => {
        await requireOperationalAccountId(accountId, { transaction, lock: transaction.LOCK?.UPDATE });
        const row = await QualityReviewCase.findOne({
            where: buildCaseIdentityWhere(id, accountId),
            transaction,
            lock: transaction.LOCK?.UPDATE,
        });
        if (!row) {
            throw Object.assign(new Error('Quality review case not found'), { status: 404 });
        }

        await row.update(buildCaseClaimPayload(row, userId, now), { transaction });
        return row.id;
    });
    return getCaseDetail(rowId, accountId);
}

module.exports = {
    listCases,
    listReviewedHandlers,
    getCaseSummary,
    getCaseDetail,
    updateCase,
    claimCase,
    bulkClaimCases,
    claimNextCases,
    buildCaseWhere,
    buildCaseIdentityWhere,
    buildCaseUpdatePayload,
    buildCaseClaimPayload,
    assertCanUpdateCase,
    sanitizeClaimNextFilters,
};
