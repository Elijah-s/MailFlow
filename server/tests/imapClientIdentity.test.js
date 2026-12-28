const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { identifyImapClient, verifyInboxAccess } = require('../services/imapClientIdentity');

function createConnection() {
    const connection = new EventEmitter();
    connection.on('error', () => {});
    connection.imap = { destroy() { connection.destroyed = true; } };
    return connection;
}

test('NetEase ID precedes read-only inbox access', async () => {
    const connection = createConnection();
    let identified = false;
    connection.imap.id = (identity, callback) => {
        assert.equal(identity.name, 'MailFlow');
        identified = true;
        callback(null);
    };
    connection.imap.openBox = (folder, readOnly, callback) => {
        assert.equal(identified, true);
        assert.equal(folder, 'INBOX');
        assert.equal(readOnly, true);
        callback(null, { messages: { total: 4 } });
    };
    await identifyImapClient(connection, 'IMAP.163.COM');
    assert.deepEqual(await verifyInboxAccess(connection), { messages: { total: 4 } });
    assert.equal(connection.listenerCount('close'), 0);
    assert.equal(connection.listenerCount('error'), 1);
});

test('other providers do not receive an ID command', async () => {
    await identifyImapClient(createConnection(), 'imap.gmail.com');
    await identifyImapClient(createConnection(), 'imap.163.com.example.com');
});

test('ID rejection propagates instead of claiming success', async () => {
    const connection = createConnection();
    connection.imap.id = (_identity, callback) => callback(new Error('ID rejected'));
    await assert.rejects(identifyImapClient(connection, 'imap.163.com'), /ID rejected/);
});

test('inbox denial fails connectivity verification', async () => {
    const connection = createConnection();
    connection.imap.openBox = (_folder, _readOnly, callback) => callback(new Error('Unsafe Login'));
    await assert.rejects(verifyInboxAccess(connection), /Unsafe Login/);
});

test('stalled ID times out and destroys the socket', async () => {
    const connection = createConnection();
    let callback;
    connection.imap.id = (_identity, done) => { callback = done; };
    await assert.rejects(identifyImapClient(connection, 'imap.163.com', 10), /timed out/);
    assert.equal(connection.destroyed, true);
    callback(null);
    assert.equal(connection.listenerCount('close'), 0);
});

test('connection errors and closure reject pending commands', async () => {
    for (const event of ['error', 'close']) {
        const connection = createConnection();
        connection.imap.id = () => queueMicrotask(() => connection.emit(event, new Error('socket failed')));
        await assert.rejects(identifyImapClient(connection, 'imap.163.com'), /socket failed|connection closed/);
        assert.equal(connection.listenerCount('close'), 0);
    }
});
