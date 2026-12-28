const { Op, fn, col, where, literal } = require('sequelize');
const {
    sequelize,
    MailAccount,
    Email,
    EmailTicket,
    User,
} = require('../../models');
const { stripHtml } = require('../../utils/translationText');
const {
    assertMailAccountOperational,
} = require('../mailAccountLifecycleService');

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
const QUALITY_REVIEW_READABLE_BODY_MAX_CHARS = 120 * 1024;
const QUALITY_REVIEW_PREVIEW_MAX_CHARS = 300;
const QUALITY_REVIEW_THREAD_ATTRIBUTES = [
    'id',
    'messageId',
    'rfcInReplyTo',
    'rfcReferences',
    'accountId',
    'folder',
    'subject',
    'from',
    'fromName',
    'to',
    'cc',
    'direction',
    'replyTo',
    'receivedAt',
    'category',
    'handlingStatus',
    'status',
    'isReplied',
    'isForwarded',
    'assignedTo',
    'sentBy',
    'preview',
];
const { SPAM_FOLDER_KEYWORDS } = require('../../utils/manualSpamDecision');
const SPAM_CATEGORY_NAMES = ['spam', 'junk', '垃圾邮件', '垃圾'];
const SPAM_FOLDER_PATTERNS = SPAM_FOLDER_KEYWORDS;
const ACTIVE_STATUSES = ['pending', 'reviewing'];
const HANDLER_GROUPS = new Set(['agent', 'support', 'all']);
const CLAIM_NEXT_FILTER_KEYS = new Set(['source', 'category', 'handlerGroup', 'from', 'to', 'reviewedHandlerId', 'result']);
const CLAIM_NEXT_FORBIDDEN_FILTER_KEYS = new Set(['status', 'scope', 'assignedReviewerId', 'excludeIgnored', 'page', 'limit']);
const CASE_DATE_FIELDS = new Set(['createdAt', 'reviewedAt']);
const BALANCED_RANDOM_STRATEGY = 'balanced_by_handler';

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

function requireAccountId(value) {
    return parsePositiveInt(value, 'accountId');
}

async function requireOperationalAccountId(value, options = {}) {
    const accountId = requireAccountId(value);
    const account = await MailAccount.findByPk(accountId, {
        transaction: options.transaction || null,
        lock: options.lock || undefined,
    });
    assertMailAccountOperational(account);
    return accountId;
}

function buildOperationalAccountInclude() {
    return {
        model: MailAccount,
        as: 'account',
        attributes: ['id', 'email', 'externalCode'],
        where: { removedAt: null },
        required: true,
    };
}

