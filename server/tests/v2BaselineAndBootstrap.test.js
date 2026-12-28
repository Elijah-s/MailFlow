'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadMigrations } = require('../services/migrationRunner');
const { ensureBootstrapAdmin, User } = require('../models');
const { createApp } = require('../app');

test('v2 baseline migrations are the exact two idempotent PostgreSQL baseline files', () => {
    const migrations = loadMigrations();
    assert.deepEqual(
        migrations.map(m => m.id),
        [
            '20261228000000-v2-core-schema',
            '20261228000100-v2-optional-extensions-schema',
        ],
    );
    for (const migration of migrations) {
        assert.equal(migration.transaction, true);
        assert.equal(typeof migration.up, 'function');
    }

    const coreDdl = migrations[0]._internal.CORE_DDL_STATEMENTS.join('\n');
    const optDdl = migrations[1]._internal.OPTIONAL_DDL_STATEMENTS.join('\n');
    assert.match(coreDdl, /CREATE TABLE IF NOT EXISTS "Users"/);
    assert.match(coreDdl, /CREATE TABLE IF NOT EXISTS "PersonnelGroups"/);
    assert.match(coreDdl, /CREATE TABLE IF NOT EXISTS "PersonnelPermissionCatalog"/);
    assert.match(coreDdl, /CREATE TABLE IF NOT EXISTS "EmailInlineImageRefs"/);
    assert.match(optDdl, /CREATE TABLE IF NOT EXISTS "BotNotificationConfigs"/);
    assert.match(optDdl, /CREATE TABLE IF NOT EXISTS "KnowledgeScopeControl"/);
    assert.match(optDdl, /CREATE TABLE IF NOT EXISTS "ReplySuggestions"/);
});

test('ensureBootstrapAdmin creates superadmin on empty Users table and skips when users already exist', async (t) => {
    const prevUser = process.env.BOOTSTRAP_ADMIN_USERNAME;
    const prevPass = process.env.BOOTSTRAP_ADMIN_PASSWORD;
    const prevName = process.env.BOOTSTRAP_ADMIN_DISPLAY_NAME;

    t.after(() => {
        if (prevUser === undefined) delete process.env.BOOTSTRAP_ADMIN_USERNAME;
        else process.env.BOOTSTRAP_ADMIN_USERNAME = prevUser;
        if (prevPass === undefined) delete process.env.BOOTSTRAP_ADMIN_PASSWORD;
        else process.env.BOOTSTRAP_ADMIN_PASSWORD = prevPass;
        if (prevName === undefined) delete process.env.BOOTSTRAP_ADMIN_DISPLAY_NAME;
        else process.env.BOOTSTRAP_ADMIN_DISPLAY_NAME = prevName;
    });

    process.env.BOOTSTRAP_ADMIN_USERNAME = 'admin';
    process.env.BOOTSTRAP_ADMIN_PASSWORD = 'StrongPassword123!';
    process.env.BOOTSTRAP_ADMIN_DISPLAY_NAME = 'System Admin';

    let createdRow = null;
    t.mock.method(User, 'count', async () => 0);
    t.mock.method(User, 'create', async (row) => {
        createdRow = row;
        return { id: 1, ...row };
    });

    const created = await ensureBootstrapAdmin();
    assert.ok(created);
    assert.equal(createdRow.username, 'admin');
    assert.equal(createdRow.role, 'superadmin');
    assert.equal(createdRow.displayName, 'System Admin');
    assert.equal(createdRow.isActive, true);
    assert.match(createdRow.password, /^\$2[aby]\$/);

    // When users already exist, ensureBootstrapAdmin must be a no-op
    let createCalls = 0;
    t.mock.method(User, 'count', async () => 1);
    t.mock.method(User, 'create', async () => {
        createCalls += 1;
        return {};
    });
    const skipped = await ensureBootstrapAdmin();
    assert.deepEqual(skipped, { created: false, reason: 'users_exist' });
    assert.equal(createCalls, 0);
});

