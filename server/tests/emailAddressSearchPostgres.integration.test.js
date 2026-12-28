const test = require('node:test');
const assert = require('node:assert/strict');

const shouldRun = process.env.EMAIL_ADDRESS_SEARCH_DB_INTEGRATION === '1';
const maybeTest = shouldRun ? test : test.skip;

const coreMigration = require('../migrations/20261228000000-v2-core-schema');
const INDEX_NAME = 'email_address_search_trgm_idx';
const { ADDRESS_EXPRESSION_SQL } = require('../services/emailSearchService');
const { runMigrations } = require('../services/migrationRunner');
const { sequelize } = require('../models');

const TARGET_PATTERN = '%rare-address-target%';

if (shouldRun) {
    test.after(async () => {
        await sequelize.close().catch(() => {});
    });
}

function assertDisposableDatabase() {
    const databaseName = String(process.env.DB_NAME || sequelize.config?.database || '');
    if (process.env.NODE_ENV === 'production') {
        throw new Error('Refusing email search integration writes in production mode');
    }
    if (!databaseName.includes('email_address_search_test')) {
        throw new Error('Refusing integration writes unless DB_NAME includes email_address_search_test');
    }
}

function collectPlanNodes(plan, output = []) {
    if (!plan || typeof plan !== 'object') return output;
    output.push(plan);
    for (const child of plan.Plans || []) collectPlanNodes(child, output);
    return output;
}

