/**
 * Backfill EmailTicketAssignment records from existing EmailTicket.assignedAt/assignedTo.
 *
 * Usage:
 *   node server/scripts/backfill-ticket-assignments.js
 */
const { Op } = require('sequelize');
const { sequelize, EmailTicket, EmailTicketAssignment } = require('../models');

async function main() {
    console.log('[Backfill] Starting EmailTicketAssignment backfill...');

    const tickets = await EmailTicket.findAll({
        where: {
            assignedTo: { [Op.ne]: null },
            assignedAt: { [Op.ne]: null },
        },
        attributes: ['id', 'assignedTo', 'assignedAt'],
        raw: true,
    });

    console.log(`[Backfill] Found ${tickets.length} tickets with assignedTo+assignedAt`);

    let inserted = 0;
    const batchSize = 500;

    for (let i = 0; i < tickets.length; i += batchSize) {
        const batch = tickets.slice(i, i + batchSize);

        const existing = await EmailTicketAssignment.findAll({
            where: { ticketId: { [Op.in]: batch.map(t => t.id) } },
            attributes: ['ticketId'],
            group: ['ticketId'],
            raw: true,
        });
        const existingSet = new Set(existing.map(r => r.ticketId));

        const toInsert = batch
            .filter(t => !existingSet.has(t.id))
            .map(t => ({
                ticketId: t.id,
                assigneeId: t.assignedTo,
                assignedByUserId: null,
                assignedAt: t.assignedAt,
            }));

        if (toInsert.length > 0) {
            await EmailTicketAssignment.bulkCreate(toInsert);
            inserted += toInsert.length;
            console.log(`[Backfill] Inserted ${toInsert.length} records (${Math.min(i + batchSize, tickets.length)}/${tickets.length})`);
        }
    }

    console.log(`[Backfill] Done. Inserted: ${inserted}`);
}

main()
    .catch((err) => {
        console.error('[Backfill] Failed:', err);
        process.exitCode = 1;
    })
    .finally(async () => {
        try {
            await sequelize.close();
        } catch { /* ignore */ }
    });

