/**
 * Backfill metadata for historical records.
 *
 * Goal:
 * - Re-apply CURRENT marker logic to historical imported data where labels may be missing,
 *   so dashboards, tickets, agent stats, and analytics remain consistent.
 *
 * Safety:
 * - DRY_RUN defaults to true (no writes).
 * - Date range is restricted to START_DATE..END_DATE.
 *
 * Usage:
 *   # Preview only (default)
 *   node server/scripts/backfill-post-launch-metadata.js
 *
 *   # Preview with explicit range
 *   START_DATE=2024-01-01 END_DATE=2024-01-31 node server/scripts/backfill-post-launch-metadata.js
 *
 *   # Apply updates (DANGEROUS: bulk update)
 *   DRY_RUN=false node server/scripts/backfill-post-launch-metadata.js
 */

require('dotenv').config();
const { QueryTypes } = require('sequelize');
const { sequelize } = require('../models');

function parseDateEnv(name, fallback) {
    const raw = process.env[name];
    if (!raw) return fallback;
    const d = new Date(raw);
    return Number.isFinite(d.getTime()) ? d : fallback;
}

function formatDate(d) {
    return d.toISOString();
}

const CATEGORY_ALIASES = Object.freeze({
    refund: 'account_refund',
    subscription: 'account_subscription',
    feature: 'usage_feature_request',
    account: 'account_query',
    other: 'uncategorized',
    technical: 'usage_bug_report',
});

async function countValue(sql, replacements) {
    const row = await sequelize.query(sql, { type: QueryTypes.SELECT, replacements })
        .then(rows => rows?.[0] || null);
    return Number(row?.value) || 0;
}

async function execUpdate(sql, replacements) {
    return sequelize.query(sql, { type: QueryTypes.UPDATE, replacements });
}

