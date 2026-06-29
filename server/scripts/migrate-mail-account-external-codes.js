const { sequelize, ensureMailAccountExternalCodes } = require('../models');

async function run() {
    try {
        console.log('[Migration] Synchronizing MailAccount.externalCode values...');
        await sequelize.authenticate();
        await ensureMailAccountExternalCodes();
        console.log('[Migration] MailAccount.externalCode synchronization complete');
        await sequelize.close();
    } catch (error) {
        console.error('[Migration] Failed to synchronize MailAccount.externalCode:', error);
        await sequelize.close().catch(() => {});
        process.exit(1);
    }
}

run();
