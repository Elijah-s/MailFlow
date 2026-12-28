#!/usr/bin/env node
if (!process.env.MAIL_TEST_ROOT) require('dotenv').config();

const { sequelize } = require('../models');
const {
    parseArgs,
    runMigrations,
    formatMigrationPlan,
} = require('../services/migrationRunner');

async function main() {
    const options = parseArgs();
    const result = await runMigrations({
        sequelize,
        apply: options.apply,
        allowNonTransactional: options.allowNonTransactional,
        migrationsDir: options.migrationsDir,
    });
    console.log(formatMigrationPlan(result));
}

if (require.main === module) {
    main()
        .catch(error => {
            console.error('[Migration] Failed:', error.message || error);
            process.exitCode = 1;
        })
        .finally(async () => {
            await sequelize.close().catch(() => {});
        });
}
