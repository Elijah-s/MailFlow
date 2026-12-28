const { QueryTypes } = require('sequelize');
const { sequelize, EmailCategory } = require('../models');

const DEFAULT_SESSION_GAP_HOURS = 24;
const DEFAULT_CUTOVER_DATE = '';

function parseIntSafe(value) {
    const n = Number.parseInt(String(value ?? ''), 10);
    return Number.isFinite(n) ? n : null;
}

function parseCutoverDate(value) {
    const raw = String(value || '').trim();
    if (!raw) return null;

    // Accept "YYYY-MM-DD" or ISO string.
    const d = raw.length === 10 ? new Date(`${raw}T00:00:00.000Z`) : new Date(raw);
    return Number.isFinite(d.getTime()) ? d : null;
}

function resolvePeriodRange(query) {
    const { period = '30d', startDate, endDate, includeLegacy } = query || {};

    const chinaOffset = 8 * 60 * 60 * 1000;
    const now = new Date();
    const chinaTime = new Date(now.getTime() + chinaOffset);
    const todayStart = new Date(Date.UTC(
        chinaTime.getUTCFullYear(),
        chinaTime.getUTCMonth(),
        chinaTime.getUTCDate()
    ) - chinaOffset);

    let periodStart;
    let periodEnd = new Date();
    const asOf = new Date();

    if (startDate && endDate) {
        const startStr = String(startDate);
        const endStr = String(endDate);
        periodStart = startStr.length === 10
            ? new Date(`${startStr}T00:00:00+08:00`)
            : new Date(startStr);
        periodEnd = endStr.length === 10
            ? new Date(`${endStr}T23:59:59+08:00`)
            : new Date(endStr);
    } else {
        let periodDays = 30;
        if (period === '7d') periodDays = 7;
        else if (period === '90d') periodDays = 90;
        periodStart = new Date(todayStart.getTime() - periodDays * 24 * 60 * 60 * 1000);
    }

    const cutoverDate = parseCutoverDate(process.env.WORKLOAD_STATS_CUTOVER_DATE || DEFAULT_CUTOVER_DATE);
    const includeLegacyBool = String(includeLegacy || '').toLowerCase() === 'true';

    // Default behavior: clamp to cutover date to avoid imported legacy emails polluting post-launch stats.
    const cutoverApplied = Boolean(cutoverDate && !includeLegacyBool && periodStart < cutoverDate);
    if (cutoverApplied) {
        periodStart = cutoverDate;
    }

    return {
        periodStart,
        periodEnd,
        asOf,
        cutoverDate: cutoverDate ? cutoverDate.toISOString().slice(0, 10) : null,
        cutoverApplied,
        includeLegacy: includeLegacyBool,
    };
}

function looksChinese(value) {
    return /[\u4e00-\u9fff\u3400-\u4dbf\uff00-\uffef\u3000-\u303f]/.test(String(value || ''));
}

function resolveCategoryDisplayName(key, meta) {
    if (meta?.displayName) return meta.displayName;
    if (!key || key === 'uncategorized') return '未分类';
    return looksChinese(key) ? key : key;
}

function buildCategoryMetaMap(categories) {
    const map = {};
    for (const c of categories || []) {
        map[c.name] = c;
    }
    return map;
}

function normalizeCategoryKey(value) {
    const raw = String(value ?? '').trim();
    return raw || 'uncategorized';
}

function toSqlTextArrayLiteral(values) {
    const items = Array.isArray(values) ? values : [];
    const escaped = items.map(v => `'${String(v ?? '').replace(/'/g, "''")}'`);
    return `ARRAY[${escaped.join(', ')}]::text[]`;
}

function toSqlIntArrayLiteral(values) {
    const items = (Array.isArray(values) ? values : [])
        .map(v => Number(v))
        .filter(n => Number.isSafeInteger(n) && n > 0);
    if (items.length === 0) return null;
    return `ARRAY[${items.join(', ')}]::int[]`;
}

