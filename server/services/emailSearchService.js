const { Op } = require('sequelize');
const { emailHasNotes, senderNoteSearch } = require('./emailNoteSql');

const SEARCH_MODES = Object.freeze({
    KEYWORD: 'keyword',
    ADDRESS: 'address',
});

const KEYWORD_SEARCH_FIELDS = Object.freeze([
    'subject',
    'from',
    'fromName',
    'to',
    'body',
    'preview',
    'cc',
    'bcc',
    'notes',
]);

const ADDRESS_EXPRESSION_SQL = `lower(
    coalesce("Email"."from", '') || ' ' ||
    coalesce("Email"."to", '') || ' ' ||
    coalesce("Email"."cc", '') || ' ' ||
    coalesce("Email"."bcc", '')
)`;
const ADDRESS_PATTERN_BIND_SQL = '$emailAddressPattern';

const SEARCH_SUMMARY_FIELDS = Object.freeze([
    'id',
    'accountId',
    'folder',
    'from',
    'fromName',
    'to',
    'direction',
    'subject',
    'receivedAt',
    'isRead',
    'hasAttachment',
    'handlingStatus',
    'isReplied',
    'isForwarded',
    'assignedTo',
]);

class InvalidSearchModeError extends Error {
    constructor(mode) {
        super(`Unsupported email search mode: ${String(mode)}`);
        this.name = 'InvalidSearchModeError';
        this.code = 'INVALID_SEARCH_MODE';
    }
}

function parseSearchMode(mode) {
    if (mode === undefined || mode === null) return SEARCH_MODES.KEYWORD;
    if (mode === SEARCH_MODES.KEYWORD || mode === SEARCH_MODES.ADDRESS) return mode;
    throw new InvalidSearchModeError(mode);
}

function escapeLikeLiteral(value) {
    return String(value).replace(/[\\%_]/g, '\\$&');
}

function buildGeneralSearchCondition(q, { mode, sequelize, operators = Op }) {
    const query = String(q || '').trim();
    if (!query) return { condition: null, bind: null };

    const senderNotePattern = '%' + escapeLikeLiteral(query) + '%';
    if (mode === SEARCH_MODES.ADDRESS) {
        // Separate candidate sets keep the four-column trigram index usable. The one-time
        // note check lets PostgreSQL skip the second email scan when no notes match.
        const ids = sequelize.literal(`(
            SELECT "Email"."id" FROM "Emails" AS "Email"
            WHERE ${ADDRESS_EXPRESSION_SQL} LIKE ${ADDRESS_PATTERN_BIND_SQL}
            UNION ALL
            SELECT "Email"."id" FROM "Emails" AS "Email"
            WHERE EXISTS (SELECT 1 FROM "SenderNotes" WHERE "note" ILIKE $senderNotePattern)
              AND ${senderNoteSearch}
        )`);
        return {
            condition: { id: { [operators.in]: ids } },
            bind: { emailAddressPattern: '%' + escapeLikeLiteral(query.toLowerCase()) + '%', senderNotePattern },
        };
    }

    const fields = KEYWORD_SEARCH_FIELDS.map(field => ({
        [field]: { [operators.iLike]: sequelize.literal('$emailKeywordPattern') },
    }));
    return {
        condition: { [operators.or]: [...fields, sequelize.literal(senderNoteSearch)] },
        bind: { emailKeywordPattern: '%' + query + '%', senderNotePattern },
    };
}

function buildHasNotesAttribute(sequelize) {
    return [sequelize.literal(emailHasNotes), 'hasNotes'];
}

function buildSearchSummaryAttributes(sequelize) {
    return [
        ...SEARCH_SUMMARY_FIELDS,
        buildHasNotesAttribute(sequelize),
        [
            sequelize.literal(`
                COALESCE(
                    ("Email"."disputeInfo" ->> 'hasDispute') = 'true',
                    FALSE
                )
            `),
            'hasDispute',
        ],
    ];
}

function resolveMetricMode(mode, hasGeneralQuery) {
    return hasGeneralQuery ? mode : 'filters_only';
}

function extractSafeDatabaseCode(error) {
    try {
        const code = error?.original?.code || error?.parent?.code || error?.code;
        return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
    } catch {
        return undefined;
    }
}

function buildSearchMetric({ mode, status, durationMs, count, returned, error }) {
    const safeModes = new Set([SEARCH_MODES.KEYWORD, SEARCH_MODES.ADDRESS, 'filters_only']);
    if (!safeModes.has(mode)) throw new Error('Invalid email search metric mode');
    if (status !== 'ok' && status !== 'error') throw new Error('Invalid email search metric status');

    const metric = {
        event: 'email_search',
        mode,
        status,
        durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
    };

    if (Number.isFinite(Number(count))) metric.count = Math.max(0, Number(count));
    if (Number.isFinite(Number(returned))) metric.returned = Math.max(0, Number(returned));

    const code = extractSafeDatabaseCode(error);
    if (code) metric.code = code;
    return metric;
}

function formatSearchMetric(metric) {
    const keys = ['event', 'mode', 'status', 'durationMs', 'count', 'returned', 'code'];
    return keys
        .filter(key => metric[key] !== undefined)
        .map(key => `${key}=${metric[key]}`)
        .join(' ');
}

function elapsedMilliseconds(startedAt) {
    return Number(process.hrtime.bigint() - startedAt) / 1e6;
}

module.exports = {
    ADDRESS_EXPRESSION_SQL,
    ADDRESS_PATTERN_BIND_SQL,
    InvalidSearchModeError,
    KEYWORD_SEARCH_FIELDS,
    SEARCH_MODES,
    SEARCH_SUMMARY_FIELDS,
    buildGeneralSearchCondition,
    buildHasNotesAttribute,
    buildSearchMetric,
    buildSearchSummaryAttributes,
    elapsedMilliseconds,
    escapeLikeLiteral,
    formatSearchMetric,
    parseSearchMode,
    resolveMetricMode,
};
