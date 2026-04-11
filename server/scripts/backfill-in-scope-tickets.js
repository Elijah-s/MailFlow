const { Email, EmailTicket, sequelize } = require('../models');
const { IN_SCOPE_FOLDERS, OUT_OF_SCOPE_FOLDERS } = require('../utils/inScope');

function chunkArray(items, size) {
    const chunks = [];
    for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
    return chunks;
}

async function backfillInScopeTickets() {
    const dryRun = process.env.DRY_RUN !== 'false';
    const batchSize = Math.max(1, Number(process.env.BATCH_SIZE) || 500);

    try {
        console.log('[Backfill Tickets] Start');
        console.log(`[Backfill Tickets] dryRun=${dryRun} batchSize=${batchSize}`);
        console.log('[Backfill Tickets] inScopeFolders=', IN_SCOPE_FOLDERS);
        console.log('[Backfill Tickets] outOfScopeFolders=', OUT_OF_SCOPE_FOLDERS);

        const missing = await sequelize.query(
            `
            SELECT e.id, e."receivedAt"
            FROM "Emails" e
            LEFT JOIN "EmailTickets" t ON t."emailId" = e.id
            WHERE e.direction = 'incoming'
              AND e.folder IN (:inScopeFolders)
              AND e.folder NOT IN (:outOfScopeFolders)
              AND t.id IS NULL
            ORDER BY e."receivedAt" ASC
            `,
            {
                replacements: {
                    inScopeFolders: IN_SCOPE_FOLDERS,
                    outOfScopeFolders: OUT_OF_SCOPE_FOLDERS,
                },
                type: sequelize.QueryTypes.SELECT,
            }
        );

        console.log(`[Backfill Tickets] Missing in-scope tickets: ${missing.length}`);

        if (missing.length === 0) {
            console.log('[Backfill Tickets] Nothing to do.');
            return;
        }

        // Optional: sanity-check that these emails still exist via ORM (defensive)
        const ids = missing.map(r => r.id);
        const existingCount = await Email.count({ where: { id: ids } });
        console.log(`[Backfill Tickets] Existing emails matched: ${existingCount}/${ids.length}`);

        const rows = missing.map(r => ({
            emailId: r.id,
            receivedAt: r.receivedAt,
            status: 'open',
            priority: 'normal',
        }));

        if (dryRun) {
            console.log('[Backfill Tickets] DRY_RUN enabled, skip creating tickets.');
            console.log('[Backfill Tickets] Example rows:', rows.slice(0, 5));
            return;
        }

        let created = 0;
        for (const chunk of chunkArray(rows, batchSize)) {
            // bulkCreate is faster, and we are creating only for "missing" emails.
            await EmailTicket.bulkCreate(chunk, { validate: true });
            created += chunk.length;
            console.log(`[Backfill Tickets] Created ${created}/${rows.length}`);
        }

        console.log('[Backfill Tickets] Done');
    } catch (error) {
        console.error('[Backfill Tickets] Failed:', error);
        process.exitCode = 1;
    } finally {
        await sequelize.close();
    }
}

backfillInScopeTickets();
