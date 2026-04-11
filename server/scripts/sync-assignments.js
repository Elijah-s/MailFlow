/**
 * Sync existing email assignments to tickets
 * One-time migration script
 */
const { Email, EmailTicket, sequelize } = require('../models');

async function syncAssignments() {
    try {
        console.log('[Sync] Starting email-to-ticket assignment sync...');

        // Find all emails that have been assigned
        const assignedEmails = await Email.findAll({
            where: {
                assignedTo: { [require('sequelize').Op.ne]: null }
            },
            attributes: ['id', 'assignedTo']
        });

        console.log(`[Sync] Found ${assignedEmails.length} assigned emails`);

        let updatedCount = 0;
        for (const email of assignedEmails) {
            const [affectedRows] = await EmailTicket.update(
                {
                    assignedTo: email.assignedTo,
                    assignedAt: new Date()
                },
                { where: { emailId: email.id, assignedTo: null } }
            );
            if (affectedRows > 0) {
                updatedCount += affectedRows;
            }
        }

        console.log(`[Sync] Updated ${updatedCount} tickets`);
        console.log('[Sync] Done!');

    } catch (error) {
        console.error('[Sync] Error:', error);
    } finally {
        await sequelize.close();
    }
}

syncAssignments();
