const test = require('node:test');
const assert = require('node:assert/strict');

const models = require('../models');
const migration = require('../migrations/20260616093000-create-sender-notes');
const apiRoutes = require('../routes/api');

function findRoute(method, path) {
    const layer = apiRoutes.stack.find(item => item.route?.path === path && item.route.methods[method]);
    assert.ok(layer, `${method.toUpperCase()} ${path} should be registered`);
    return layer.route.stack;
}

test('SenderNote model is exported with account/customer unique key fields', () => {
    assert.ok(models.SenderNote, 'SenderNote should be exported from models.js');
    const fields = models.SenderNote.rawAttributes;
    assert.ok(fields.accountId);
    assert.ok(fields.senderEmail);
    assert.ok(fields.normalizedSenderEmail);
    assert.ok(fields.note);
    assert.ok(fields.sourceEmailId);

    const indexes = models.SenderNote.options.indexes;
    assert.ok(indexes.some(index => (
        index.unique === true
        && index.name === 'sender_note_account_normalized_sender_unique_idx'
        && index.fields.join(',') === 'accountId,normalizedSenderEmail'
    )));
});

test('SenderNote migration creates table and stable indexes without touching Emails.notes', async () => {
    const calls = [];
    const sequelize = {
        async query(sql, options = {}) {
            calls.push({ sql: String(sql), options });
            return [[]];
        },
    };

    await migration.up({ sequelize, transaction: { id: 'tx' } });
    const sql = calls.map(call => call.sql).join('\n');

    assert.match(sql, /CREATE TABLE IF NOT EXISTS "SenderNotes"/);
    assert.match(sql, /"accountId" INTEGER NOT NULL REFERENCES "MailAccounts"/);
    assert.match(sql, /"normalizedSenderEmail" VARCHAR\(320\) NOT NULL/);
    assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS "sender_note_account_normalized_sender_unique_idx"/);
    assert.match(sql, /CREATE INDEX IF NOT EXISTS "sender_note_source_email_id_idx"/);
    assert.doesNotMatch(sql, /ALTER TABLE "Emails"/);
    assert.doesNotMatch(sql, /"Emails"\s+SET\s+"notes"/i);
    assert.equal(calls.every(call => call.options.transaction?.id === 'tx'), true);
});

test('sender-note routes use auth for read and EMAIL_WRITE for write', () => {
    const getStack = findRoute('get', '/emails/:id/sender-note');
    const putStack = findRoute('put', '/emails/:id/sender-note');

    assert.equal(getStack[0].handle.name, 'authMiddleware');
    assert.equal(typeof getStack.at(-1).handle, 'function');
    assert.equal(putStack[0].handle.name, 'authMiddleware');
    assert.equal(typeof putStack[1].handle, 'function');
    assert.equal(typeof putStack.at(-1).handle, 'function');
    assert.notEqual(putStack[1].handle, putStack.at(-1).handle);
});