function buildConversationCteSql(options = {}) {
    // NOTE:
    // - "sender" is normalized to lowercase. We extract "<email>" if present, otherwise use raw "from".
    // - Sessions are per sender: a new session starts when gap between consecutive receivedAt > sessionGap.
    // - "sessionCategory" uses the latest non-empty category in the session (fallback: uncategorized).
    // - "closeAt" approximates "结案完成" by using the updatedAt timestamp of incoming emails that are marked
    //   resolved and have a terminal handlingStatus (replied_closed/replied_followup/on_hold).
    //
    // This is designed for management/ops analytics; it does not attempt to attribute to staff.
    const inboxFoldersSql = toSqlTextArrayLiteral(options.inboxFolders || ['INBOX', '收件箱']);
    const outOfScopeFoldersSql = toSqlTextArrayLiteral(options.outOfScopeFolders || ['Trash', 'Deleted', '已删除', '已发送', '草稿箱']);
    const allowedAccountIdsSql = toSqlIntArrayLiteral(options.accountIds);
    const incomingAccountScopeClause = allowedAccountIdsSql
        ? `AND e."accountId" = ANY(${allowedAccountIdsSql})`
        : '';
    const outgoingAccountScopeClause = allowedAccountIdsSql
        ? `AND o."accountId" = ANY(${allowedAccountIdsSql})`
        : '';

    return `
WITH incoming AS (
  SELECT
    e.id,
    e."accountId",
    e."receivedAt",
    e."updatedAt",
    NULLIF(TRIM(e."category"), '') AS category,
    NULLIF(BTRIM(e."handlingStatus"::text), '') AS "handlingStatus",
    e."isReplied",
    e."status",
    e.subject,
    e.preview,
    LOWER(TRIM(COALESCE((regexp_match(e."from", '<([^>]+)>'))[1], e."from"))) AS sender
  FROM "Emails" e
  WHERE e.direction = 'incoming'
    AND e.folder = ANY(${inboxFoldersSql})
    AND e.folder <> ALL(${outOfScopeFoldersSql})
    AND e."receivedAt" >= :periodStart
    AND e."receivedAt" <= :periodEnd
    AND (:accountId::int IS NULL OR e."accountId" = :accountId::int)
    ${incomingAccountScopeClause}
    AND EXISTS (
      SELECT 1 FROM "MailAccounts" ma
      WHERE ma."id" = e."accountId"
        AND ma."removedAt" IS NULL
    )
),
marked AS (
  SELECT
    *,
    CASE
      WHEN lag("receivedAt") OVER (PARTITION BY sender, "accountId" ORDER BY "receivedAt") IS NULL THEN 1
      WHEN "receivedAt" - lag("receivedAt") OVER (PARTITION BY sender, "accountId" ORDER BY "receivedAt") > (:sessionGapHours::text || ' hours')::interval THEN 1
      ELSE 0
    END AS is_new_session
  FROM incoming
),
sessioned AS (
  SELECT
    *,
    sum(is_new_session) OVER (PARTITION BY sender, "accountId" ORDER BY "receivedAt" ROWS UNBOUNDED PRECEDING) AS session_index
  FROM marked
),
session_base AS (
  SELECT
    sender,
    "accountId",
    session_index,
    min("receivedAt") AS session_start,
    max("receivedAt") AS session_end,
    count(*)::int AS email_count,
    (array_agg(id ORDER BY "receivedAt" DESC))[1] AS latest_email_id,
    (array_agg(subject ORDER BY "receivedAt" DESC))[1] AS latest_subject,
    (array_agg(preview ORDER BY "receivedAt" DESC))[1] AS latest_preview,
    COALESCE(
      (array_agg(category ORDER BY "receivedAt" DESC) FILTER (WHERE category IS NOT NULL))[1],
      'uncategorized'
    ) AS session_category,
    (array_agg("handlingStatus" ORDER BY "receivedAt" DESC) FILTER (WHERE "handlingStatus" IS NOT NULL))[1] AS session_handling_status,
    bool_or("handlingStatus" IS NOT NULL) AS has_handling
  FROM sessioned
  GROUP BY sender, "accountId", session_index
),
replies AS (
  SELECT
    o."replyTo" AS reply_to,
    min(o."sentAt") AS first_reply_at
  FROM "Emails" o
  WHERE o.direction = 'outgoing'
    AND o."replyTo" IS NOT NULL
    AND o."replyTo" IN (SELECT id FROM incoming)
    AND o."sentAt" IS NOT NULL
    AND o."sentAt" <= :asOf
    AND (:accountId::int IS NULL OR o."accountId" = :accountId::int)
    ${outgoingAccountScopeClause}
    AND EXISTS (
      SELECT 1 FROM "MailAccounts" ma
      WHERE ma."id" = o."accountId"
        AND ma."removedAt" IS NULL
    )
  GROUP BY o."replyTo"
),
session_replies AS (
  SELECT
    s.sender,
    s."accountId",
    s.session_index,
    min(r.first_reply_at) AS reply_at
  FROM sessioned s
  JOIN replies r ON r.reply_to = s.id
  GROUP BY s.sender, s."accountId", s.session_index
),
session_closes AS (
  SELECT
    sender,
    "accountId",
    session_index,
    min("updatedAt") AS close_at
  FROM sessioned
  WHERE "isReplied" = true
    AND "status" = 'resolved'
    AND "handlingStatus" IN ('replied_closed', 'replied_followup', 'on_hold')
    AND "updatedAt" <= :asOf
  GROUP BY sender, "accountId", session_index
),
session_final AS (
  SELECT
    b.sender,
    b."accountId",
    b.session_index,
    b.session_start,
    b.session_end,
    b.email_count,
    b.latest_email_id,
    b.latest_subject,
    b.latest_preview,
    b.session_category,
    b.session_handling_status,
    b.has_handling,
    sr.reply_at,
    sc.close_at,
    (sr.reply_at IS NOT NULL) AS reply_completed,
    (sr.reply_at IS NULL AND sc.close_at IS NOT NULL) AS close_completed,
    (sr.reply_at IS NOT NULL OR sc.close_at IS NOT NULL) AS completed,
    (b.has_handling OR sr.reply_at IS NOT NULL OR sc.close_at IS NOT NULL) AS handled,
    COALESCE(sr.reply_at, sc.close_at) AS completed_at
  FROM session_base b
  LEFT JOIN session_replies sr ON sr.sender = b.sender AND sr."accountId" = b."accountId" AND sr.session_index = b.session_index
  LEFT JOIN session_closes sc ON sc.sender = b.sender AND sc."accountId" = b."accountId" AND sc.session_index = b.session_index
)
`;
}