async function main() {
    const dryRun = process.env.DRY_RUN !== 'false';
    const startDate = parseDateEnv('START_DATE', new Date('2024-01-01T00:00:00.000Z'));
    const endDate = parseDateEnv('END_DATE', new Date());

    console.log('[Backfill Post-Launch] Start');
    console.log(`[Backfill Post-Launch] dryRun=${dryRun}`);
    console.log(`[Backfill Post-Launch] range=${formatDate(startDate)}..${formatDate(endDate)}`);

    const range = { startDate, endDate };

    // 1) Fix Emails: status='assigned' but assignedTo is null -> back to pending
    const assignedButNoAssigneeCount = await countValue(
        `
        SELECT COUNT(*)::int AS value
        FROM "Emails" e
        WHERE e.direction='incoming'
          AND e."receivedAt" >= :startDate
          AND e."receivedAt" <= :endDate
          AND e.status='assigned'
          AND e."assignedTo" IS NULL
        `,
        range
    );
    console.log(`[Backfill Post-Launch] Emails assigned without assignee: ${assignedButNoAssigneeCount}`);

    if (!dryRun && assignedButNoAssigneeCount > 0) {
        await execUpdate(
            `
            UPDATE "Emails" e
            SET status='pending'
            WHERE e.direction='incoming'
              AND e."receivedAt" >= :startDate
              AND e."receivedAt" <= :endDate
              AND e.status='assigned'
              AND e."assignedTo" IS NULL
            `,
            range
        );
    }

    // 2) Backfill Emails: replied via outgoing.replyTo but email flags incomplete
    const repliedEmailNeedsPatchCount = await countValue(
        `
        SELECT COUNT(*)::int AS value
        FROM "Emails" e
        WHERE e.direction='incoming'
          AND e."receivedAt" >= :startDate
          AND e."receivedAt" <= :endDate
          AND EXISTS (
            SELECT 1 FROM "Emails" o
            WHERE o.direction='outgoing' AND o."replyTo"=e.id
          )
          AND (
            e."isReplied" IS DISTINCT FROM true
            OR e.status <> 'resolved'
            OR e."handlingStatus" IS NULL
          )
        `,
        range
    );
    console.log(`[Backfill Post-Launch] Incoming emails with replyTo but missing flags: ${repliedEmailNeedsPatchCount}`);

    if (!dryRun && repliedEmailNeedsPatchCount > 0) {
        await execUpdate(
            `
            UPDATE "Emails" e
            SET
              "isReplied"=true,
              status='resolved',
              "handlingStatus"=(
                CASE
                  WHEN e."handlingStatus" IS NOT NULL THEN e."handlingStatus"
                  WHEN e.category='spam' THEN 'on_hold'::"enum_Emails_handlingStatus"
                  ELSE 'replied_closed'::"enum_Emails_handlingStatus"
                END
              )
            WHERE e.direction='incoming'
              AND e."receivedAt" >= :startDate
              AND e."receivedAt" <= :endDate
              AND EXISTS (
                SELECT 1 FROM "Emails" o
                WHERE o.direction='outgoing' AND o."replyTo"=e.id
              )
              AND (
                e."isReplied" IS DISTINCT FROM true
                OR e.status <> 'resolved'
                OR e."handlingStatus" IS NULL
              )
            `,
            range
        );
    }

    // 2b) Fix false-positive isReplied (historical subject-based backfill may mark isReplied without a real replyTo link)
    const repliedFlagButNoReplyLinkCount = await countValue(
        `
        SELECT COUNT(*)::int AS value
        FROM "Emails" e
        WHERE e.direction='incoming'
          AND e."receivedAt" >= :startDate
          AND e."receivedAt" <= :endDate
          AND e."isReplied"=true
          AND e.status <> 'resolved'
          AND NOT EXISTS (
            SELECT 1 FROM "Emails" o
            WHERE o.direction='outgoing' AND o."replyTo"=e.id
          )
        `,
        range
    );
    console.log(`[Backfill Post-Launch] Incoming emails marked replied but no replyTo link (will revert): ${repliedFlagButNoReplyLinkCount}`);

    if (!dryRun && repliedFlagButNoReplyLinkCount > 0) {
        await execUpdate(
            `
            UPDATE "Emails" e
            SET
              "isReplied"=false,
              "handlingStatus"=NULL
            WHERE e.direction='incoming'
              AND e."receivedAt" >= :startDate
              AND e."receivedAt" <= :endDate
              AND e."isReplied"=true
              AND e.status <> 'resolved'
              AND NOT EXISTS (
                SELECT 1 FROM "Emails" o
                WHERE o.direction='outgoing' AND o."replyTo"=e.id
              )
            `,
            range
        );
    }

    // 2c) If email is marked with a terminal handlingStatus, it must be resolved/replied for consistent stats.
    const terminalHandlingStatusNeedsPatchCount = await countValue(
        `
        SELECT COUNT(*)::int AS value
        FROM "Emails" e
        WHERE e.direction='incoming'
          AND e."receivedAt" >= :startDate
          AND e."receivedAt" <= :endDate
          AND e."handlingStatus" IN ('replied_closed','replied_followup','on_hold')
          AND (e.status <> 'resolved' OR e."isReplied" IS DISTINCT FROM true)
        `,
        range
    );
    console.log(`[Backfill Post-Launch] Terminal handlingStatus but email not resolved/replied: ${terminalHandlingStatusNeedsPatchCount}`);

    if (!dryRun && terminalHandlingStatusNeedsPatchCount > 0) {
        await execUpdate(
            `
            UPDATE "Emails" e
            SET
              status='resolved',
              "isReplied"=true
            WHERE e.direction='incoming'
              AND e."receivedAt" >= :startDate
              AND e."receivedAt" <= :endDate
              AND e."handlingStatus" IN ('replied_closed','replied_followup','on_hold')
              AND (e.status <> 'resolved' OR e."isReplied" IS DISTINCT FROM true)
            `,
            range
        );
    }

    // 2d) Align ticket workflow status for those terminal handling statuses
    const terminalHandlingStatusTicketsCount = await countValue(
        `
        SELECT COUNT(*)::int AS value
        FROM "EmailTickets" t
        JOIN "Emails" e ON e.id=t."emailId"
        WHERE e.direction='incoming'
          AND e."receivedAt" >= :startDate
          AND e."receivedAt" <= :endDate
          AND e."handlingStatus" IN ('replied_closed','replied_followup','on_hold')
          AND (
            (e."handlingStatus" IN ('replied_closed','replied_followup') AND t.status IN ('open','in_progress'))
            OR (e."handlingStatus"='on_hold' AND t.status <> 'closed')
          )
        `,
        range
    );
    console.log(`[Backfill Post-Launch] Tickets to align by terminal handlingStatus: ${terminalHandlingStatusTicketsCount}`);

    if (!dryRun && terminalHandlingStatusTicketsCount > 0) {
        // replied_* => resolved
        await execUpdate(
            `
            UPDATE "EmailTickets" t
            SET
              status='resolved',
              "resolvedAt"=COALESCE(t."resolvedAt", NOW()),
              "resolutionTime"=COALESCE(
                t."resolutionTime",
                CASE
                  WHEN COALESCE(t."receivedAt", e."receivedAt") IS NOT NULL
                    THEN GREATEST(0, ROUND(EXTRACT(EPOCH FROM (NOW() - COALESCE(t."receivedAt", e."receivedAt"))) / 60))::int
                  ELSE NULL
                END
              )
            FROM "Emails" e
            WHERE e.id=t."emailId"
              AND e.direction='incoming'
              AND e."receivedAt" >= :startDate
              AND e."receivedAt" <= :endDate
              AND e."handlingStatus" IN ('replied_closed','replied_followup')
              AND t.status IN ('open','in_progress')
            `,
            range
        );

        // on_hold => closed
        await execUpdate(
            `
            UPDATE "EmailTickets" t
            SET
              status='closed',
              "closedAt"=COALESCE(t."closedAt", NOW())
            FROM "Emails" e
            WHERE e.id=t."emailId"
              AND e.direction='incoming'
              AND e."receivedAt" >= :startDate
              AND e."receivedAt" <= :endDate
              AND e."handlingStatus"='on_hold'
              AND t.status <> 'closed'
            `,
            range
        );
    }

    // 3) Backfill Tickets: open/in_progress but email resolved AND reply exists -> set ticket resolved
    const ticketsToResolveCount = await countValue(
        `
        SELECT COUNT(*)::int AS value
        FROM "EmailTickets" t
        JOIN "Emails" e ON e.id=t."emailId"
        WHERE e.direction='incoming'
          AND e."receivedAt" >= :startDate
          AND e."receivedAt" <= :endDate
          AND e.status='resolved'
          AND t.status IN ('open','in_progress')
          AND EXISTS (
            SELECT 1 FROM "Emails" o
            WHERE o.direction='outgoing' AND o."replyTo"=e.id
          )
        `,
        range
    );
    console.log(`[Backfill Post-Launch] Tickets to mark resolved (reply exists): ${ticketsToResolveCount}`);

    if (!dryRun && ticketsToResolveCount > 0) {
        await execUpdate(
            `
            WITH replied AS (
              SELECT
                e.id AS email_id,
                min(COALESCE(o."sentAt", o."receivedAt")) AS resolved_at
              FROM "Emails" e
              JOIN "Emails" o
                ON o.direction='outgoing'
               AND o."replyTo"=e.id
              WHERE e.direction='incoming'
                AND e."receivedAt" >= :startDate
                AND e."receivedAt" <= :endDate
              GROUP BY e.id
            ),
            to_update AS (
              SELECT
                t.id AS ticket_id,
                COALESCE(t."receivedAt", e."receivedAt") AS new_received_at,
                COALESCE(t."resolvedAt", r.resolved_at) AS new_resolved_at
              FROM "EmailTickets" t
              JOIN replied r ON r.email_id=t."emailId"
              JOIN "Emails" e ON e.id=t."emailId"
              WHERE t.status IN ('open','in_progress')
            )
            UPDATE "EmailTickets" t
            SET
              status='resolved',
              "receivedAt"=COALESCE(t."receivedAt", u.new_received_at),
              "resolvedAt"=COALESCE(t."resolvedAt", u.new_resolved_at),
              "resolutionTime"=COALESCE(
                t."resolutionTime",
                CASE
                  WHEN u.new_received_at IS NOT NULL AND u.new_resolved_at IS NOT NULL
                    THEN GREATEST(0, ROUND(EXTRACT(EPOCH FROM (u.new_resolved_at - u.new_received_at)) / 60))::int
                  ELSE NULL
                END
              )
            FROM to_update u
            WHERE t.id=u.ticket_id
            `,
            range
        );
    }

    // 4a) Undo accidental "closed" when the operator marked a replied_* handlingStatus without replyTo link.
    // Close-without-reply should be determined via explicit close markers (notes / on_hold), not via "no replyTo" alone.
    const ticketsClosedButShouldBeResolvedCount = await countValue(
        `
        SELECT COUNT(*)::int AS value
        FROM "EmailTickets" t
        JOIN "Emails" e ON e.id=t."emailId"
        WHERE e.direction='incoming'
          AND e."receivedAt" >= :startDate
          AND e."receivedAt" <= :endDate
          AND t.status='closed'
          AND (t.notes IS NULL OR t.notes='')
          AND e."handlingStatus" IN ('replied_closed','replied_followup')
        `,
        range
    );
    console.log(`[Backfill Post-Launch] Tickets closed but should be resolved (replied_* without notes): ${ticketsClosedButShouldBeResolvedCount}`);

    if (!dryRun && ticketsClosedButShouldBeResolvedCount > 0) {
        await execUpdate(
            `
            UPDATE "EmailTickets" t
            SET
              status='resolved',
              "closedAt"=NULL,
              "resolvedAt"=COALESCE(t."resolvedAt", NOW()),
              "resolutionTime"=COALESCE(
                t."resolutionTime",
                CASE
                  WHEN COALESCE(t."receivedAt", e."receivedAt") IS NOT NULL
                    THEN GREATEST(0, ROUND(EXTRACT(EPOCH FROM (NOW() - COALESCE(t."receivedAt", e."receivedAt"))) / 60))::int
                  ELSE NULL
                END
              )
            FROM "Emails" e
            WHERE e.id=t."emailId"
              AND e.direction='incoming'
              AND e."receivedAt" >= :startDate
              AND e."receivedAt" <= :endDate
              AND t.status='closed'
              AND (t.notes IS NULL OR t.notes='')
              AND e."handlingStatus" IN ('replied_closed','replied_followup')
            `,
            range
        );
    }

    // 4) Backfill Tickets: close-without-reply (explicit markers only)
    const ticketsToCloseCount = await countValue(
        `
        SELECT COUNT(*)::int AS value
        FROM "EmailTickets" t
        JOIN "Emails" e ON e.id=t."emailId"
        WHERE e.direction='incoming'
          AND e."receivedAt" >= :startDate
          AND e."receivedAt" <= :endDate
          AND e.status='resolved'
          AND e."isReplied"=true
          AND NOT EXISTS (
            SELECT 1 FROM "Emails" o
            WHERE o.direction='outgoing' AND o."replyTo"=e.id
          )
          AND (
            e."handlingStatus"='on_hold'
            OR t.notes ILIKE '%[系统结案%'
          )
          AND t.status <> 'closed'
        `,
        range
    );
    console.log(`[Backfill Post-Launch] Tickets to close (no reply, email already resolved): ${ticketsToCloseCount}`);

    if (!dryRun && ticketsToCloseCount > 0) {
        await execUpdate(
            `
            WITH closed_emails AS (
              SELECT e.id AS email_id, e."updatedAt" AS closed_at
              FROM "Emails" e
              JOIN "EmailTickets" t ON t."emailId"=e.id
              WHERE e.direction='incoming'
                AND e."receivedAt" >= :startDate
                AND e."receivedAt" <= :endDate
                AND e.status='resolved'
                AND e."isReplied"=true
                AND NOT EXISTS (
                  SELECT 1 FROM "Emails" o
                  WHERE o.direction='outgoing' AND o."replyTo"=e.id
                )
                AND (
                  e."handlingStatus"='on_hold'
                  OR t.notes ILIKE '%[系统结案%'
                )
            )
            UPDATE "EmailTickets" t
            SET
              status='closed',
              "closedAt"=COALESCE(t."closedAt", c.closed_at)
            FROM closed_emails c
            WHERE t."emailId"=c.email_id
              AND t.status <> 'closed'
            `,
            range
        );
    }

    // 5) Sync category between tickets and emails (two-way) within range
    const ticketToEmailCategoryMismatchCount = await countValue(
        `
        SELECT COUNT(*)::int AS value
        FROM "EmailTickets" t
        JOIN "Emails" e ON e.id=t."emailId"
        WHERE e.direction='incoming'
          AND e."receivedAt" >= :startDate
          AND e."receivedAt" <= :endDate
          AND t.category IS NOT NULL
          AND (e.category IS NULL OR e.category <> t.category)
        `,
        range
    );
    console.log(`[Backfill Post-Launch] Category mismatch: ticket -> email: ${ticketToEmailCategoryMismatchCount}`);

    if (!dryRun && ticketToEmailCategoryMismatchCount > 0) {
        await execUpdate(
            `
            UPDATE "Emails" e
            SET category=t.category
            FROM "EmailTickets" t
            WHERE t."emailId"=e.id
              AND e.direction='incoming'
              AND e."receivedAt" >= :startDate
              AND e."receivedAt" <= :endDate
              AND t.category IS NOT NULL
              AND (e.category IS NULL OR e.category <> t.category)
            `,
            range
        );
    }

    const emailToTicketCategoryMissingCount = await countValue(
        `
        SELECT COUNT(*)::int AS value
        FROM "EmailTickets" t
        JOIN "Emails" e ON e.id=t."emailId"
        WHERE e.direction='incoming'
          AND e."receivedAt" >= :startDate
          AND e."receivedAt" <= :endDate
          AND e.category IS NOT NULL
          AND (t.category IS NULL OR t.category='')
        `,
        range
    );
    console.log(`[Backfill Post-Launch] Category missing: email -> ticket: ${emailToTicketCategoryMissingCount}`);

    if (!dryRun && emailToTicketCategoryMissingCount > 0) {
        await execUpdate(
            `
            UPDATE "EmailTickets" t
            SET category=e.category
            FROM "Emails" e
            WHERE e.id=t."emailId"
              AND e.direction='incoming'
              AND e."receivedAt" >= :startDate
              AND e."receivedAt" <= :endDate
              AND e.category IS NOT NULL
              AND (t.category IS NULL OR t.category='')
            `,
            range
        );
    }

    // 6) Normalize historical category aliases (both emails + tickets) within range
    const aliasKeys = Object.keys(CATEGORY_ALIASES);
    const aliasEmailCount = await countValue(
        `
        SELECT COUNT(*)::int AS value
        FROM "Emails" e
        WHERE e.direction='incoming'
          AND e."receivedAt" >= :startDate
          AND e."receivedAt" <= :endDate
          AND e.category IN (:aliasKeys)
        `,
        { ...range, aliasKeys }
    );
    console.log(`[Backfill Post-Launch] Emails with legacy category aliases: ${aliasEmailCount}`);

    const aliasTicketCount = await countValue(
        `
        SELECT COUNT(*)::int AS value
        FROM "EmailTickets" t
        WHERE t."receivedAt" >= :startDate
          AND t."receivedAt" <= :endDate
          AND t.category IN (:aliasKeys)
        `,
        { ...range, aliasKeys }
    );
    console.log(`[Backfill Post-Launch] Tickets with legacy category aliases: ${aliasTicketCount}`);

    if (!dryRun && (aliasEmailCount > 0 || aliasTicketCount > 0)) {
        // Emails
        for (const [fromKey, toKey] of Object.entries(CATEGORY_ALIASES)) {
            await execUpdate(
                `
                UPDATE "Emails" e
                SET category=:toKey
                WHERE e.direction='incoming'
                  AND e."receivedAt" >= :startDate
                  AND e."receivedAt" <= :endDate
                  AND e.category=:fromKey
                `,
                { ...range, fromKey, toKey }
            );
        }
        // Tickets
        for (const [fromKey, toKey] of Object.entries(CATEGORY_ALIASES)) {
            await execUpdate(
                `
                UPDATE "EmailTickets" t
                SET category=:toKey
                WHERE t."receivedAt" >= :startDate
                  AND t."receivedAt" <= :endDate
                  AND t.category=:fromKey
                `,
                { ...range, fromKey, toKey }
            );
        }
    }

    console.log('[Backfill Post-Launch] Done');
    if (dryRun) {
        console.log('[Backfill Post-Launch] DRY_RUN enabled, no data was modified.');
    }
}

main()
    .catch((err) => {
        console.error('[Backfill Post-Launch] Failed:', err);
        process.exitCode = 1;
    })
    .finally(async () => {
        try {
            await sequelize.close();
        } catch { /* ignore */ }
    });
