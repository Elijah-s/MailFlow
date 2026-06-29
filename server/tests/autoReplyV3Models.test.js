const test = require('node:test');
const assert = require('node:assert/strict');

const models = require('../models');
const { runMigrations, formatMigrationPlan } = require('../services/migrationRunner');
const foundationMigration = require('../migrations/20260603090000-create-autoreply-v3-foundation');

const V3_MODEL_NAMES = [
    'ReplyTemplate',
    'ReplyTemplateVersion',
    'AutomationRule',
    'AutomationRuleVersion',
    'AutoReplyKnowledgeVersion',
    'AutoReplyApprovalTask',
    'AutoReplyKnowledgeCandidate',
    'AutoReplyClassification',
    'AutoReplyFeedback',
];

function makeDryRunSequelize(appliedIds = []) {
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
    };
}

test('AutoReply v3 foundation models are exported', () => {
    for (const name of V3_MODEL_NAMES) {
        assert.ok(models[name], `${name} should be exported from models.js`);
        assert.equal(typeof models[name].getAttributes, 'function');
    }
});

test('AutoReply v3 models do not create final category or handlingStatus fact fields', () => {
    for (const name of V3_MODEL_NAMES) {
        const fields = Object.keys(models[name].rawAttributes);
        assert.equal(fields.includes('category'), false, `${name} must not define final category`);
        assert.equal(fields.includes('handlingStatus'), false, `${name} must not define final handlingStatus`);
    }

    assert.ok(models.AutoReplyClassification.rawAttributes.categorySuggestion);
    assert.ok(models.AutoReplyClassification.rawAttributes.handlingStatusSuggestion);
    assert.ok(models.AutoReplyKnowledgeCandidate.rawAttributes.categorySuggestion);
    assert.ok(models.AutoReplyKnowledgeCandidate.rawAttributes.handlingStatusSuggestion);
    assert.ok(models.AutomationRuleVersion.rawAttributes.categoryCondition);
    assert.ok(models.AutomationRuleVersion.rawAttributes.handlingStatusCondition);
    assert.ok(models.AutoReplyKnowledgeVersion.rawAttributes.categoryCondition);
});

test('AutoReply v3 migration is dry-run visible without executing up', async () => {
    let upCalled = false;
    const sequelize = makeDryRunSequelize([]);
    const result = await runMigrations({
        sequelize,
        apply: false,
        migrations: [{
            ...foundationMigration,
            up: async () => {
                upCalled = true;
            },
        }],
    });

    assert.equal(result.mode, 'dry-run');
    assert.equal(result.plan.pending.length, 1);
    assert.equal(result.plan.pending[0].id, foundationMigration.id);
    assert.equal(upCalled, false);
    assert.match(formatMigrationPlan(result), /20260603090000-create-autoreply-v3-foundation/);
});

test('AutoReply v3 migration creates only v3 foundation tables and stable indexes', async () => {
    const calls = [];
    const sequelize = {
        async query(sql, options = {}) {
            calls.push({ sql: String(sql), options });
            return [[]];
        },
    };

    await foundationMigration.up({ sequelize, transaction: { id: 'tx' } });
    const sql = calls.map(call => call.sql).join('\n');

    for (const tableName of [
        'ReplyTemplates',
        'ReplyTemplateVersions',
        'AutomationRules',
        'AutomationRuleVersions',
        'AutoReplyKnowledgeVersions',
        'AutoReplyApprovalTasks',
        'AutoReplyKnowledgeCandidates',
        'AutoReplyClassifications',
        'AutoReplyFeedbacks',
    ]) {
        assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS "${tableName}"`));
    }

    assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS "reply_template_scope_key_unique_idx"/);
    assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS "automation_rule_scope_key_unique_idx"/);
    assert.match(sql, /CREATE INDEX IF NOT EXISTS "auto_reply_classification_category_suggestion_idx"/);
    assert.match(sql, /"categorySuggestion"/);
    assert.match(sql, /"handlingStatusSuggestion"/);
    assert.match(sql, /"categoryCondition"/);
    assert.match(sql, /"handlingStatusCondition"/);
    assert.doesNotMatch(sql, /"category"\s/);
    assert.doesNotMatch(sql, /"handlingStatus"\s/);
    assert.doesNotMatch(sql, /ALTER TABLE "Emails"/);
    assert.doesNotMatch(sql, /ALTER TABLE "EmailCategories"/);
    assert.doesNotMatch(sql, /CREATE TABLE IF NOT EXISTS "Emails"/);
    assert.doesNotMatch(sql, /CREATE TABLE IF NOT EXISTS "EmailCategories"/);
    assert.equal(calls.every(call => call.options.transaction?.id === 'tx'), true);
});

test('AutoReply v3 migration down drops only v3 foundation tables in rollback-safe order', async () => {
    const calls = [];
    const sequelize = {
        async query(sql, options = {}) {
            calls.push({ sql: String(sql), options });
            return [[]];
        },
    };

    await foundationMigration.down({ sequelize, transaction: { id: 'tx' } });

    assert.deepEqual(calls.map(call => call.sql), [
        'DROP TABLE IF EXISTS "AutoReplyFeedbacks" CASCADE',
        'DROP TABLE IF EXISTS "AutoReplyClassifications" CASCADE',
        'DROP TABLE IF EXISTS "AutoReplyKnowledgeCandidates" CASCADE',
        'DROP TABLE IF EXISTS "AutoReplyApprovalTasks" CASCADE',
        'DROP TABLE IF EXISTS "AutoReplyKnowledgeVersions" CASCADE',
        'DROP TABLE IF EXISTS "AutomationRuleVersions" CASCADE',
        'DROP TABLE IF EXISTS "AutomationRules" CASCADE',
        'DROP TABLE IF EXISTS "ReplyTemplateVersions" CASCADE',
        'DROP TABLE IF EXISTS "ReplyTemplates" CASCADE',
    ]);
    assert.equal(calls.every(call => call.options.transaction?.id === 'tx'), true);
});
