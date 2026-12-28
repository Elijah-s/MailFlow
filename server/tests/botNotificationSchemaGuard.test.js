const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('notification runtime refuses missing or legacy dispatch schema before starting workers', async () => {
    const file = path.join(__dirname, '../services/botNotification/schemaGuard.js');
    assert.ok(fs.existsSync(file), 'schema guard must exist');
    const { assertNotificationSchema } = require(file);
    await assert.rejects(() => assertNotificationSchema({ query: async () => [[{ dispatchVersion: 1 }]] }), /MIGRATION_REQUIRED/);
    await assert.rejects(() => assertNotificationSchema({ query: async () => [[]] }), /MIGRATION_REQUIRED/);
    await assert.rejects(() => assertNotificationSchema({ query: async () => {
        throw Object.assign(new Error('missing column'), { original: { code: '42703' } });
    } }), /MIGRATION_REQUIRED/);
    await assertNotificationSchema({ query: async () => [[{ dispatchVersion: 2 }]] });
    const unavailable = new Error('database unavailable');
    await assert.rejects(() => assertNotificationSchema({ query: async () => { throw unavailable; } }), error => error === unavailable);
});
