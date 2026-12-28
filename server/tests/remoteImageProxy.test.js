const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

const { fetchRemoteImage, isReferencedByEmail, parseRemoteUrl, _internal } = require('../services/remoteImageProxy');

test('parseRemoteUrl accepts http(s) on default ports only', () => {
    assert.equal(parseRemoteUrl('https://cdn.example.com/a.png').hostname, 'cdn.example.com');
    assert.throws(() => parseRemoteUrl('ftp://example.com/a.png'), /unsupported protocol/);
    assert.throws(() => parseRemoteUrl('file:///etc/passwd'), /unsupported protocol/);
    assert.throws(() => parseRemoteUrl('https://user:pass@example.com/a.png'), /credentials/);
    assert.throws(() => parseRemoteUrl('http://example.com:8080/a.png'), /port not allowed/);
    assert.throws(() => parseRemoteUrl(`https://example.com/${'a'.repeat(2100)}`), /invalid image url/);
});

test('isReferencedByEmail matches entity-encoded attribute values only', () => {
    const html = '<img src="https://t.example.com/p.gif?u=1&amp;e=2">';
    assert.equal(isReferencedByEmail('https://t.example.com/p.gif?u=1&e=2', html), true);
    assert.equal(isReferencedByEmail('https://other.example.com/x.png', html), false);
    assert.equal(isReferencedByEmail('https://t.example.com/p.gif', null), false);
});

test('safeLookup refuses private, loopback and metadata addresses', async () => {
    for (const host of ['localhost', '127.0.0.1', '10.1.2.3', '169.254.169.254', '192.168.1.5', '::1']) {
        const error = await new Promise(resolve => _internal.safeLookup(host, {}, err => resolve(err)));
        assert.ok(error, `${host} should be refused`);
    }
});

test('fetchRemoteImage refuses literal private targets before connecting', async () => {
    await assert.rejects(fetchRemoteImage('http://127.0.0.1/a.png'), error => error.status === 403);
    await assert.rejects(fetchRemoteImage('http://10.0.0.8/a.png'), error => error.status === 403);
});

test('fetchRemoteImage refuses bracketed IPv6 literals before connecting', async t => {
    const connect = t.mock.method(http, 'get', () => {
        assert.fail('private literals must be rejected before connecting');
    });
    for (const url of [
        'http://[::1]/x.png',
        'http://[fd00::1]/',
        'http://[::ffff:127.0.0.1]/',
    ]) {
        await assert.rejects(fetchRemoteImage(url), error => error.status === 403);
    }
    assert.equal(connect.mock.callCount(), 0);
});

test('normalizeHostname strips IPv6 brackets for every hop', () => {
    assert.equal(_internal.normalizeHostname('[::1]'), '::1');
    assert.equal(_internal.normalizeHostname('[::ffff:127.0.0.1]'), '::ffff:127.0.0.1');
    assert.equal(_internal.normalizeHostname('cdn.example.com'), 'cdn.example.com');
});

test('fetchRemoteImage checks private IPv4 and IPv6 literals after a redirect response', async t => {
    let destination;
    let redirects = 0;
    // Deliver an HTTP response object so the proxy's redirect branch executes.
    const connect = t.mock.method(http, 'get', (url, _options, callback) => {
        assert.equal(url.href, 'http://cdn.example.com/start.png');
        const response = new http.IncomingMessage(new PassThrough());
        response.statusCode = 302;
        response.headers = { location: destination };
        redirects++;
        callback(response);
        response.push(null);
        return new EventEmitter();
    });
    const targets = [
        'http://192.168.0.10/internal.png',
        'http://[::1]/x.png',
        'http://[fd00::1]/',
        'http://[::ffff:127.0.0.1]/',
    ];
    for (destination of targets) {
        await assert.rejects(fetchRemoteImage('http://cdn.example.com/start.png'), error => error.status === 403);
    }
    assert.equal(redirects, targets.length);
    assert.equal(connect.mock.callCount(), targets.length, 'only first hops may connect');
});

test('allowed content types exclude SVG and HTML', () => {
    assert.equal(_internal.ALLOWED_TYPES.has('image/png'), true);
    assert.equal(_internal.ALLOWED_TYPES.has('image/svg+xml'), false);
    assert.equal(_internal.ALLOWED_TYPES.has('text/html'), false);
});