function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
}

async function getConversationOverviewStats(options) {
    const accountId = parseIntSafe(options?.accountId);
    const hasScopedAccountIds = Array.isArray(options?.accountIds);
    const scopedAccountIds = hasScopedAccountIds
        ? options.accountIds.map(Number).filter(n => Number.isSafeInteger(n) && n > 0)
        : null;
    const periodStart = options?.periodStart;
    const periodEnd = options?.periodEnd;
    const sessionGapHours = Number.isFinite(Number(options?.sessionGapHours))
        ? clamp(Number(options.sessionGapHours), 1, 72)
        : DEFAULT_SESSION_GAP_HOURS;

    if (hasScopedAccountIds && scopedAccountIds.length === 0) {
        return {
            summary: {
                incomingEmails: 0,
                uniqueUsers: 0,
                sessions: 0,
                emailDensity: 0,
                handledSessions: 0,
                completedSessions: 0,
                uncompletedSessions: 0,
                replyCompletedSessions: 0,
                closeCompletedSessions: 0,
                coverageRate: 0,
                completionRate: 0,
            },
            trend: { sessions: [], completed: [] },
            categoryDistribution: { all: [], completed: [], uncompleted: [] },
            meta: { sessionGapHours },
        };
    }

    const cte = buildConversationCteSql({
        inboxFolders: options?.inboxFolders,
        outOfScopeFolders: options?.outOfScopeFolders,
        accountIds: scopedAccountIds,
    });
    const sql = `
${cte}
SELECT
  (SELECT count(*)::int FROM incoming) AS "incomingEmails",
  (SELECT count(DISTINCT sender)::int FROM incoming) AS "uniqueUsers",
  (SELECT count(*)::int FROM session_final) AS "sessions",
  (SELECT count(*)::int FROM session_final WHERE handled) AS "handledSessions",
  (SELECT count(*)::int FROM session_final WHERE completed) AS "completedSessions",
  (SELECT count(*)::int FROM session_final WHERE NOT completed) AS "uncompletedSessions",
  (SELECT count(*)::int FROM session_final WHERE reply_completed) AS "replyCompletedSessions",
  (SELECT count(*)::int FROM session_final WHERE close_completed) AS "closeCompletedSessions",
  (SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json) FROM (
    SELECT
      to_char(date_trunc('day', session_start AT TIME ZONE 'Asia/Shanghai'), 'YYYY-MM-DD') AS date,
      count(*)::int AS count
    FROM session_final
    GROUP BY date_trunc('day', session_start AT TIME ZONE 'Asia/Shanghai')
    ORDER BY date_trunc('day', session_start AT TIME ZONE 'Asia/Shanghai') ASC
  ) t) AS "sessionsTrend",
  (SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json) FROM (
    SELECT
      to_char(date_trunc('day', session_start AT TIME ZONE 'Asia/Shanghai'), 'YYYY-MM-DD') AS date,
      count(*)::int AS count
    FROM session_final
    WHERE completed
    GROUP BY date_trunc('day', session_start AT TIME ZONE 'Asia/Shanghai')
    ORDER BY date_trunc('day', session_start AT TIME ZONE 'Asia/Shanghai') ASC
  ) t) AS "completedTrend",
  (SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json) FROM (
    SELECT
      session_category AS category,
      count(*)::int AS count
    FROM session_final
    GROUP BY session_category
    ORDER BY count(*) DESC, session_category ASC
  ) t) AS "categoryAll",
  (SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json) FROM (
    SELECT
      session_category AS category,
      count(*)::int AS count
    FROM session_final
    WHERE completed
    GROUP BY session_category
    ORDER BY count(*) DESC, session_category ASC
  ) t) AS "categoryCompleted",
  (SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json) FROM (
    SELECT
      session_category AS category,
      count(*)::int AS count
    FROM session_final
    WHERE NOT completed
    GROUP BY session_category
    ORDER BY count(*) DESC, session_category ASC
  ) t) AS "categoryUncompleted";
`;

    const row = await sequelize.query(sql, {
        type: QueryTypes.SELECT,
        replacements: {
            accountId: Number.isFinite(accountId) ? accountId : null,
            periodStart,
            periodEnd,
            asOf: options?.asOf || periodEnd,
            sessionGapHours,
        },
    }).then(rows => rows?.[0] || null);

    const incomingEmails = Number(row?.incomingEmails) || 0;
    const sessions = Number(row?.sessions) || 0;
    const handledSessions = Number(row?.handledSessions) || 0;
    const completedSessions = Number(row?.completedSessions) || 0;
    const uniqueUsers = Number(row?.uniqueUsers) || 0;
    const uncompletedSessions = Number(row?.uncompletedSessions) || 0;
    const replyCompletedSessions = Number(row?.replyCompletedSessions) || 0;
    const closeCompletedSessions = Number(row?.closeCompletedSessions) || 0;

    const emailDensity = sessions > 0 ? incomingEmails / sessions : 0;
    const coverageRate = sessions > 0 ? handledSessions / sessions : 0;
    const completionRate = sessions > 0 ? completedSessions / sessions : 0;

    const sessionsTrend = Array.isArray(row?.sessionsTrend) ? row.sessionsTrend : [];
    const completedTrend = Array.isArray(row?.completedTrend) ? row.completedTrend : [];

    const categoryAll = Array.isArray(row?.categoryAll) ? row.categoryAll : [];
    const categoryCompleted = Array.isArray(row?.categoryCompleted) ? row.categoryCompleted : [];
    const categoryUncompleted = Array.isArray(row?.categoryUncompleted) ? row.categoryUncompleted : [];

    // Category metadata mapping (colors/display names).
    const categories = await EmailCategory.findAll({ raw: true });
    const categoryMap = buildCategoryMetaMap(categories);

    const mapCategoryRows = (rows) => rows.map(r => {
        const key = normalizeCategoryKey(r.category);
        const meta = categoryMap[key];
        return {
            name: key,
            displayName: resolveCategoryDisplayName(key, meta),
            count: Number(r.count) || 0,
            color: meta?.color || '#95A5A6',
        };
    });

    return {
        summary: {
            incomingEmails,
            uniqueUsers,
            sessions,
            emailDensity,
            handledSessions,
            completedSessions,
            uncompletedSessions,
            replyCompletedSessions,
            closeCompletedSessions,
            coverageRate,
            completionRate,
        },
        trend: {
            sessions: sessionsTrend,
            completed: completedTrend,
        },
        categoryDistribution: {
            all: mapCategoryRows(categoryAll),
            completed: mapCategoryRows(categoryCompleted),
            uncompleted: mapCategoryRows(categoryUncompleted),
        },
        meta: {
            sessionGapHours,
        },
    };
}

