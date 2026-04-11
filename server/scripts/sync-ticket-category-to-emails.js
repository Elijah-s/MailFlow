const { Email, EmailTicket, sequelize } = require('../models');
const { IN_SCOPE_FOLDERS, OUT_OF_SCOPE_FOLDERS } = require('../utils/inScope');

async function syncTicketCategoryToEmails() {
    const dryRun = process.env.DRY_RUN !== 'false';

    try {
        console.log('[Sync Category] Start');
        console.log(`[Sync Category] dryRun=${dryRun}`);

        const rows = await sequelize.query(
            `
            SELECT t.id AS ticket_id, e.id AS email_id, t.category AS ticket_category, e.category AS email_category
            FROM "EmailTickets" t
            INNER JOIN "Emails" e ON e.id = t."emailId"
            WHERE e.direction = 'incoming'
              AND e.folder IN (:inScopeFolders)
              AND e.folder NOT IN (:outOfScopeFolders)
              AND t.category IS NOT NULL
              AND (e.category IS NULL OR e.category <> t.category)
            ORDER BY t.id ASC
            `,
            {
                replacements: { inScopeFolders: IN_SCOPE_FOLDERS, outOfScopeFolders: OUT_OF_SCOPE_FOLDERS },
                type: sequelize.QueryTypes.SELECT,
            }
        );

        console.log(`[Sync Category] Mismatched rows: ${rows.length}`);
        if (rows.length > 0) {
            console.log('[Sync Category] Example rows:', rows.slice(0, 10));
        }

        if (rows.length === 0) return;
        if (dryRun) {
            console.log('[Sync Category] DRY_RUN enabled, skip updating emails.');
            return;
        }

        // Update email.category = ticket.category for mismatches
        let updated = 0;
        for (const row of rows) {
            await Email.update(
                { category: row.ticket_category },
                { where: { id: row.email_id } }
            );
            updated += 1;
        }
        console.log(`[Sync Category] Updated emails: ${updated}`);
    } catch (error) {
        console.error('[Sync Category] Failed:', error);
        process.exitCode = 1;
    } finally {
        await sequelize.close();
    }
}

syncTicketCategoryToEmails();
