#!/usr/bin/env node
if (!process.env.MAIL_TEST_ROOT) require('dotenv').config();

const { sequelize } = require('../models');

const KNOWN_UNIQUE_GROUPS = Object.freeze([
    { schemaName: 'public', tableName: 'Users', columns: ['username'], keepIndexName: 'user_username_unique_idx' },
    { schemaName: 'public', tableName: 'Users', columns: ['employeeId'], keepIndexName: 'user_employee_id_unique_idx' },
    { schemaName: 'public', tableName: 'MailAccounts', columns: ['email'], keepIndexName: 'mail_account_email_unique_idx' },
    { schemaName: 'public', tableName: 'Emails', columns: ['messageId'], keepIndexName: 'email_message_id_unique_idx' },
    { schemaName: 'public', tableName: 'TranslationCaches', columns: ['cacheKey'], keepIndexName: 'translation_cache_key_unique_idx' },
    { schemaName: 'public', tableName: 'EmailCategories', columns: ['name'], keepIndexName: 'email_category_name_unique_idx' },
    { schemaName: 'public', tableName: 'AnalyticsReports', columns: ['shareToken'], keepIndexName: 'analytics_report_share_token_unique_idx' },
    { schemaName: 'public', tableName: 'ExternalApiKeys', columns: ['keyHash'], keepIndexName: 'external_api_key_hash_unique_idx' },
]);

function quoteIdent(value) {
    const text = String(value);
    if (!text) {
        throw new Error('Identifier cannot be empty');
    }
    return `"${text.replace(/"/g, '""')}"`;
}

function quoteLiteral(value) {
    return `'${String(value).replace(/'/g, "''")}'`;
}

