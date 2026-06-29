const { QueryTypes } = require('sequelize');
const { sequelize } = require('../models');
const { SENT_FOLDERS } = require('../utils/sentFolders');

const SOURCES = new Set(['system', 'external_client', 'unknown']);
const MESSAGE_TYPES = new Set(['reply', 'forward', 'auto_reply_v3', 'direct_send', 'unknown']);
const DEFAULT_PAGE = 1;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;
const MAX_KEYWORD_LENGTH = 200;

function parsePositiveInt(value, name, { defaultValue, max } = {}) {
    if (value === undefined || value === null || value === '') return defaultValue;
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 1) {
        throw createValidationError(`${name} must be a positive integer`);
    }
    if (max && parsed > max) {
        throw createValidationError(`${name} must be <= ${max}`);
    }
    return parsed;
}

function parseDateParam(value, name, { endOfDay = false } = {}) {
    if (!value) return null;
    const raw = String(value).trim();
    const normalized = endOfDay && /^\d{4}-\d{2}-\d{2}$/.test(raw)
        ? `${raw}T23:59:59.999`
        : raw;
    const parsed = new Date(normalized);
    if (Number.isNaN(parsed.getTime())) {
        throw createValidationError(`${name} is invalid`);
    }
    return parsed;
}

function normalizeKeyword(value, name) {
    if (value === undefined || value === null) return null;
    const keyword = String(value).trim();
    if (!keyword) return null;
    if (keyword.length > MAX_KEYWORD_LENGTH) {
        throw createValidationError(`${name} is too long`);
    }
    return `%${keyword.replace(/[%_\\]/g, char => `\\${char}`)}%`;
}

function createValidationError(message) {
    const error = new Error(message);
    error.status = 400;
    return error;
}

function normalizeFilters(query = {}, options = {}) {
    const now = options.now || new Date();
    const defaultDateFrom = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const dateFrom = parseDateParam(query.dateFrom, 'dateFrom') || defaultDateFrom;
    const dateTo = parseDateParam(query.dateTo, 'dateTo', { endOfDay: true });

    if (dateTo && dateFrom > dateTo) {
        throw createValidationError('dateFrom must be before dateTo');
    }

    const source = query.source ? String(query.source).trim() : null;
    if (source && !SOURCES.has(source)) {
        throw createValidationError('source is invalid');
    }

    const messageType = query.messageType ? String(query.messageType).trim() : null;
    if (messageType && !MESSAGE_TYPES.has(messageType)) {
        throw createValidationError('messageType is invalid');
    }

    const accountCode = query.accountCode ? String(query.accountCode).trim() : null;
    const senderUserId = parsePositiveInt(query.senderUserId, 'senderUserId', { defaultValue: null });
    const page = parsePositiveInt(query.page, 'page', { defaultValue: DEFAULT_PAGE });
    const pageSize = parsePositiveInt(query.pageSize, 'pageSize', {
        defaultValue: DEFAULT_PAGE_SIZE,
        max: MAX_PAGE_SIZE,
    });

    return {
        dateFrom,
        dateTo,
        accountCode,
        senderUserId,
        source,
        messageType,
        subjectKeyword: normalizeKeyword(query.subjectKeyword, 'subjectKeyword'),
        recipientKeyword: normalizeKeyword(query.recipientKeyword, 'recipientKeyword'),
        page,
        pageSize,
        offset: (page - 1) * pageSize,
    };
}

