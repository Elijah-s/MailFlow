const test = require('node:test');
const assert = require('node:assert/strict');

const {
    parseArgs,
    buildMigrationPlan,
    runMigrations,
    formatMigrationPlan,
    loadMigrations,
} = require('../services/migrationRunner');
const coreBaseline = require('../migrations/20261228000000-v2-core-schema');
const optionalBaseline = require('../migrations/20261228000100-v2-optional-extensions-schema');

function makeMigration(overrides = {}) {
    return {
        id: '001-test',
        description: 'test migration',
        transaction: true,
        up: async () => {},
        ...overrides,
    };
}

function makeSequelize(appliedIds = []) {
    const calls = [];
    return {
        calls,
        async authenticate() {
            calls.push({ type: 'authenticate' });
        },
        async query(sql, options = {}) {
            calls.push({ type: 'query', sql: String(sql), options });
            if (/SELECT "id" FROM "SchemaMigrations"/.test(String(sql))) {
                return [appliedIds.map(id => ({ id }))];
            }
            return [[]];
        },
        async transaction(callback) {
            calls.push({ type: 'transaction' });
            return callback({ id: 'tx' });
        },
    };
}

function makePostgresSequelize({ migrationTablePresent = true, appliedIds = [] } = {}) {
    const sequelize = makeSequelize(appliedIds);
    return {
        ...sequelize,
        getDialect() {
            return 'postgres';
        },
        async query(sql, options = {}) {
            const text = String(sql);
            sequelize.calls.push({ type: 'query', sql: text, options });
            if (/to_regclass\('"SchemaMigrations"'\)/.test(text)) {
                return [[{ tableName: migrationTablePresent ? 'SchemaMigrations' : null }]];
            }
            if (/SELECT "id" FROM "SchemaMigrations"/.test(text)) {
                return [appliedIds.map(id => ({ id }))];
            }
            return [[]];
        },
    };
}

test('parseArgs defaults to dry-run migration mode', () => {
    const options = parseArgs([]);
    assert.equal(options.apply, false);
    assert.equal(options.allowNonTransactional, false);
});

test('buildMigrationPlan separates applied and pending migrations', () => {
    const plan = buildMigrationPlan([
        makeMigration({ id: '001-test' }),
        makeMigration({ id: '002-test' }),
    ], ['001-test', '999-old']);

    assert.equal(plan.total, 2);
    assert.deepEqual(plan.applied.map(item => item.id), ['001-test']);
    assert.deepEqual(plan.pending.map(item => item.id), ['002-test']);
    assert.deepEqual(plan.unknownAppliedIds, ['999-old']);
});

test('runMigrations dry-run does not create table or execute pending up functions', async () => {
    let upCalled = false;
    const sequelize = makeSequelize([]);
    const result = await runMigrations({
        sequelize,
        apply: false,
        migrations: [
            makeMigration({ up: async () => { upCalled = true; } }),
        ],
    });

    assert.equal(result.mode, 'dry-run');
    assert.equal(result.plan.pending.length, 1);
    assert.equal(upCalled, false);
    assert.equal(sequelize.calls.some(call => /CREATE TABLE/.test(call.sql || '')), false);
    assert.match(formatMigrationPlan(result), /Dry-run only/);
});

test('runMigrations dry-run checks missing postgres migration table without querying it', async () => {
    const sequelize = makePostgresSequelize({ migrationTablePresent: false });
    const result = await runMigrations({
        sequelize,
        apply: false,
        migrations: [makeMigration()],
    });

    assert.equal(result.mode, 'dry-run');
    assert.equal(result.plan.pending.length, 1);
    assert.equal(sequelize.calls.some(call => /to_regclass\('"SchemaMigrations"'\)/.test(call.sql || '')), true);
    assert.equal(sequelize.calls.some(call => /SELECT "id" FROM "SchemaMigrations"/.test(call.sql || '')), false);
    assert.equal(sequelize.calls.some(call => /CREATE TABLE/.test(call.sql || '')), false);
});

test('runMigrations reads applied ids when postgres migration table exists', async () => {
    const sequelize = makePostgresSequelize({
        migrationTablePresent: true,
        appliedIds: ['001-test'],
    });
    const result = await runMigrations({
        sequelize,
        apply: false,
        migrations: [makeMigration()],
    });

    assert.equal(result.mode, 'dry-run');
    assert.equal(result.plan.applied.length, 1);
    assert.equal(result.plan.pending.length, 0);
    assert.equal(sequelize.calls.some(call => /SELECT "id" FROM "SchemaMigrations"/.test(call.sql || '')), true);
});

test('runMigrations refuses non-transactional apply without explicit allowance', async () => {
    const sequelize = makeSequelize([]);
    await assert.rejects(
        () => runMigrations({
            sequelize,
            apply: true,
            migrations: [
                makeMigration({ transaction: false }),
            ],
        }),
        /--allow-non-transactional/
    );
});

test('runMigrations applies transactional migrations and records them', async () => {
    let transactionPassed = null;
    const sequelize = makeSequelize([]);
    const result = await runMigrations({
        sequelize,
        apply: true,
        migrations: [
            makeMigration({
                up: async (context) => {
                    assert.deepEqual(Object.keys(context).sort(), ['sequelize', 'transaction']);
                    assert.equal(context.sequelize, sequelize);
                    transactionPassed = context.transaction;
                },
            }),
        ],
    });

    assert.equal(result.mode, 'apply');
    assert.equal(result.appliedCount, 1);
    assert.deepEqual(transactionPassed, { id: 'tx' });
    assert.equal(sequelize.calls.some(call => /CREATE TABLE IF NOT EXISTS "SchemaMigrations"/.test(call.sql || '')), true);
    assert.equal(sequelize.calls.some(call => /INSERT INTO "SchemaMigrations"/.test(call.sql || '')), true);
});

test('v2 baseline migrations are transactional and discovered in canonical order', () => {
    assert.equal(coreBaseline.transaction, true);
    assert.equal(optionalBaseline.transaction, true);

    const migrations = loadMigrations();
    const ids = migrations.map(item => item.id);
    assert.deepEqual(ids, [
        '20261228000000-v2-core-schema',
        '20261228000100-v2-optional-extensions-schema',
    ]);
});