async function getIncompleteConversationSessions(options) {
    const accountId = parseIntSafe(options?.accountId);
    const hasScopedAccountIds = Array.isArray(options?.accountIds);
    const scopedAccountIds = hasScopedAccountIds
        ? options.accountIds.map(Number).filter(n => Number.isSafeInteger(n) && n > 0)
        : null;
    const periodStart = options?.periodStart;
    const periodEnd = options?.periodEnd;
    const sessionGapHours = Number.isFinite(Number(options?.sessionGapHours))
        ? clamp(Number(options.sessionGapHours), 1, 72)
        : DEFAULT_SESSION_GAP_HOURS;

    const page = clamp(Number.parseInt(String(options?.page || '1'), 10) || 1, 1, 10_000);
    const limit = clamp(Number.parseInt(String(options?.limit || '50'), 10) || 50, 1, 200);
    const offset = (page - 1) * limit;

    if (hasScopedAccountIds && scopedAccountIds.length === 0) {
        return {
            items: [],
            pagination: {
                page,
                limit,
                total: 0,
                totalPages: 0,
            },
        };
    }

    const cte = buildConversationCteSql({
        inboxFolders: options?.inboxFolders,
        outOfScopeFolders: options?.outOfScopeFolders,
        accountIds: scopedAccountIds,
    });
    const sql = `
${cte}
SELECT
  sender,
  "accountId",
  session_index AS "sessionIndex",
  session_start AS "sessionStart",
  session_end AS "sessionEnd",
  email_count AS "emailCount",
  session_category AS category,
  session_handling_status AS "handlingStatus",
  latest_email_id AS "latestEmailId",
  latest_subject AS "latestSubject",
  latest_preview AS "latestPreview",
  handled,
  completed,
  count(*) OVER()::int AS total
FROM session_final
WHERE NOT completed
ORDER BY session_end DESC, "accountId" ASC, sender ASC, session_index DESC
LIMIT :limit OFFSET :offset;
`;

    const rows = await sequelize.query(sql, {
        type: QueryTypes.SELECT,
        replacements: {
            accountId: Number.isFinite(accountId) ? accountId : null,
            periodStart,
            periodEnd,
            asOf: options?.asOf || periodEnd,
            sessionGapHours,
            limit,
            offset,
        },
    });

    const total = rows?.[0]?.total ? Number(rows[0].total) : 0;
    const items = (rows || []).map(r => ({
        sender: r.sender,
        accountId: Number(r.accountId) || null,
        sessionIndex: Number(r.sessionIndex) || 0,
        sessionStart: r.sessionStart,
        sessionEnd: r.sessionEnd,
        emailCount: Number(r.emailCount) || 0,
        category: normalizeCategoryKey(r.category),
        handlingStatus: r.handlingStatus || null,
        latestEmailId: Number(r.latestEmailId) || null,
        latestSubject: r.latestSubject || '',
        latestPreview: r.latestPreview || '',
        handled: Boolean(r.handled),
        completed: Boolean(r.completed),
    }));

    return { sessions: items, total, page, limit, sessionGapHours };
}

module.exports = {
    resolvePeriodRange,
    getConversationOverviewStats,
    getIncompleteConversationSessions,
    DEFAULT_SESSION_GAP_HOURS,
};