function buildFilteredAuditSql(extraWhere = '') {
    return `
WITH dedup_events AS MATERIALIZED (
    SELECT *
    FROM (
        SELECT
            ("metadata"->>'outgoingEmailId')::integer AS "outgoingEmailId",
            "emailId" AS "originalEmailId",
            "actorUserId",
            "eventType",
            "eventAt",
            "metadata"->>'source' AS "sourceHint",
            ROW_NUMBER() OVER (
                PARTITION BY "metadata"->>'outgoingEmailId'
                ORDER BY
                    CASE
                        WHEN "metadata"->>'source' LIKE 'auto_reply_v3%' THEN 0
                        WHEN "eventType" = 'reply_sent' THEN 1
                        WHEN "eventType" = 'forward_sent' THEN 2
                        ELSE 3
                    END,
                    "eventAt" DESC,
                    "id" DESC
            ) AS rn
        FROM "EmailProcessingEvents"
        WHERE "eventType" IN ('reply_sent', 'forward_sent')
          AND "metadata" ? 'outgoingEmailId'
          AND ("metadata"->>'outgoingEmailId') ~ '^[0-9]+$'
    ) ranked_events
    WHERE rn = 1
),
dedup_auto_reply_runs AS MATERIALIZED (
    SELECT *
    FROM (
        SELECT
            "sentEmailId",
            "emailId" AS "originalEmailId",
            CASE
                WHEN "metadata"->>'lastHumanActorId' ~ '^[0-9]+$' THEN ("metadata"->>'lastHumanActorId')::integer
                ELSE NULL
            END AS "actorUserId",
            "createdAt",
            ROW_NUMBER() OVER (
                PARTITION BY "sentEmailId"
                ORDER BY "updatedAt" DESC, "id" DESC
            ) AS rn
        FROM "AutoReplyRuns"
        WHERE "sentEmailId" IS NOT NULL
    ) ranked_runs
    WHERE rn = 1
),
attributed AS (
    SELECT
        e."id",
        e."sentAt",
        COALESCE(e."sentAt", e."receivedAt") AS "effectiveSentAt",
        e."subject",
        e."to",
        e."from",
        e."folder",
        e."direction",
        e."accountId",
        e."sentBy",
        e."replyTo",
        COALESCE(reply_email."id", event_original."id", ar_original."id") AS "originalEmailId",
        COALESCE(reply_email."subject", event_original."subject", ar_original."subject") AS "replyToSubject",
        COALESCE(reply_email."accountId", event_original."accountId", ar_original."accountId", e."accountId") AS "detailTargetAccountId",
        COALESCE(reply_email."id", event_original."id", ar_original."id", e."id") AS "detailTargetEmailId",
        COALESCE(outgoing_account."externalCode", reply_account."externalCode", event_account."externalCode", ar_account."externalCode", '未知业务线') AS "accountCode",
        CASE
            WHEN e."sentBy" IS NOT NULL OR dedup_events."outgoingEmailId" IS NOT NULL OR dedup_auto_reply_runs."sentEmailId" IS NOT NULL THEN 'system'
            WHEN lower(trim(e."from")) = 'system' THEN 'system'
            WHEN e."folder" IN (:sentFolders)
                 AND e."sentBy" IS NULL
                 AND dedup_events."outgoingEmailId" IS NULL
                 AND dedup_auto_reply_runs."sentEmailId" IS NULL
                 AND outgoing_account."email" IS NOT NULL
                 AND (
                    lower(trim(e."from")) = lower(trim(outgoing_account."email"))
                    OR lower(e."from") LIKE ('%<' || lower(outgoing_account."email") || '>%')
                 )
                THEN 'external_client'
            ELSE 'unknown'
        END AS "source",
        CASE
            WHEN dedup_auto_reply_runs."sentEmailId" IS NOT NULL OR dedup_events."sourceHint" LIKE 'auto_reply_v3%' THEN 'auto_reply_v3'
            WHEN dedup_events."eventType" = 'reply_sent' OR e."replyTo" IS NOT NULL THEN 'reply'
            WHEN dedup_events."eventType" = 'forward_sent' THEN 'forward'
            WHEN lower(COALESCE(e."subject", '')) LIKE 'fwd:%' OR lower(COALESCE(e."subject", '')) LIKE 'fw:%' THEN 'forward'
            WHEN lower(COALESCE(e."subject", '')) LIKE 're:%' THEN 'reply'
            WHEN e."sentBy" IS NOT NULL OR dedup_events."outgoingEmailId" IS NOT NULL THEN 'direct_send'
            WHEN e."folder" IN (:sentFolders)
                 AND e."sentBy" IS NULL
                 AND dedup_events."outgoingEmailId" IS NULL
                 AND dedup_auto_reply_runs."sentEmailId" IS NULL
                 AND outgoing_account."email" IS NOT NULL
                 AND (
                    lower(trim(e."from")) = lower(trim(outgoing_account."email"))
                    OR lower(e."from") LIKE ('%<' || lower(outgoing_account."email") || '>%')
                 )
                THEN 'direct_send'
            WHEN lower(trim(e."from")) = 'system' THEN 'direct_send'
            ELSE 'unknown'
        END AS "messageType",
        COALESCE(sent_user."id", event_user."id", ar_user."id") AS "senderUserId",
        CASE
            WHEN COALESCE(sent_user."id", event_user."id", ar_user."id") IS NULL THEN NULL
            ELSE json_build_object(
                'id', COALESCE(sent_user."id", event_user."id", ar_user."id"),
                'displayName', COALESCE(sent_user."displayName", event_user."displayName", ar_user."displayName"),
                'username', COALESCE(sent_user."username", event_user."username", ar_user."username")
            )
        END AS "senderUser"
    FROM "Emails" e
    LEFT JOIN "MailAccounts" outgoing_account ON outgoing_account."id" = e."accountId"
    LEFT JOIN "Emails" reply_email ON reply_email."id" = e."replyTo"
    LEFT JOIN "MailAccounts" reply_account ON reply_account."id" = reply_email."accountId"
    LEFT JOIN dedup_events ON dedup_events."outgoingEmailId" = e."id"
    LEFT JOIN "Emails" event_original ON event_original."id" = dedup_events."originalEmailId"
    LEFT JOIN "MailAccounts" event_account ON event_account."id" = event_original."accountId"
    LEFT JOIN dedup_auto_reply_runs ON dedup_auto_reply_runs."sentEmailId" = e."id"
    LEFT JOIN "Emails" ar_original ON ar_original."id" = dedup_auto_reply_runs."originalEmailId"
    LEFT JOIN "MailAccounts" ar_account ON ar_account."id" = ar_original."accountId"
    LEFT JOIN "Users" sent_user ON sent_user."id" = e."sentBy"
    LEFT JOIN "Users" event_user ON event_user."id" = dedup_events."actorUserId"
    LEFT JOIN "Users" ar_user ON ar_user."id" = dedup_auto_reply_runs."actorUserId"
    WHERE (e."direction" = 'outgoing' OR e."folder" IN (:sentFolders))
      AND COALESCE(e."sentAt", e."receivedAt") IS NOT NULL
),
filtered AS (
    SELECT *
    FROM attributed
    WHERE "effectiveSentAt" >= :dateFrom
      AND (CAST(:dateTo AS timestamptz) IS NULL OR "effectiveSentAt" <= :dateTo)
      AND (:accountCode IS NULL OR "accountCode" = :accountCode)
      AND (CAST(:senderUserId AS integer) IS NULL OR "senderUserId" = :senderUserId)
      AND (:source IS NULL OR "source" = :source)
      AND (:messageType IS NULL OR "messageType" = :messageType)
      AND (:subjectKeyword IS NULL OR "subject" ILIKE :subjectKeyword ESCAPE '\\')
      AND (:recipientKeyword IS NULL OR "to" ILIKE :recipientKeyword ESCAPE '\\')
      ${extraWhere}
)
`;
}