function buildOperationalCaseIncludes(extraIncludes = []) {
    return [
        buildOperationalAccountInclude(),
        ...extraIncludes,
    ];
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

function getCaseDateField(params = {}) {
    if (!params.dateField) return 'createdAt';
    if (CASE_DATE_FIELDS.has(params.dateField)) return params.dateField;
    throw Object.assign(new Error('Invalid dateField'), { status: 400 });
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

function truncateText(value, maxChars) {
    const text = String(value || '').trim();
    if (!text) return '';
    if (text.length <= maxChars) return text;
    return `${text.slice(0, maxChars).trim()}\n\n[...内容过长，已截断。请打开原邮件查看完整内容...]`;
}

function getReadableEmailBody(email) {
    if (!email) return '';
    const body = String(email.body || '').trim();
    if (body) return truncateText(body, QUALITY_REVIEW_READABLE_BODY_MAX_CHARS);
    const htmlBody = String(email.htmlBody || '').trim();
    if (htmlBody) return truncateText(stripHtml(htmlBody), QUALITY_REVIEW_READABLE_BODY_MAX_CHARS);
    return truncateText(email.preview, QUALITY_REVIEW_READABLE_BODY_MAX_CHARS);
}

function getPreviewText(email) {
    if (!email) return '';
    const preview = String(email.preview || '').trim();
    if (preview) return truncateText(preview.replace(/\s+/g, ' '), QUALITY_REVIEW_PREVIEW_MAX_CHARS);
    const body = String(email.body || '').trim();
    if (body) return truncateText(body.replace(/\s+/g, ' '), QUALITY_REVIEW_PREVIEW_MAX_CHARS);
    const htmlBody = String(email.htmlBody || '').trim();
    if (htmlBody) return truncateText(stripHtml(htmlBody).replace(/\s+/g, ' '), QUALITY_REVIEW_PREVIEW_MAX_CHARS);
    return '';
}

function serializeEmail(email, options = {}) {
    const ticketCategory = options.ticket?.category || null;
    if (!email) return null;
    const bodyMode = options.bodyMode || 'full';
    const includeHtmlBody = options.includeHtmlBody !== false;
    const serialized = {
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
    if (bodyMode === 'readable') {
        serialized.body = getReadableEmailBody(email);
        serialized.preview = serialized.preview || getPreviewText(email);
    } else if (bodyMode === 'preview') {
        serialized.preview = getPreviewText(email);
    } else if (bodyMode !== 'metadata') {
        serialized.body = email.body;
        if (includeHtmlBody) serialized.htmlBody = email.htmlBody;
    }
    if (bodyMode !== 'full' || !includeHtmlBody) {
        delete serialized.htmlBody;
    }
    if (bodyMode === 'preview' || bodyMode === 'metadata') {
        delete serialized.body;
    }
    return serialized;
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

function getUserDisplayName(user) {
    return user?.displayName || user?.username || (user?.id ? String(user.id) : '');
}

function pickRandomAndRemove(items, random = Math.random) {
    if (!items.length) return null;
    const index = Math.min(items.length - 1, Math.floor(random() * items.length));
    const [item] = items.splice(index, 1);
    return item || null;
}

function selectBalancedCandidateRows({ candidates = [], existingCounts = new Map(), limit, random = Math.random }) {
    const groups = new Map();
    for (const candidate of candidates) {
        if (!candidate.reviewedHandlerId) continue;
        const handlerId = Number(candidate.reviewedHandlerId);
        if (!groups.has(handlerId)) {
            groups.set(handlerId, {
                reviewedHandlerId: handlerId,
                reviewedHandlerName: candidate.reviewedHandlerName || String(handlerId),
                existingCount: Number(existingCounts.get(handlerId) || 0),
                selectedCount: 0,
                candidates: [],
            });
        }
        groups.get(handlerId).candidates.push(candidate);
    }

    const selected = [];
    while (selected.length < limit) {
        const availableGroups = [...groups.values()]
            .filter(group => group.candidates.length > 0)
            .sort((left, right) => {
                const leftLoad = left.existingCount + left.selectedCount;
                const rightLoad = right.existingCount + right.selectedCount;
                if (leftLoad !== rightLoad) return leftLoad - rightLoad;
                if (left.selectedCount !== right.selectedCount) return left.selectedCount - right.selectedCount;
                return left.reviewedHandlerName.localeCompare(right.reviewedHandlerName, 'zh-Hans-CN');
            });
        if (availableGroups.length === 0) break;
        const group = availableGroups[0];
        const candidate = pickRandomAndRemove(group.candidates, random);
        if (!candidate) break;
        selected.push(candidate);
        group.selectedCount += 1;
    }

    const handlerDistribution = [...groups.values()]
        .map(group => ({
            reviewedHandlerId: group.reviewedHandlerId,
            reviewedHandlerName: group.reviewedHandlerName,
            existingCount: group.existingCount,
            candidateCount: group.candidates.length + group.selectedCount,
            selectedCount: group.selectedCount,
        }))
        .sort((left, right) => {
            if (left.existingCount !== right.existingCount) return left.existingCount - right.existingCount;
            return left.reviewedHandlerName.localeCompare(right.reviewedHandlerName, 'zh-Hans-CN');
        });

    return { selected, handlerDistribution };
}

function normalizeDateRangeParams(params = {}) {
    const receivedFrom = params.from || params.receivedFrom;
    const receivedTo = params.to || params.receivedTo;
    if (!receivedFrom && !receivedTo) return null;
    return validateDateRange(receivedFrom, receivedTo);
}

module.exports = {
    SOURCES,
    MAX_DATE_SPAN_DAYS,
    MAX_SAMPLE_SIZE,
    MAX_CANDIDATE_COUNT,
    QUALITY_REVIEW_THREAD_ATTRIBUTES,
    CASE_STATUSES,
    TERMINAL_STATUSES,
    OPEN_STATUSES,
    MAX_REVIEW_NOTES_LENGTH,
    ACTIVE_STATUSES,
    HANDLER_GROUPS,
    CLAIM_NEXT_FILTER_KEYS,
    CLAIM_NEXT_FORBIDDEN_FILTER_KEYS,
    MAX_CLAIM_NEXT_LIMIT,
    TERMINAL_COOLDOWN_DAYS,
    BALANCED_RANDOM_STRATEGY,
    normalizeReviewResult,
    serializeReviewResult,
    normalizeEmail,
    parsePositiveInt,
    requireAccountId,
    requireOperationalAccountId,
    buildOperationalAccountInclude,
    buildOperationalCaseIncludes,
    parseLimit,
    parseOffset,
    getCaseDateField,
    isDateOnly,
    validateDateRange,
    normalizeDateRangeParams,
    buildSourceMetadata,
    buildEmptyOutcomeSummary,
    buildTicketExistsCondition,
    buildCandidateHandlerDepartmentCondition,
    buildExcludeSpamConditions,
    buildReviewableReplyCondition,
    buildDirectReplyExistsCondition,
    pushOutcome,
    serializeUser,
    serializeAccount,
    serializeEmail,
    findDirectReplies,
    serializeCase,
    findPrimaryTicket,
    loadPrimaryTicketsByEmailIds,
    loadContextEmails,
    getReviewedHandlerId,
    getReviewedHandlerDepartmentSnapshot,
    getUserDisplayName,
    selectBalancedCandidateRows,
    getReadableEmailBody,
};
