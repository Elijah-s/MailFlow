const { EmailTicket, Email, sequelize } = require('../models');
const { Op } = require('sequelize');

async function cleanupTickets() {
    try {
        console.log('Starting ticket cleanup...');

        // Find tickets linked to emails that are NOT from INBOX/Junk
        const invalidFolders = ['Sent Items', '已发送', 'Drafts', '草稿箱', 'Trash', '已删除'];

        const ticketsToDelete = await EmailTicket.findAll({
            include: [{
                model: Email,
                as: 'email',
                where: {
                    [Op.or]: [
                        { folder: { [Op.in]: invalidFolders } },
                        { direction: 'outgoing' }
                    ]
                },
                required: true
            }]
        });

        const count = ticketsToDelete.length;
        console.log(`Found ${count} tickets to delete.`);

        if (count > 0) {
            const idsToDelete = ticketsToDelete.map(t => t.id);
            await EmailTicket.destroy({
                where: {
                    id: { [Op.in]: idsToDelete }
                }
            });
            console.log('Successfully deleted invalid tickets.');
        } else {
            console.log('No invalid tickets found.');
        }

    } catch (error) {
        console.error('Cleanup failed:', error);
    } finally {
        await sequelize.close();
    }
}

cleanupTickets();
