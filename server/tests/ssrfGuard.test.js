const test = require('node:test');
const assert = require('node:assert/strict');

const { assertSafeHost, assertSafeHttpUrl, getSafeAllowLoopback } = require('../utils/ssrfGuard');

test('ssrfGuard rejects RFC1918 IPv4 provider targets', async () => {
    await assert.rejects(() => assertSafeHttpUrl('https://10.0.0.1/v1'), /Target IP is not allowed/);
    await assert.rejects(() => assertSafeHttpUrl('https://172.16.1.1/v1'), /Target IP is not allowed/);
    await assert.rejects(() => assertSafeHttpUrl('https://192.168.1.1/v1'), /Target IP is not allowed/);
});

test('ssrfGuard rejects IPv6 ULA, link-local, and multicast provider targets', async () => {
    await assert.rejects(() => assertSafeHost('fd00::1'), /Target IP is not allowed/);
    await assert.rejects(() => assertSafeHost('fe80::1'), /Target IP is not allowed/);
    await assert.rejects(() => assertSafeHost('ff02::1'), /Target IP is not allowed/);
});

test('ssrfGuard rejects DNS results that resolve to private addresses', async () => {
    await assert.rejects(() => assertSafeHost('localhost'), /Loopback hostnames are not allowed/);
});

test('ssrfGuard rejects IPv4-mapped IPv6 loopback and private addresses', async () => {
    await assert.rejects(() => assertSafeHost('::ffff:127.0.0.1'), /Target IP is not allowed/);
    await assert.rejects(() => assertSafeHost('::ffff:10.0.0.1'), /Target IP is not allowed/);
    await assert.rejects(() => assertSafeHost('::ffff:7f00:1'), /Target IP is not allowed/);
    await assert.rejects(() => assertSafeHost('::ffff:a00:1'), /Target IP is not allowed/);
    await assert.rejects(() => assertSafeHost('::ffff:c0a8:101'), /Target IP is not allowed/);
});

test('ssrfGuard never allows loopback in production even when env flag is set', () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousAllow = process.env.SSRF_ALLOW_LOOPBACK;
    process.env.NODE_ENV = 'production';
    process.env.SSRF_ALLOW_LOOPBACK = 'true';

    try {
        assert.equal(getSafeAllowLoopback(), false);
    } finally {
        if (previousNodeEnv === undefined) {
            delete process.env.NODE_ENV;
        } else {
            process.env.NODE_ENV = previousNodeEnv;
        }
        if (previousAllow === undefined) {
            delete process.env.SSRF_ALLOW_LOOPBACK;
        } else {
            process.env.SSRF_ALLOW_LOOPBACK = previousAllow;
        }
    }
});