function parsePgTextArray(value) {
    if (Array.isArray(value)) {
        return value;
    }
    if (!value) {
        return [];
    }
    const text = String(value);
    if (!text.startsWith('{') || !text.endsWith('}')) {
        return [text];
    }
    const inner = text.slice(1, -1);
    if (!inner) {
        return [];
    }
    return inner.split(',').map(item => item.replace(/^"|"$/g, '').replace(/\\"/g, '"'));
}

function parseBoolean(value) {
    return value === true || value === 't' || value === 'true' || value === 1 || value === '1';
}

function normalizeCatalogRow(row) {
    return {
        schemaName: row.schemaName || row.schema_name,
        tableName: row.tableName || row.table_name,
        indexName: row.indexName || row.index_name,
        indexMethod: row.indexMethod || row.index_method,
        isUnique: parseBoolean(row.isUnique ?? row.is_unique),
        isPrimary: parseBoolean(row.isPrimary ?? row.is_primary),
        isValid: parseBoolean(row.isValid ?? row.is_valid),
        isReady: parseBoolean(row.isReady ?? row.is_ready),
        columns: parsePgTextArray(row.columns),
        indexExpression: row.indexExpression || row.index_expression || '',
        predicate: row.predicate || '',
        indexDefinition: row.indexDefinition || row.index_definition || '',
        sizeBytes: Number(row.sizeBytes ?? row.size_bytes ?? 0),
        constraintName: row.constraintName || row.constraint_name || null,
        constraintType: row.constraintType || row.constraint_type || null,
    };
}

function normalizeColumnRow(row) {
    return {
        schemaName: row.schemaName || row.table_schema || row.schema_name,
        tableName: row.tableName || row.table_name,
        columnName: row.columnName || row.column_name,
    };
}

function columnKey(schemaName, tableName, columnName) {
    return `${schemaName}.${tableName}.${columnName}`;
}

function groupLabel(group) {
    return `${group.schemaName}.${group.tableName}(${group.columns.join(', ')})`;
}

function sameColumns(left, right) {
    return left.length === right.length && left.every((value, index) => value === right[index]);
}

function isEquivalentUniqueIndex(row, group) {
    return row.schemaName === group.schemaName
        && row.tableName === group.tableName
        && row.indexMethod === 'btree'
        && row.isUnique
        && !row.isPrimary
        && !row.indexExpression
        && !row.predicate
        && sameColumns(row.columns, group.columns);
}

function buildCreateIndexSql(group) {
    const tableName = `${quoteIdent(group.schemaName)}.${quoteIdent(group.tableName)}`;
    const columns = group.columns.map(quoteIdent).join(', ');
    return `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${quoteIdent(group.keepIndexName)} ON ${tableName} (${columns})`;
}

function buildDropSql(member) {
    if (member.constraintName) {
        return `ALTER TABLE ${quoteIdent(member.schemaName)}.${quoteIdent(member.tableName)} DROP CONSTRAINT ${quoteIdent(member.constraintName)}`;
    }
    return `DROP INDEX CONCURRENTLY IF EXISTS ${quoteIdent(member.schemaName)}.${quoteIdent(member.indexName)}`;
}

function buildDuplicateValueSql(group) {
    const tableName = `${quoteIdent(group.schemaName)}.${quoteIdent(group.tableName)}`;
    const columns = group.columns.map(quoteIdent);
    const notNullPredicate = columns.map(column => `${column} IS NOT NULL`).join(' AND ');
    return [
        `SELECT ${columns.join(', ')}, COUNT(*)::int AS count`,
        `FROM ${tableName}`,
        `WHERE ${notNullPredicate}`,
        `GROUP BY ${columns.join(', ')}`,
        'HAVING COUNT(*) > 1',
        'LIMIT 1',
    ].join(' ');
}

function buildCleanupPlan(catalogRows, columnRows, groups = KNOWN_UNIQUE_GROUPS) {
    const normalizedRows = catalogRows.map(normalizeCatalogRow);
    const existingColumns = new Set(
        columnRows
            .map(normalizeColumnRow)
            .map(row => columnKey(row.schemaName, row.tableName, row.columnName))
    );

    const plan = {
        groups: [],
        createOperations: [],
        dropOperations: [],
        errors: [],
        estimatedReclaimableBytes: 0,
    };

    for (const group of groups) {
        const missingColumns = group.columns.filter(
            column => !existingColumns.has(columnKey(group.schemaName, group.tableName, column))
        );

        if (missingColumns.length > 0) {
            plan.groups.push({
                ...group,
                status: 'skipped',
                reason: `Missing table or columns: ${missingColumns.join(', ')}`,
                members: [],
                keep: null,
                createRequired: false,
                drops: [],
            });
            continue;
        }

        const members = normalizedRows.filter(row => isEquivalentUniqueIndex(row, group));
        const keep = members.find(row => row.indexName === group.keepIndexName && row.isValid && row.isReady) || null;
        const invalidKeep = members.find(row => row.indexName === group.keepIndexName && (!row.isValid || !row.isReady));

        if (invalidKeep) {
            plan.errors.push(`${groupLabel(group)} has invalid keep index ${group.keepIndexName}; manual repair required`);
        }

        const createRequired = !keep;
        const drops = members.filter(row => row.indexName !== group.keepIndexName);
        const reclaimableBytes = drops.reduce((sum, row) => sum + row.sizeBytes, 0);
        plan.estimatedReclaimableBytes += reclaimableBytes;

        if (createRequired) {
            plan.createOperations.push({
                group,
                sql: buildCreateIndexSql(group),
            });
        }

        for (const member of drops) {
            plan.dropOperations.push({
                group,
                member,
                sql: buildDropSql(member),
            });
        }

        plan.groups.push({
            ...group,
            status: createRequired || drops.length > 0 ? 'needs-change' : 'ok',
            members,
            keep,
            createRequired,
            drops,
            reclaimableBytes,
        });
    }

    return plan;
}

function getArgValue(argv, prefix) {
    const arg = argv.find(item => item.startsWith(prefix));
    return arg ? arg.slice(prefix.length) : null;
}

function parseArgs(argv = process.argv.slice(2), env = process.env) {
    const maxDropCountValue = getArgValue(argv, '--max-drop-count=');
    const maxDropCount = maxDropCountValue === null ? null : Number(maxDropCountValue);

    return {
        apply: argv.includes('--apply'),
        backupConfirmed: getArgValue(argv, '--backup-confirmed='),
        maxDropCount,
        nodeEnv: env.NODE_ENV || 'development',
    };
}

function assertApplyAllowed(plan, options) {
    if (!options.apply) {
        return;
    }

    if (plan.errors.length > 0) {
        throw new Error(`Cleanup plan has errors: ${plan.errors.join('; ')}`);
    }

    if (!options.backupConfirmed) {
        throw new Error('Refusing to apply without --backup-confirmed=<backup-file-or-id>');
    }

    if (!Number.isInteger(options.maxDropCount) || options.maxDropCount < 0) {
        throw new Error('Refusing to apply without --max-drop-count=<expected-drop-count>');
    }

    if (plan.dropOperations.length > options.maxDropCount) {
        throw new Error(`Planned drop count ${plan.dropOperations.length} exceeds --max-drop-count=${options.maxDropCount}`);
    }
}

function formatBytes(bytes) {
    if (bytes >= 1024 * 1024 * 1024) {
        return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
    }
    if (bytes >= 1024 * 1024) {
        return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
    }
    if (bytes >= 1024) {
        return `${(bytes / 1024).toFixed(2)} kB`;
    }
    return `${bytes} B`;
}

async function fetchKnownColumns(db = sequelize, groups = KNOWN_UNIQUE_GROUPS) {
    const tables = [...new Set(groups.map(group => group.tableName))].map(quoteLiteral).join(', ');
    const [rows] = await db.query(
        `SELECT table_schema AS "schemaName",
                table_name AS "tableName",
                column_name AS "columnName"
         FROM information_schema.columns
         WHERE table_schema = current_schema()
           AND table_name IN (${tables})`
    );
    return rows;
}

async function fetchUniqueIndexCatalog(db = sequelize) {
    const [rows] = await db.query(
        `SELECT n.nspname AS "schemaName",
                t.relname AS "tableName",
                ix.relname AS "indexName",
                am.amname AS "indexMethod",
                i.indisunique AS "isUnique",
                i.indisprimary AS "isPrimary",
                i.indisvalid AS "isValid",
                i.indisready AS "isReady",
                COALESCE(
                    array_agg(a.attname ORDER BY keys.ordinality)
                        FILTER (WHERE a.attname IS NOT NULL),
                    ARRAY[]::text[]
                ) AS columns,
                COALESCE(pg_get_expr(i.indexprs, i.indrelid), '') AS "indexExpression",
                COALESCE(pg_get_expr(i.indpred, i.indrelid), '') AS predicate,
                pg_get_indexdef(i.indexrelid) AS "indexDefinition",
                pg_relation_size(i.indexrelid) AS "sizeBytes",
                con.conname AS "constraintName",
                con.contype AS "constraintType"
         FROM pg_index i
         JOIN pg_class t ON t.oid = i.indrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
         JOIN pg_class ix ON ix.oid = i.indexrelid
         JOIN pg_am am ON am.oid = ix.relam
         LEFT JOIN pg_constraint con ON con.conindid = i.indexrelid
         LEFT JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS keys(attnum, ordinality) ON true
         LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = keys.attnum
         WHERE n.nspname = current_schema()
         GROUP BY n.nspname, t.relname, ix.relname, am.amname, i.indisunique,
                  i.indisprimary, i.indisvalid, i.indisready, i.indexprs,
                  i.indpred, i.indrelid, i.indexrelid, con.conname, con.contype`
    );
    return rows;
}

async function loadCleanupPlan(db = sequelize) {
    const [catalogRows, columnRows] = await Promise.all([
        fetchUniqueIndexCatalog(db),
        fetchKnownColumns(db),
    ]);
    return buildCleanupPlan(catalogRows, columnRows);
}

async function assertNoDuplicateBusinessValues(db, group) {
    const [rows] = await db.query(buildDuplicateValueSql(group));
    if (rows.length > 0) {
        throw new Error(`Refusing to modify ${groupLabel(group)} because duplicate business values exist`);
    }
}

async function applyCleanupPlan(db, plan) {
    await db.query("SET lock_timeout = '5s'");
    await db.query("SET statement_timeout = '10min'");

    const groupsToValidate = new Map();
    for (const operation of [...plan.createOperations, ...plan.dropOperations]) {
        groupsToValidate.set(groupLabel(operation.group), operation.group);
    }

    for (const group of groupsToValidate.values()) {
        await assertNoDuplicateBusinessValues(db, group);
    }

    for (const operation of plan.createOperations) {
        console.log(`[DuplicateIndexCleanup] create keep index for ${groupLabel(operation.group)}`);
        console.log(operation.sql);
        await db.query(operation.sql);
    }

    for (const operation of plan.dropOperations) {
        console.log(`[DuplicateIndexCleanup] drop duplicate ${operation.member.indexName}`);
        console.log(operation.sql);
        await db.query(operation.sql);
    }
}

function printPlan(plan, options) {
    console.log(`[DuplicateIndexCleanup] mode=${options.apply ? 'apply' : 'dry-run'}`);
    console.log(`[DuplicateIndexCleanup] planned create=${plan.createOperations.length}, drop=${plan.dropOperations.length}, estimated reclaimable=${formatBytes(plan.estimatedReclaimableBytes)}`);

    for (const group of plan.groups) {
        console.log(`\n[${group.status}] ${groupLabel(group)} keep=${group.keepIndexName}`);
        if (group.reason) {
            console.log(`  reason: ${group.reason}`);
            continue;
        }
        console.log(`  current equivalent indexes: ${group.members.length}`);
        console.log(`  keep exists: ${group.keep ? 'yes' : 'no'}`);
        console.log(`  create required: ${group.createRequired ? 'yes' : 'no'}`);
        console.log(`  duplicate drops: ${group.drops.length}`);
        console.log(`  reclaimable: ${formatBytes(group.reclaimableBytes)}`);
        for (const drop of group.drops.slice(0, 5)) {
            console.log(`    - ${drop.constraintName ? 'constraint' : 'index'} ${drop.constraintName || drop.indexName}`);
        }
        if (group.drops.length > 5) {
            console.log(`    ... ${group.drops.length - 5} more`);
        }
    }

    if (plan.errors.length > 0) {
        console.log('\n[DuplicateIndexCleanup] Plan errors:');
        for (const error of plan.errors) {
            console.log(`  - ${error}`);
        }
    }

    if (!options.apply) {
        console.log('\n[DuplicateIndexCleanup] Dry-run only. To apply after backup and review:');
        console.log(`node server/scripts/reconcile-duplicate-unique-indexes.js --apply --backup-confirmed=<backup-file-or-id> --max-drop-count=${plan.dropOperations.length}`);
    }
}

async function main() {
    const options = parseArgs();
    await sequelize.authenticate();

    if (sequelize.getDialect() !== 'postgres') {
        throw new Error(`Duplicate index cleanup requires postgres, got ${sequelize.getDialect()}`);
    }

    const plan = await loadCleanupPlan(sequelize);
    printPlan(plan, options);
    assertApplyAllowed(plan, options);

    if (options.apply) {
        await applyCleanupPlan(sequelize, plan);
        console.log('[DuplicateIndexCleanup] Apply completed');
    }
}

if (require.main === module) {
    main()
        .catch(error => {
            console.error('[DuplicateIndexCleanup] Failed:', error.message || error);
            process.exitCode = 1;
        })
        .finally(async () => {
            await sequelize.close();
        });
}

module.exports = {
    KNOWN_UNIQUE_GROUPS,
    quoteIdent,
    parsePgTextArray,
    normalizeCatalogRow,
    buildCreateIndexSql,
    buildDropSql,
    buildDuplicateValueSql,
    buildCleanupPlan,
    parseArgs,
    assertApplyAllowed,
    formatBytes,
};
