'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const shouldRun = process.env.PERSONNEL_AUTHORIZATION_DB_INTEGRATION === '1';
const maybeTest = shouldRun ? test : test.skip;

const coreMigration = require('../migrations/20261228000000-v2-core-schema');
const optionalMigration = require('../migrations/20261228000100-v2-optional-extensions-schema');
const { runMigrations } = require('../services/migrationRunner');
const { sequelize } = require('../models');

if (shouldRun) {
    test.after(async () => {
        await sequelize.close().catch(() => {});
    });
}

maybeTest('v2 baseline migrations seed personnel authorization groups and catalog idempotently', async () => {
    await sequelize.authenticate();
    await sequelize.query('DROP SCHEMA public CASCADE');
    await sequelize.query('CREATE SCHEMA public');

    const dryRun = await runMigrations({ sequelize, migrations: [coreMigration, optionalMigration] });
    assert.equal(dryRun.mode, 'dry-run');
    assert.equal(dryRun.plan.pending.length, 2);

    const applied = await runMigrations({ sequelize, migrations: [coreMigration, optionalMigration], apply: true });
    assert.equal(applied.appliedCount, 2);

    const repeated = await runMigrations({ sequelize, migrations: [coreMigration, optionalMigration], apply: true });
    assert.equal(repeated.appliedCount, 0);

    const [groups] = await sequelize.query(`
        SELECT "key", "kind", "isSystem", "isActive"
        FROM "PersonnelGroups"
        ORDER BY "key"
    `);
    assert.deepEqual(groups.map(row => row.key), ['customer_service_default', 'operations', 'support']);

    const [controlRows] = await sequelize.query(`
        SELECT c."id", c."revision"::text AS "revision", g."key" AS "defaultKey"
        FROM "PersonnelAuthorizationControl" c
        JOIN "PersonnelGroups" g ON g."id" = c."defaultCustomerServiceGroupId"
    `);
    assert.deepEqual(controlRows, [{ id: 1, revision: '0', defaultKey: 'customer_service_default' }]);
});