function buildReplacements(filters) {
    return {
        sentFolders: SENT_FOLDERS,
        dateFrom: filters.dateFrom,
        dateTo: filters.dateTo,
        accountCode: filters.accountCode,
        senderUserId: filters.senderUserId,
        source: filters.source,
        messageType: filters.messageType,
        subjectKeyword: filters.subjectKeyword,
        recipientKeyword: filters.recipientKeyword,
        limit: filters.pageSize,
        offset: filters.offset,
    };
}

function serializeDate(value) {
    if (!value) return null;
    if (value instanceof Date) return value.toISOString();
    return new Date(value).toISOString();
}

function normalizeSenderUser(value) {
    if (!value) return null;
    if (typeof value === 'object') return value;
    try {
        return JSON.parse(value);
    } catch {
        return null;
    }
}

function mapMessageRow(row) {
    return {
        id: row.id,
        sentAt: serializeDate(row.sentAt),
        effectiveSentAt: serializeDate(row.effectiveSentAt),
        senderUser: normalizeSenderUser(row.senderUser),
        source: row.source,
        messageType: row.messageType,
        accountCode: row.accountCode || '未知业务线',
        subject: row.subject || '(No Subject)',
        to: row.to || '',
        replyToEmailId: row.originalEmailId || null,
        replyToSubject: row.replyToSubject || null,
        detailTargetEmailId: row.detailTargetEmailId,
        detailTargetAccountId: row.detailTargetAccountId,
    };
}

