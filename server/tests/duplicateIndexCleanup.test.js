const test = require('node:test');
const assert = require('node:assert/strict');

const {
    buildCleanupPlan,
    buildCreateIndexSql,
    buildDropSql,
    buildDuplicateValueSql,
    parseArgs,
    assertApplyAllowed,
    formatBytes,
} = require('../scripts/reconcile-duplicate-unique-indexes');

function columnRows() {
    return [
        { schemaName: 'public', tableName: 'Emails', columnName: 'messageId' },
        { schemaName: 'public', tableName: 'Users', columnName: 'username' },
    ];
}

function indexRow(overrides = {}) {
    return {
        schemaName: 'public',
        tableName: 'Emails',
        indexName: 'Emails_messageId_key',
        indexMethod: 'btree',
        isUnique: true,
        isPrimary: false,
        isValid: true,
        isReady: true,
        columns: ['messageId'],
        indexExpression: '',
        predicate: '',
        sizeBytes: 1024,
        constraintName: 'Emails_messageId_key',
        constraintType: 'u',
        ...overrides,
    };
}

test('parseArgs defaults to dry-run', () => {
    assert.deepEqual(parseArgs([], { NODE_ENV: 'test' }), {
        apply: false,
        backupConfirmed: null,
        maxDropCount: null,
        nodeEnv: 'test',
    });
});

test('assertApplyAllowed rejects apply without backup confirmation', () => {
    const plan = { errors: [], dropOperations: [] };
    assert.throws(
        () => assertApplyAllowed(plan, { apply: true, backupConfirmed: null, maxDropCount: 0 }),
        /backup-confirmed/
    );
});

test('assertApplyAllowed rejects apply when planned drops exceed max-drop-count', () => {
    const plan = { errors: [], dropOperations: [{}, {}] };
    assert.throws(
        () => assertApplyAllowed(plan, { apply: true, backupConfirmed: 'backup.sql', maxDropCount: 1 }),
        /exceeds --max-drop-count/
    );
});

test('buildCleanupPlan keeps stable index and drops duplicate constraints', () => {
    const plan = buildCleanupPlan([
        indexRow({ indexName: 'email_message_id_unique_idx', constraintName: null, sizeBytes: 4096 }),
        indexRow({ indexName: 'Emails_messageId_key1', constraintName: 'Emails_messageId_key1', sizeBytes: 2048 }),
    ], columnRows(), [
        { schemaName: 'public', tableName: 'Emails', columns: ['messageId'], keepIndexName: 'email_message_id_unique_idx' },
    ]);

    assert.equal(plan.createOperations.length, 0);
    assert.equal(plan.dropOperations.length, 1);
    assert.equal(plan.dropOperations[0].member.constraintName, 'Emails_messageId_key1');
    assert.equal(plan.estimatedReclaimableBytes, 2048);
});

test('buildCleanupPlan creates stable index before dropping anonymous singleton', () => {
    const plan = buildCleanupPlan([
        indexRow({ tableName: 'Users', columns: ['username'], indexName: 'Users_username_key', constraintName: 'Users_username_key' }),
    ], columnRows(), [
        { schemaName: 'public', tableName: 'Users', columns: ['username'], keepIndexName: 'user_username_unique_idx' },
    ]);

    assert.equal(plan.createOperations.length, 1);
    assert.match(plan.createOperations[0].sql, /CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "user_username_unique_idx"/);
    assert.equal(plan.dropOperations.length, 1);
    assert.equal(plan.dropOperations[0].member.constraintName, 'Users_username_key');
});

test('buildCleanupPlan records error for invalid keep index', () => {
    const plan = buildCleanupPlan([
        indexRow({ indexName: 'email_message_id_unique_idx', constraintName: null, isValid: false }),
    ], columnRows(), [
        { schemaName: 'public', tableName: 'Emails', columns: ['messageId'], keepIndexName: 'email_message_id_unique_idx' },
    ]);

    assert.equal(plan.errors.length, 1);
    assert.match(plan.errors[0], /invalid keep index/);
});

test('buildDropSql uses DROP CONSTRAINT for backing constraints', () => {
    assert.equal(
        buildDropSql(indexRow({ constraintName: 'Emails_messageId_key42' })),
        'ALTER TABLE "public"."Emails" DROP CONSTRAINT "Emails_messageId_key42"'
    );
});

test('buildDropSql uses DROP INDEX CONCURRENTLY for plain indexes', () => {
    assert.equal(
        buildDropSql(indexRow({ indexName: 'legacy_plain_idx', constraintName: null })),
        'DROP INDEX CONCURRENTLY IF EXISTS "public"."legacy_plain_idx"'
    );
});

test('buildCreateIndexSql quotes table and column identifiers', () => {
    assert.equal(
        buildCreateIndexSql({ schemaName: 'public', tableName: 'Emails', columns: ['messageId'], keepIndexName: 'email_message_id_unique_idx' }),
        'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "email_message_id_unique_idx" ON "public"."Emails" ("messageId")'
    );
});

test('buildDuplicateValueSql ignores nulls for postgres unique semantics', () => {
    assert.match(
        buildDuplicateValueSql({ schemaName: 'public', tableName: 'Users', columns: ['employeeId'] }),
        /WHERE "employeeId" IS NOT NULL/
    );
});

test('formatBytes renders large values readably', () => {
    assert.equal(formatBytes(3346440192), '3.12 GB');
});
