const fs = require('fs');
const path = require('path');
const { sequelize } = require('../models');
const { IN_SCOPE_FOLDERS, OUT_OF_SCOPE_FOLDERS } = require('../utils/inScope');

function ensureDir(dirPath) {
    fs.mkdirSync(dirPath, { recursive: true });
}

function toCsvRow(values) {
    return values
        .map(v => {
            if (v === null || v === undefined) return '';
            const s = String(v);
            if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
            return s;
        })
        .join(',');
}

function ticketStatusRank(status) {
    // open < in_progress < resolved < closed
    const map = { open: 1, in_progress: 2, resolved: 3, closed: 4 };
    return map[String(status || '').toLowerCase()] || 0;
}

function isDerivedMessageId(messageId) {
    return typeof messageId === 'string' && messageId.includes('#');
}

function folderRank(folder) {
    // Prefer inbox over spam/junk
    const f = String(folder || '');
    if (f === 'INBOX' || f.includes('收件箱')) return 2;
    if (f === '垃圾邮件' || f.toLowerCase() === 'junk' || f.toLowerCase() === 'spam') return 1;
    return 0;
}

function isTruthyText(value) {
    return typeof value === 'string' && value.trim().length > 0;
}

function computeKeepScore(row) {
    // Higher score wins
    // 1) prefer non-derived messageId
    // 2) prefer inbox folders
    // 3) prefer more progressed ticket
    // 4) prefer having category/assignee/notes
    let score = 0;
    score += isDerivedMessageId(row.message_id) ? 0 : 1000;
    score += folderRank(row.folder) * 100;
    score += ticketStatusRank(row.ticket_status) * 10;
    score += row.ticket_category ? 3 : 0;
    score += row.ticket_assigned_to ? 2 : 0;
    score += isTruthyText(row.ticket_notes) ? 1 : 0;
    return score;
}