test('optional extension routes are disabled by default (404) and respect independent AI_REPLY_SUGGESTIONS_ENABLED flag', async () => {
    const prevK = process.env.KNOWLEDGE_ENABLED;
    const prevR = process.env.AI_REPLY_SUGGESTIONS_ENABLED;
    const prevB = process.env.BOT_NOTIFICATION_ENABLED;
    delete process.env.KNOWLEDGE_ENABLED;
    delete process.env.AI_REPLY_SUGGESTIONS_ENABLED;
    delete process.env.BOT_NOTIFICATION_ENABLED;
    const http = require('node:http');
    async function withServer(fn) {
        const app = createApp({ sequelize: { authenticate: async () => {} } });
        const server = http.createServer(app);
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const { port } = server.address();
        try {
            return await fn(`http://127.0.0.1:${port}`);
        } finally {
            await new Promise(resolve => server.close(resolve));
        }
    }
    try {
        await withServer(async (baseUrl) => {
            for (const p of ['/api/bot-notification/settings', '/api/knowledge-qa/config/mailboxes', '/api/ai-reply/overview', '/api/ai-reply/settings', '/api/emails/1/reply-suggestion']) {
                const res = await fetch(`${baseUrl}${p}`);
                assert.equal(res.status, 404, `${p} must return 404 when feature flag is off`);
            }
            const polishRes = await fetch(`${baseUrl}/api/polish`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
            assert.equal(polishRes.status, 401, '/api/polish must be mounted and require auth');
        });

        process.env.KNOWLEDGE_ENABLED = 'true';
        process.env.AI_REPLY_SUGGESTIONS_ENABLED = 'false';
        await withServer(async (baseUrl) => {
            const kbRes = await fetch(`${baseUrl}/api/knowledge-qa/config/mailboxes`);
            assert.notEqual(kbRes.status, 404, 'knowledge-qa should be mounted when KNOWLEDGE_ENABLED=true');
            for (const p of ['/api/ai-reply/overview', '/api/ai-reply/settings', '/api/emails/1/reply-suggestion']) {
                const res = await fetch(`${baseUrl}${p}`);
                assert.equal(res.status, 404, `${p} must return 404 when AI_REPLY_SUGGESTIONS_ENABLED=false`);
            }
        });
    } finally {
        if (prevK === undefined) delete process.env.KNOWLEDGE_ENABLED; else process.env.KNOWLEDGE_ENABLED = prevK;
        if (prevR === undefined) delete process.env.AI_REPLY_SUGGESTIONS_ENABLED; else process.env.AI_REPLY_SUGGESTIONS_ENABLED = prevR;
        if (prevB === undefined) delete process.env.BOT_NOTIFICATION_ENABLED; else process.env.BOT_NOTIFICATION_ENABLED = prevB;
    }
});

test('weknoraTransport supports direct KNOWLEDGE_WEKNORA_API_KEY env fallback when key files are absent', async () => {
    const { _internal: { readConfig, clearFileCache } } = require('../services/weknoraTransport');
    const saved = {
        KNOWLEDGE_WEKNORA_BASE_URL: process.env.KNOWLEDGE_WEKNORA_BASE_URL,
        KNOWLEDGE_WEKNORA_API_KEY_FILE: process.env.KNOWLEDGE_WEKNORA_API_KEY_FILE,
        KNOWLEDGE_WEKNORA_WRITE_API_KEY_FILE: process.env.KNOWLEDGE_WEKNORA_WRITE_API_KEY_FILE,
        KNOWLEDGE_WEKNORA_API_KEY: process.env.KNOWLEDGE_WEKNORA_API_KEY,
        KNOWLEDGE_WEKNORA_WRITE_API_KEY: process.env.KNOWLEDGE_WEKNORA_WRITE_API_KEY,
    };
    try {
        clearFileCache();
        process.env.KNOWLEDGE_WEKNORA_BASE_URL = 'http://weknora.example.test:8080/';
        process.env.KNOWLEDGE_WEKNORA_API_KEY_FILE = '/nonexistent/retrieval.key';
        process.env.KNOWLEDGE_WEKNORA_WRITE_API_KEY_FILE = '/nonexistent/write.key';
        process.env.KNOWLEDGE_WEKNORA_API_KEY = 'env-retrieval-key';
        process.env.KNOWLEDGE_WEKNORA_WRITE_API_KEY = 'env-write-key';

        const readCfg = await readConfig({ write: false });
        assert.equal(readCfg.base, 'http://weknora.example.test:8080');
        assert.equal(readCfg.apiKey, 'env-retrieval-key');

        const writeCfg = await readConfig({ write: true });
        assert.equal(writeCfg.apiKey, 'env-write-key');
    } finally {
        clearFileCache();
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    }
});
