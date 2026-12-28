const test = require('node:test');
const assert = require('node:assert/strict');

const securityHeaders = require('../middleware/securityHeaders');
const { createRateLimiter } = require('../middleware/rateLimit');
const { getClientIp } = require('../utils/requestIp');

const originalTrustProxyCidrs = process.env.TRUST_PROXY_CIDRS;

test.afterEach(() => {
    if (originalTrustProxyCidrs === undefined) {
        delete process.env.TRUST_PROXY_CIDRS;
    } else {
        process.env.TRUST_PROXY_CIDRS = originalTrustProxyCidrs;
    }
});

function createResponse() {
    return {
        headers: {},
        statusCode: 200,
        payload: null,
        setHeader(name, value) {
            this.headers[name] = value;
        },
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.payload = payload;
            return this;
        },
    };
}

test('getClientIp trusts forwarded headers only with explicit proxy configuration', () => {
    const req = {
        headers: {
            'x-forwarded-for': '203.0.113.10, 10.0.0.5',
            'x-real-ip': '203.0.113.11',
        },
        ip: '127.0.0.1',
        socket: { remoteAddress: '127.0.0.2' },
    };

    delete process.env.TRUST_PROXY_CIDRS;
    assert.equal(getClientIp(req), '127.0.0.1');

    process.env.TRUST_PROXY_CIDRS = '127.0.0.0/8';
    assert.equal(getClientIp(req), '203.0.113.10');
});

test('getClientIp ignores spoofed forwarded headers from an untrusted direct peer', () => {
    process.env.TRUST_PROXY_CIDRS = '10.0.0.0/8';
    const req = {
        headers: { 'x-forwarded-for': '203.0.113.20' },
        ip: '198.51.100.9',
        socket: { remoteAddress: '198.51.100.9' },
    };

    assert.equal(getClientIp(req), '198.51.100.9');
});

test('securityHeaders sets baseline browser security headers', () => {
    const res = createResponse();
    let nextCalled = false;

    securityHeaders({}, res, () => {
        nextCalled = true;
    });

    assert.equal(nextCalled, true);
    assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
    assert.equal(res.headers['X-Frame-Options'], 'SAMEORIGIN');
    assert.equal(res.headers['Cross-Origin-Resource-Policy'], 'same-site');
    assert.match(res.headers['Content-Security-Policy'], /object-src 'none'/);
    assert.match(res.headers['Content-Security-Policy'], /frame-ancestors 'self'/);
});

test('rate limiter uses trusted client IP and returns 429 after limit', () => {
    process.env.TRUST_PROXY_CIDRS = '127.0.0.0/8';
    const limiter = createRateLimiter({ windowMs: 60_000, max: 1, message: 'too many' });
    const req = {
        headers: { 'x-forwarded-for': '203.0.113.20' },
        path: '/limited',
        ip: '127.0.0.1',
    };

    const first = createResponse();
    let firstNext = false;
    limiter(req, first, () => {
        firstNext = true;
    });

    const second = createResponse();
    let secondNext = false;
    limiter(req, second, () => {
        secondNext = true;
    });

    assert.equal(firstNext, true);
    assert.equal(secondNext, false);
    assert.equal(second.statusCode, 429);
    assert.deepEqual(second.payload, { error: 'too many', retryAfter: 60 });
});
