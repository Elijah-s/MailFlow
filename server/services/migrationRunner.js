const fs = require('fs');
const path = require('path');

const DEFAULT_MIGRATIONS_DIR = path.resolve(__dirname, '..', 'migrations');
const MIGRATION_TABLE_NAME = 'SchemaMigrations';

function parseArgs(argv = process.argv.slice(2)) {
    const migrationsDirArg = argv.find(arg => arg.startsWith('--migrations-dir='));
    return {
        apply: argv.includes('--apply'),
        allowNonTransactional: argv.includes('--allow-non-transactional'),
        migrationsDir: migrationsDirArg
            ? path.resolve(process.cwd(), migrationsDirArg.slice('--migrations-dir='.length))
            : DEFAULT_MIGRATIONS_DIR,
    };
}

function validateMigration(migration, source = '<inline>') {
    if (!migration || typeof migration !== 'object') {
        throw new Error(`Invalid migration export in ${source}`);
    }
    if (!migration.id || typeof migration.id !== 'string') {
        throw new Error(`Migration ${source} must export string id`);
    }
    if (!migration.description || typeof migration.description !== 'string') {
        throw new Error(`Migration ${migration.id} must export string description`);
    }
    if (typeof migration.up !== 'function') {
        throw new Error(`Migration ${migration.id} must export up()`);
    }
    return {
        transaction: migration.transaction !== false,
        ...migration,
    };
}

function loadMigrations(migrationsDir = DEFAULT_MIGRATIONS_DIR) {
    if (!fs.existsSync(migrationsDir)) {
        return [];
    }

    return fs.readdirSync(migrationsDir)
        .filter(file => file.endsWith('.js'))
        .sort()
        .map(file => {
            const fullPath = path.join(migrationsDir, file);
            const migration = validateMigration(require(fullPath), fullPath);
            if (!file.startsWith(migration.id)) {
                throw new Error(`Migration file ${file} must start with exported id ${migration.id}`);
            }
            return migration;
        });
}

function buildMigrationPlan(migrations, appliedIds) {
    const applied = new Set(appliedIds);
    const localIds = new Set();
    const duplicateIds = [];

    for (const migration of migrations) {
        if (localIds.has(migration.id)) {
            duplicateIds.push(migration.id);
        }
        localIds.add(migration.id);
    }

    if (duplicateIds.length > 0) {
        throw new Error(`Duplicate migration ids: ${duplicateIds.join(', ')}`);
    }

    const pending = migrations.filter(migration => !applied.has(migration.id));
    const appliedKnown = migrations.filter(migration => applied.has(migration.id));
    const unknownAppliedIds = [...applied].filter(id => !localIds.has(id)).sort();

    return {
        total: migrations.length,
        applied: appliedKnown,
        pending,
        unknownAppliedIds,
    };
}

async function ensureMigrationTable(sequelize) {
    await sequelize.query(`
        CREATE TABLE IF NOT EXISTS "${MIGRATION_TABLE_NAME}" (
            "id" VARCHAR(128) PRIMARY KEY,
            "description" TEXT NOT NULL,
            "executedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
    `);
}

async function migrationTableExists(sequelize) {
    if (typeof sequelize.getDialect !== 'function' || sequelize.getDialect() !== 'postgres') {
        return null;
    }

    const [rows] = await sequelize.query(
        `SELECT to_regclass('"${MIGRATION_TABLE_NAME}"') AS "tableName"`
    );
    return Boolean(rows?.[0]?.tableName);
}

function isMissingMigrationTableError(error) {
    return error?.original?.code === '42P01'
        || error?.parent?.code === '42P01'
        || /relation .*SchemaMigrations.* does not exist/i.test(error?.message || '');
}

async function fetchAppliedMigrationIds(sequelize) {
    const tableExists = await migrationTableExists(sequelize);
    if (tableExists === false) {
        return [];
    }

    try {
        const [rows] = await sequelize.query(
            `SELECT "id" FROM "${MIGRATION_TABLE_NAME}" ORDER BY "id" ASC`
        );
        return rows.map(row => row.id);
    } catch (error) {
        if (isMissingMigrationTableError(error)) {
            return [];
        }
        throw error;
    }
}

async function recordMigration(sequelize, migration, transaction = null) {
    await sequelize.query(
        `INSERT INTO "${MIGRATION_TABLE_NAME}" ("id", "description", "executedAt")
         VALUES (?, ?, NOW())`,
        {
            replacements: [migration.id, migration.description],
            transaction,
        }
    );
}

async function applyMigration(sequelize, migration, options) {
    if (!migration.transaction) {
        if (!options.allowNonTransactional) {
            throw new Error(`Migration ${migration.id} is non-transactional; rerun with --allow-non-transactional after review`);
        }
        await migration.up({ sequelize, transaction: null });
        await recordMigration(sequelize, migration, null);
        return;
    }

    await sequelize.transaction(async (transaction) => {
        await migration.up({ sequelize, transaction });
        await recordMigration(sequelize, migration, transaction);
    });
}

async function runMigrations(options = {}) {
    const sequelize = options.sequelize;
    if (!sequelize) {
        throw new Error('runMigrations requires sequelize');
    }

    const apply = options.apply === true;
    const allowNonTransactional = options.allowNonTransactional === true;
    const migrations = (options.migrations || loadMigrations(options.migrationsDir))
        .map((migration, index) => validateMigration(migration, `inline:${index}`))
        .sort((left, right) => left.id.localeCompare(right.id));

    await sequelize.authenticate();

    const appliedIds = await fetchAppliedMigrationIds(sequelize);
    const plan = buildMigrationPlan(migrations, appliedIds);

    if (!apply) {
        return {
            mode: 'dry-run',
            plan,
        };
    }

    if (!allowNonTransactional && plan.pending.some(m=>!m.transaction)) {
        throw new Error('Pending migration is non-transactional; rerun with --allow-non-transactional after review');
    }
    await ensureMigrationTable(sequelize);
    for (const migration of plan.pending) {
        await applyMigration(sequelize, migration, { allowNonTransactional });
    }

    return {
        mode: 'apply',
        plan,
        appliedCount: plan.pending.length,
    };
}

function formatMigrationPlan(result) {
    const lines = [
        `[Migration] mode=${result.mode}`,
        `[Migration] total=${result.plan.total}, applied=${result.plan.applied.length}, pending=${result.plan.pending.length}`,
    ];

    if (result.plan.unknownAppliedIds.length > 0) {
        lines.push(`[Migration] unknown applied ids: ${result.plan.unknownAppliedIds.join(', ')}`);
    }

    for (const migration of result.plan.pending) {
        lines.push(`  - ${migration.id} ${migration.transaction ? 'transactional' : 'non-transactional'} ${migration.description}`);
    }

    if (result.mode === 'dry-run') {
        lines.push('[Migration] Dry-run only. Use --apply to write migration records and run pending migrations.');
    }

    return lines.join('\n');
}

module.exports = {
    parseArgs,
    loadMigrations,
    buildMigrationPlan,
    runMigrations,
    formatMigrationPlan,
};