async function explain(sql) {
    const [rows] = await sequelize.query(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`,
        { bind: { emailAddressPattern: TARGET_PATTERN } }
    );
    return collectPlanNodes(rows[0]['QUERY PLAN'][0].Plan);
}

function assertUsesManagedIndex(nodes) {
    assert.equal(
        nodes.some(node => node['Index Name'] === INDEX_NAME),
        true,
        'plan should use the managed trigram index'
    );
    assert.equal(
        nodes.some(node => node['Node Type'] === 'Seq Scan' && node['Relation Name'] === 'Emails'),
        false,
        'plan must not sequentially scan Emails'
    );
}

async function measureAddressSearchPair() {
    const startedAt = process.hrtime.bigint();
    await Promise.all([
        sequelize.query(`
            SELECT count(*)
            FROM "Emails" AS "Email"
            WHERE ${ADDRESS_EXPRESSION_SQL} LIKE $emailAddressPattern
        `, { bind: { emailAddressPattern: TARGET_PATTERN } }),
        sequelize.query(`
            SELECT "id", "receivedAt"
            FROM "Emails" AS "Email"
            WHERE ${ADDRESS_EXPRESSION_SQL} LIKE $emailAddressPattern
            ORDER BY "receivedAt" DESC
            LIMIT 100 OFFSET 0
        `, { bind: { emailAddressPattern: TARGET_PATTERN } }),
    ]);
    return Number(process.hrtime.bigint() - startedAt) / 1e6;
}

function nearestRank(values, percentile) {
    const sorted = [...values].sort((left, right) => left - right);
    const index = Math.max(0, Math.ceil(percentile * sorted.length) - 1);
    return sorted[index];
}

maybeTest('email address migration is idempotent, indexed, and recovers an invalid managed index', async () => {
    assertDisposableDatabase();
    await sequelize.authenticate();
    await sequelize.query('DROP SCHEMA public CASCADE');
    await sequelize.query('CREATE SCHEMA public');
    await sequelize.query(`
        CREATE TABLE "Emails" (
            "id" SERIAL PRIMARY KEY,
            "from" TEXT NOT NULL,
            "to" TEXT NOT NULL,
            "cc" TEXT NULL,
            "bcc" TEXT NULL,
            "subject" TEXT NOT NULL,
            "body" TEXT NULL,
            "preview" TEXT NULL,
            "fromName" TEXT NULL,
            "notes" TEXT NULL,
            "disputeInfo" JSONB NULL,
            "receivedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
    `);
    await sequelize.query(`
        INSERT INTO "Emails" (
            "from", "to", "cc", "bcc", "subject", "body", "preview", "fromName",
            "notes", "disputeInfo", "receivedAt"
        )
        SELECT
            CASE WHEN n = 101 THEN 'rare-address-target@from.test' ELSE 'sender-' || n || '@bulk.test' END,
            CASE WHEN n = 202 THEN 'rare-address-target@to.test' ELSE 'recipient-' || n || '@bulk.test' END,
            CASE WHEN n = 303 THEN 'rare-address-target@cc.test' ELSE 'copy-' || n || '@bulk.test' END,
            CASE WHEN n = 404 THEN 'rare-address-target@bcc.test' ELSE NULL END,
            'subject-' || n,
            'body-' || n,
            'preview-' || n,
            'name-' || n,
            CASE WHEN n = 101 THEN 'notes present' ELSE NULL END,
            CASE WHEN n = 202 THEN '{"hasDispute":true,"orders":[{"private":true}]}'::jsonb ELSE NULL END,
            NOW() - (n || ' seconds')::interval
        FROM generate_series(1, 50000) AS n
    `);

    const dryRun = await runMigrations({ sequelize, migrations: [coreMigration] });
    assert.equal(dryRun.plan.pending.length, 1);

    const applied = await runMigrations({
        sequelize,
        migrations: [coreMigration],
        apply: true,
        allowNonTransactional: true,
    });
    assert.equal(applied.appliedCount, 1);

    const repeated = await runMigrations({
        sequelize,
        migrations: [coreMigration],
        apply: true,
        allowNonTransactional: true,
    });
    assert.equal(repeated.appliedCount, 0);

    const [matchRows] = await sequelize.query(`
        SELECT "id"
        FROM "Emails" AS "Email"
        WHERE ${ADDRESS_EXPRESSION_SQL} LIKE $emailAddressPattern
        ORDER BY "receivedAt" DESC
    `, { bind: { emailAddressPattern: TARGET_PATTERN } });
    assert.equal(matchRows.length, 4);

    const countPlan = await explain(`
        SELECT count(*)
        FROM "Emails" AS "Email"
        WHERE ${ADDRESS_EXPRESSION_SQL} LIKE $emailAddressPattern
    `);
    const rowsPlan = await explain(`
        SELECT "id", "receivedAt"
        FROM "Emails" AS "Email"
        WHERE ${ADDRESS_EXPRESSION_SQL} LIKE $emailAddressPattern
        ORDER BY "receivedAt" DESC
        LIMIT 100 OFFSET 0
    `);
    assertUsesManagedIndex(countPlan);
    assertUsesManagedIndex(rowsPlan);

    for (let index = 0; index < 5; index += 1) await measureAddressSearchPair();
    const durations = [];
    for (let index = 0; index < 30; index += 1) {
        durations.push(await measureAddressSearchPair());
    }
    const p50Ms = nearestRank(durations, 0.5);
    const p95Ms = nearestRank(durations, 0.95);
    console.log(`[EmailSearchBenchmark] samples=30 p50Ms=${p50Ms.toFixed(2)} p95Ms=${p95Ms.toFixed(2)}`);
    assert.ok(p95Ms < 500, `expected warm address-search P95 < 500ms, received ${p95Ms.toFixed(2)}ms`);

    const [booleanRows] = await sequelize.query(`
        SELECT
            "notes" IS NOT NULL AND "notes" <> '' AS "hasNotes",
            COALESCE(("disputeInfo" ->> 'hasDispute') = 'true', FALSE) AS "hasDispute"
        FROM "Emails"
        WHERE "id" IN (101, 202, 303)
        ORDER BY "id"
    `);
    assert.deepEqual(booleanRows, [
        { hasNotes: true, hasDispute: false },
        { hasNotes: false, hasDispute: true },
        { hasNotes: false, hasDispute: false },
    ]);

    await sequelize.query('SET allow_system_table_mods = on');
    await sequelize.query(`
        UPDATE pg_catalog.pg_index
        SET indisvalid = FALSE, indisready = FALSE
        WHERE indexrelid = $indexName::regclass
    `, { bind: { indexName: INDEX_NAME } });
    await coreMigration.up({ sequelize });

    const [catalogRows] = await sequelize.query(`
        SELECT index_catalog.indisvalid AS "isValid", index_catalog.indisready AS "isReady"
        FROM pg_index index_catalog
        WHERE index_catalog.indexrelid = $indexName::regclass
    `, { bind: { indexName: INDEX_NAME } });
    assert.deepEqual(catalogRows, [{ isValid: true, isReady: true }]);

    const [sizeRows] = await sequelize.query(`
        SELECT pg_relation_size($indexName::regclass)::bigint::text AS "indexBytes"
    `, { bind: { indexName: INDEX_NAME } });
    assert.ok(BigInt(sizeRows[0].indexBytes) > 0n);
});