async function getReplyAuditMessages(query = {}) {
    const filters = normalizeFilters(query);
    const sql = `${buildFilteredAuditSql()}
SELECT
    *,
    COUNT(*) OVER()::integer AS "total"
FROM filtered
ORDER BY "effectiveSentAt" DESC, "id" DESC
LIMIT :limit
OFFSET :offset`;

    const rows = await sequelize.query(sql, {
        type: QueryTypes.SELECT,
        replacements: buildReplacements(filters),
    });

    const total = rows.length > 0 ? Number(rows[0].total) : 0;
    return {
        page: filters.page,
        pageSize: filters.pageSize,
        total,
        totalPages: Math.ceil(total / filters.pageSize),
        items: rows.map(mapMessageRow),
    };
}

async function getReplyAuditSummary(query = {}) {
    const filters = normalizeFilters(query);
    const sql = `${buildFilteredAuditSql()}
SELECT
    (SELECT COUNT(*)::integer FROM filtered) AS "total",
    (SELECT COUNT(*)::integer FROM filtered WHERE "source" = 'system') AS "systemCount",
    (SELECT COUNT(*)::integer FROM filtered WHERE "source" = 'external_client') AS "externalClientCount",
    (SELECT COUNT(*)::integer FROM filtered WHERE "source" = 'unknown') AS "unknownCount",
    COALESCE((
        SELECT json_agg(row_to_json(t))
        FROM (
            SELECT
                COALESCE("senderUserId"::text, 'unknown') AS "senderUserId",
                COALESCE(MAX("senderUser"->>'displayName'), '未知发送人') AS "senderName",
                COUNT(*)::integer AS "count"
            FROM filtered
            GROUP BY "senderUserId"
            ORDER BY COUNT(*) DESC
        ) t
    ), '[]'::json) AS "userRanking",
    COALESCE((
        SELECT json_agg(row_to_json(t))
        FROM (
            SELECT "accountCode", COUNT(*)::integer AS "count"
            FROM filtered
            GROUP BY "accountCode"
            ORDER BY COUNT(*) DESC
            LIMIT 10
        ) t
    ), '[]'::json) AS "accountRanking",
    COALESCE((
        SELECT json_agg(row_to_json(t))
        FROM (
            SELECT "messageType", COUNT(*)::integer AS "count"
            FROM filtered
            GROUP BY "messageType"
            ORDER BY COUNT(*) DESC
        ) t
    ), '[]'::json) AS "messageTypeDistribution",
    COALESCE((
        SELECT json_agg(row_to_json(t))
        FROM (
            SELECT "source", COUNT(*)::integer AS "count"
            FROM filtered
            GROUP BY "source"
            ORDER BY COUNT(*) DESC
        ) t
    ), '[]'::json) AS "sourceDistribution",
    COALESCE((
        SELECT json_agg(row_to_json(t))
        FROM (
            SELECT to_char(date_trunc('day', "effectiveSentAt"), 'YYYY-MM-DD') AS "date", COUNT(*)::integer AS "count"
            FROM filtered
            GROUP BY date_trunc('day', "effectiveSentAt")
            ORDER BY date_trunc('day', "effectiveSentAt") ASC
        ) t
    ), '[]'::json) AS "dateTrend"`;

    const rows = await sequelize.query(sql, {
        type: QueryTypes.SELECT,
        replacements: buildReplacements(filters),
    });

    const row = rows[0] || {};
    return {
        total: Number(row.total || 0),
        systemCount: Number(row.systemCount || 0),
        externalClientCount: Number(row.externalClientCount || 0),
        unknownCount: Number(row.unknownCount || 0),
        userRanking: row.userRanking || [],
        accountRanking: row.accountRanking || [],
        messageTypeDistribution: row.messageTypeDistribution || [],
        sourceDistribution: row.sourceDistribution || [],
        dateTrend: row.dateTrend || [],
    };
}

module.exports = {
    getReplyAuditMessages,
    getReplyAuditSummary,
    _internal: {
        MAX_PAGE_SIZE,
        normalizeFilters,
        buildFilteredAuditSql,
        mapMessageRow,
    },
};
