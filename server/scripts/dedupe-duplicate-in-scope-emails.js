const fs = require('fs');
const path = require('path');
const { Email, EmailTicket, TranslationCache, sequelize } = require('../models');

function findLatestReport() {
    const dir = path.join(__dirname, '..', 'reports');
    const files = fs.readdirSync(dir)
        .filter(f => f.startsWith('duplicate-in-scope-emails-') && f.endsWith('.json'))
        .sort();
    if (files.length === 0) throw new Error('No duplicate report found in server/reports');
    return path.join(dir, files[files.length - 1]);
}

function ticketStatusRank(status) {
    const map = { open: 1, in_progress: 2, resolved: 3, closed: 4 };
    return map[String(status || '').toLowerCase()] || 0;
}

function mergeNotes(keepNotes, dropNotes, dropTicketId) {
    const keep = String(keepNotes || '').trim();
    const drop = String(dropNotes || '').trim();
    if (!keep && !drop) return null;
    if (keep && !drop) return keep;
    if (!keep && drop) return drop;
    if (keep === drop) return keep;
    return `${keep}\n\n---\n(合并自重复工单 #${dropTicketId})\n${drop}`;
}

async function main() {
    const reportPath = process.env.REPORT ? String(process.env.REPORT) : findLatestReport();
    const dryRun = process.env.DRY_RUN !== 'false';

    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    const groups = report.groups || [];

    let plannedDrops = 0;
    for (const g of groups) plannedDrops += (g.drop || []).length;

    console.log('[Dedupe] Report:', reportPath);
    console.log('[Dedupe] dryRun:', dryRun);
    console.log('[Dedupe] groups:', groups.length, 'dropItems:', plannedDrops);

    if (groups.length === 0) {
        console.log('[Dedupe] Nothing to do.');
        return;
    }

    if (dryRun) {
        console.log('[Dedupe] DRY_RUN enabled, no database writes will be performed.');
    }

    let processed = 0;
    let deletedEmails = 0;
    let deletedTickets = 0;
    let updatedEmails = 0;
    let updatedTickets = 0;
    let updatedTranslationCaches = 0;
    let updatedReplyChains = 0;

    for (const g of groups) {
        const keepEmailId = g.keep?.emailId;
        const keepTicketId = g.keep?.ticketId;
        const drops = g.drop || [];

        if (!Number.isFinite(Number(keepEmailId)) || drops.length === 0) {
            continue;
        }

        await sequelize.transaction(async (tx) => {
            const keepEmail = await Email.findByPk(keepEmailId, { transaction: tx });
            if (!keepEmail) throw new Error(`Keep email not found: ${keepEmailId}`);

            const keepTicket = keepTicketId
                ? await EmailTicket.findByPk(keepTicketId, { transaction: tx })
                : await EmailTicket.findOne({ where: { emailId: keepEmailId }, transaction: tx });

            if (!keepTicket) {
                throw new Error(`Keep ticket not found for emailId=${keepEmailId} (ticketId=${keepTicketId || 'n/a'})`);
            }

            for (const d of drops) {
                const dropEmailId = d.emailId;
                if (!Number.isFinite(Number(dropEmailId))) continue;

                const dropEmail = await Email.findByPk(dropEmailId, { transaction: tx });
                if (!dropEmail) continue;

                const dropTicket = d.ticketId
                    ? await EmailTicket.findByPk(d.ticketId, { transaction: tx })
                    : await EmailTicket.findOne({ where: { emailId: dropEmailId }, transaction: tx });

                // Merge ticket fields (prefer more complete / more progressed)
                if (dropTicket) {
                    const keepRank = ticketStatusRank(keepTicket.status);
                    const dropRank = ticketStatusRank(dropTicket.status);

                    const next = {};
                    if (!keepTicket.category && dropTicket.category) next.category = dropTicket.category;
                    if (!keepTicket.assignedTo && dropTicket.assignedTo) next.assignedTo = dropTicket.assignedTo;

                    // Prefer higher progression status
                    if (dropRank > keepRank) next.status = dropTicket.status;

                    if (!keepTicket.priority && dropTicket.priority) next.priority = dropTicket.priority;
                    if (keepTicket.priority === 'normal' && dropTicket.priority && dropTicket.priority !== 'normal') next.priority = dropTicket.priority;

                    if (!keepTicket.receivedAt && dropTicket.receivedAt) next.receivedAt = dropTicket.receivedAt;
                    if (!keepTicket.assignedAt && dropTicket.assignedAt) next.assignedAt = dropTicket.assignedAt;
                    if (!keepTicket.resolvedAt && dropTicket.resolvedAt) next.resolvedAt = dropTicket.resolvedAt;
                    if (!keepTicket.closedAt && dropTicket.closedAt) next.closedAt = dropTicket.closedAt;
                    if (!keepTicket.responseTime && dropTicket.responseTime) next.responseTime = dropTicket.responseTime;
                    if (!keepTicket.resolutionTime && dropTicket.resolutionTime) next.resolutionTime = dropTicket.resolutionTime;

                    const mergedNotes = mergeNotes(keepTicket.notes, dropTicket.notes, dropTicket.id);
                    if (mergedNotes !== keepTicket.notes) next.notes = mergedNotes;

                    if (Object.keys(next).length > 0) {
                        updatedTickets += 1;
                        if (!dryRun) await keepTicket.update(next, { transaction: tx });
                    }

                    // Keep Email.category consistent with ticket.category if we set it
                    if (next.category && keepEmail.category !== next.category) {
                        updatedEmails += 1;
                        if (!dryRun) await keepEmail.update({ category: next.category }, { transaction: tx });
                    }
                }

                // Repoint reply chains that reference the drop email
                const [replyUpdated] = await Email.update(
                    { replyTo: keepEmailId },
                    { where: { replyTo: dropEmailId }, transaction: tx }
                );
                if (replyUpdated) updatedReplyChains += replyUpdated;

                // Repoint translation caches
                const [cacheUpdated] = await TranslationCache.update(
                    { emailId: keepEmailId },
                    { where: { emailId: dropEmailId }, transaction: tx }
                );
                if (cacheUpdated) updatedTranslationCaches += cacheUpdated;

                // Delete drop ticket then drop email
                if (dropTicket) {
                    deletedTickets += 1;
                    if (!dryRun) await dropTicket.destroy({ transaction: tx });
                } else {
                    // Defensive: remove any stray tickets linked to the drop email
                    const destroyed = await EmailTicket.destroy({ where: { emailId: dropEmailId }, transaction: tx });
                    if (destroyed) deletedTickets += destroyed;
                }

                deletedEmails += 1;
                if (!dryRun) await dropEmail.destroy({ transaction: tx });
            }
        });

        processed += 1;
        if (processed % 10 === 0) {
            console.log(`[Dedupe] Processed ${processed}/${groups.length} groups...`);
        }
    }

    console.log('[Dedupe] Done');
    console.log(JSON.stringify({
        processedGroups: processed,
        deletedEmails,
        deletedTickets,
        updatedEmails,
        updatedTickets,
        updatedTranslationCaches,
        updatedReplyChains,
    }, null, 2));
}

main()
    .catch(err => {
        console.error('[Dedupe] Failed:', err);
        process.exitCode = 1;
    })
    .finally(async () => {
        try { await sequelize.close(); } catch {}
    });