async function main() {
    const outDir = path.join(__dirname, '..', 'reports');
    ensureDir(outDir);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');

    const rows = await sequelize.query(
        `
        WITH in_scope AS (
          SELECT
            e.id AS email_id,
            e."accountId" AS account_id,
            split_part(e."messageId", '#', 1) AS base_message_id,
            e."messageId" AS message_id,
            e.folder,
            e.direction,
            e."receivedAt" AS received_at,
            e."imapUid" AS imap_uid,
            e.subject,
            e."from" AS from_addr,
            t.id AS ticket_id,
            t.status AS ticket_status,
            t.category AS ticket_category,
            t."assignedTo" AS ticket_assigned_to,
            t.notes AS ticket_notes,
            t."resolvedAt" AS ticket_resolved_at,
            t."closedAt" AS ticket_closed_at
          FROM "Emails" e
          LEFT JOIN "EmailTickets" t ON t."emailId" = e.id
          WHERE e.direction = 'incoming'
            AND e.folder IN (:inScopeFolders)
            AND e.folder NOT IN (:outOfScopeFolders)
        ),
        dup AS (
          SELECT account_id, base_message_id, COUNT(*) AS cnt
          FROM in_scope
          GROUP BY account_id, base_message_id
          HAVING COUNT(*) > 1
        )
        SELECT s.*
        FROM in_scope s
        JOIN dup d ON d.account_id = s.account_id AND d.base_message_id = s.base_message_id
        ORDER BY s.received_at DESC, s.base_message_id, s.folder, s.email_id;
        `,
        {
            replacements: {
                inScopeFolders: IN_SCOPE_FOLDERS,
                outOfScopeFolders: OUT_OF_SCOPE_FOLDERS,
            },
            type: sequelize.QueryTypes.SELECT,
        }
    );

    const groups = new Map();
    for (const row of rows) {
        const key = `${row.account_id}::${row.base_message_id}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(row);
    }

    const reportGroups = [];
    for (const [key, items] of groups.entries()) {
        const scored = items.map(item => ({ item, score: computeKeepScore(item) }));
        scored.sort((a, b) => b.score - a.score || b.item.email_id - a.item.email_id);
        const keep = scored[0].item;
        const drop = scored.slice(1).map(s => s.item);

        reportGroups.push({
            key,
            accountId: keep.account_id,
            baseMessageId: keep.base_message_id,
            subject: keep.subject,
            from: keep.from_addr,
            receivedAt: keep.received_at,
            keep: {
                emailId: keep.email_id,
                ticketId: keep.ticket_id,
                folder: keep.folder,
                messageId: keep.message_id,
                imapUid: keep.imap_uid,
                ticketStatus: keep.ticket_status,
                ticketCategory: keep.ticket_category,
                ticketAssignedTo: keep.ticket_assigned_to,
                ticketNotes: keep.ticket_notes,
            },
            drop: drop.map(d => ({
                emailId: d.email_id,
                ticketId: d.ticket_id,
                folder: d.folder,
                messageId: d.message_id,
                imapUid: d.imap_uid,
                ticketStatus: d.ticket_status,
                ticketCategory: d.ticket_category,
                ticketAssignedTo: d.ticket_assigned_to,
                ticketNotes: d.ticket_notes,
            })),
        });
    }

    const summary = {
        generatedAt: new Date().toISOString(),
        inScopeFolders: IN_SCOPE_FOLDERS,
        outOfScopeFolders: OUT_OF_SCOPE_FOLDERS,
        duplicateGroups: reportGroups.length,
        duplicateEmails: rows.length,
        notes: [
            'keep 规则：优先保留 messageId 不带 # 的记录，其次 INBOX/收件箱，其次工单状态更深、字段更完整。',
        ],
    };

    const report = { summary, groups: reportGroups };

    const jsonPath = path.join(outDir, `duplicate-in-scope-emails-${stamp}.json`);
    fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf8');

    const csvPath = path.join(outDir, `duplicate-in-scope-emails-${stamp}.csv`);
    const csvHeader = [
        'account_id',
        'base_message_id',
        'subject',
        'from',
        'received_at',
        'action',
        'email_id',
        'ticket_id',
        'folder',
        'message_id',
        'imap_uid',
        'ticket_status',
        'ticket_category',
        'ticket_assigned_to',
        'ticket_notes',
    ];
    const csvLines = [toCsvRow(csvHeader)];
    for (const g of reportGroups) {
        csvLines.push(toCsvRow([
            g.accountId,
            g.baseMessageId,
            g.subject,
            g.from,
            g.receivedAt,
            'KEEP',
            g.keep.emailId,
            g.keep.ticketId,
            g.keep.folder,
            g.keep.messageId,
            g.keep.imapUid,
            g.keep.ticketStatus,
            g.keep.ticketCategory,
            g.keep.ticketAssignedTo,
            g.keep.ticketNotes,
        ]));
        for (const d of g.drop) {
            csvLines.push(toCsvRow([
                g.accountId,
                g.baseMessageId,
                g.subject,
                g.from,
                g.receivedAt,
                'DROP',
                d.emailId,
                d.ticketId,
                d.folder,
                d.messageId,
                d.imapUid,
                d.ticketStatus,
                d.ticketCategory,
                d.ticketAssignedTo,
                d.ticketNotes,
            ]));
        }
    }
    fs.writeFileSync(csvPath, `${csvLines.join('\n')}\n`, 'utf8');

    console.log('[Duplicate Report] Groups:', summary.duplicateGroups);
    console.log('[Duplicate Report] Rows:', summary.duplicateEmails);
    console.log('[Duplicate Report] JSON:', jsonPath);
    console.log('[Duplicate Report] CSV :', csvPath);
} 

main()
    .catch(err => {
        console.error('[Duplicate Report] Failed:', err);
        process.exitCode = 1;
    })
    .finally(async () => {
        try { await sequelize.close(); } catch {}
    });

