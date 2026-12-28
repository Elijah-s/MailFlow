const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
    MAX_STRING_LENGTH,
    installSafeConsole,
    sanitizeLogValue,
    sanitizeString,
} = require('../utils/safeConsole');

test('safe console removes credentials and direct identifiers from strings', () => {
    const input = 'subject=Private order, accountEmail=agent@example.com '
        + 'sso_code=opaque&token=secret authorization=Bearer abc123 X-API-Key: key123 '
        + 'Incorrect API key provided: sk-private-secret';
    const output = sanitizeString(input);

    assert.doesNotMatch(output, /Private order|agent@example\.com|opaque|secret|abc123|key123|sk-private/);
    assert.match(output, /subject=\[redacted\]/);
    assert.match(output, /accountEmail=\[redacted\]/);
});

test('safe console removes arbitrary URL queries, query fragments, encoded emails, and cookies', () => {
    const input = 'GET https://example.test/path?customer=user%40example.com&opaque=value '
        + '?code=private Cookie: session=private; theme=dark Set-Cookie=other=private';
    const output = sanitizeString(input);

    assert.doesNotMatch(output, /customer=|user%40example|opaque=|code=private|session=private|other=private/);
    assert.match(output, /\?\[redacted-query\]/);
    assert.match(output, /Cookie: \[redacted\]/);
});

test('safe console removes display names, quoted emails, JSON fields, and SQL subjects', () => {
    const output = sanitizeString('Sender: Private Name / 私密姓名 <private@example.com> '
        + '"private person"@example.com {"displayName":"Private Person"} '
        + '"subject" = \'Private Subject\'');
    assert.doesNotMatch(output, /Private Name|私密姓名|private@example|private person|Private Person|Private Subject/);
});

test('safe console removes unstructured error details', () => {
    assert.equal(
        sanitizeString('[Provider] Request failed: Private Person discussed a confidential subject'),
        '[Provider] Request failed: [redacted]'
    );
    assert.equal(
        sanitizeString('[IMAP Sync] Parse error: first line\nPrivate Person discussed Private Subject'),
        '[IMAP Sync] Parse error: [redacted]'
    );
    assert.equal(
        sanitizeString('[Dispute] 记录查询日志失败: Private Person discussed Private Subject'),
        '[Dispute] 记录查询日志失败: [redacted]'
    );
});

test('safe console redacts subjects embedded in operational log messages', () => {
    assert.equal(
        sanitizeString('[Spam Filter] Analyzing: Customer private subject...'),
        '[Spam Filter] Analyzing: [redacted]'
    );
    assert.equal(
        sanitizeString('[TranslationPreloader] Enqueued body job#4 (queued): Private subject...'),
        '[TranslationPreloader] Enqueued body job#4 (queued): [redacted]'
    );
    assert.equal(
        sanitizeString('[IMAP Sync] OK [INBOX] Customer Name: Private subject...'),
        '[IMAP Sync] OK [INBOX] [redacted]'
    );
});

test('safe console omits objects without invoking Error getters or Proxy traps', () => {
    let getterCalls = 0;
    const error = new Error('private');
    Object.defineProperty(error, 'message', {
        configurable: true,
        get() {
            getterCalls += 1;
            throw new Error('must not execute');
        },
    });

    let proxyCalls = 0;
    const proxy = new Proxy({}, {
        get() { proxyCalls += 1; throw new Error('must not execute'); },
        ownKeys() { proxyCalls += 1; throw new Error('must not execute'); },
        getOwnPropertyDescriptor() { proxyCalls += 1; throw new Error('must not execute'); },
        getPrototypeOf() { proxyCalls += 1; throw new Error('must not execute'); },
    });

    assert.equal(sanitizeLogValue(error), '[object omitted]');
    assert.equal(sanitizeLogValue(proxy), '[object omitted]');
    assert.equal(getterCalls, 0);
    assert.equal(proxyCalls, 0);
});

test('safe console omits long strings so secrets cannot cross the length boundary', () => {
    const jwt = 'eyJprivateheader12345.eyJprivatepayload12345.private-signature-value';
    const output = sanitizeString(`${'x'.repeat(MAX_STRING_LENGTH - 20)}${jwt} private.person@example.com`);
    assert.equal(output, `[string omitted length=${MAX_STRING_LENGTH - 20 + jwt.length + 27}]`);
    assert.doesNotMatch(output, /eyJ|private|person/);
});

test('installed safe console wraps common methods and never throws when output fails', () => {
    const captured = [];
    const target = {};
    for (const method of ['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir', 'table', 'assert']) {
        target[method] = (...args) => {
            captured.push([method, ...args]);
            if (method === 'error') throw new Error('output unavailable');
        };
    }

    assert.equal(installSafeConsole({ force: true, target }), true);
    assert.doesNotThrow(() => target.error('request failed', 'Private Person discussed a confidential subject'));
    assert.doesNotThrow(() => target.trace('private@example.com', { email: 'private@example.com' }));
    assert.doesNotThrow(() => target.dir({ token: 'private-token' }));
    assert.doesNotThrow(() => target.table([{ subject: 'private-subject' }]));
    assert.doesNotThrow(() => target.assert(false, '?code=private'));
    const serialized = JSON.stringify(captured);
    assert.doesNotMatch(serialized, /Private Person|confidential subject|private@example|private-token|private-subject|code=private/);
    assert.match(serialized, /string detail omitted/);
    assert.match(serialized, /object omitted/);
});

test('production entrypoint installs safe console before exception handlers and imports', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
    const installAt = source.indexOf('installSafeConsole();');
    assert.ok(installAt >= 0);
    assert.ok(installAt < source.indexOf("process.on('uncaughtException'"));
    assert.ok(installAt < source.indexOf("require('dotenv').config()"));
});
