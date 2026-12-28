const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const dns = require('node:dns');

function createFixture() {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mail-unit-'));
    const env = { PATH: process.env.PATH, NODE_ENV: 'test', TZ: 'Asia/Shanghai',
        NODE_OPTIONS: '--require=' + JSON.stringify(__filename), TMPDIR: root, TMP: root, TEMP: root, MAIL_TEST_ROOT: root,
        DB_HOST: '127.0.0.1', DB_PORT: '1', DB_NAME: 'synthetic_mail_test',
        DISABLE_SCHEDULED_TASKS: 'true', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
    return { root, env, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function install() {
    // Each Node test file runs in a separate process. Keep even their attachment fixtures apart.
    const root = fs.mkdtempSync(path.join(process.env.MAIL_TEST_ROOT, 'file-'));
    process.env.MAIL_TEST_UPLOADS = path.join(root, 'uploads');
    process.env.MAIL_TEST_CONFIG = path.join(root, 'runtime-config');
    for (const dir of [process.env.MAIL_TEST_UPLOADS, process.env.MAIL_TEST_CONFIG]) fs.mkdirSync(dir);
    const datagram = require('node:dgram');
    datagram.createSocket = () => { throw new Error('UDP disabled in unit tests'); };
    const dotenv = require('dotenv');
    dotenv.config = dotenv.configDotenv = () => ({ parsed: {} });
    function check(host) {
        if (!['127.0.0.1', 'localhost', '::1', '::ffff:127.0.0.1'].includes(host)) {
            throw new Error('Test network restricted to loopback');
        }
    }
    const connect = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function (...args) {
        const first = Array.isArray(args[0]) ? args[0][0] : args[0];
        if (typeof first === 'object') {
            if (first.path) throw new Error('External socket disabled in tests');
            if (first.host && first.host.endsWith('.invalid')) {
                // Synthetic DNS fixtures may model public names. Verify the resolved socket address as well.
                const lookup = first.lookup || dns.lookup;
                first.lookup = (host, options, cb) => lookup(host, options, (error, records, family) => {
                    if (!error) {
                        try { for (const record of [].concat(records)) check(record.address || record); }
                        catch (err) { cb(err); return; }
                    }
                    cb(error, records, family);
                });
            } else check(first.host ?? 'localhost');
        } else if (typeof first === 'string' && !/^\d+$/.test(first)) throw new Error('External socket disabled in tests');
        else check(typeof args[1] === 'string' ? args[1] : 'localhost');
        return connect.apply(this, args);
    };
    for (const api of [dns, dns.promises]) {
        for (const method of Object.keys(api).filter(k => /^(lookup|resolve|reverse)/.test(k))) {
            const original = api[method];
            api[method] = function (host, ...args) {
                // dns.lookup on an IP literal performs no DNS query. Socket checks still apply.
                if (method !== 'lookup' || !net.isIP(host)) check(host);
                return original.call(this, host, ...args);
            };
        }
    }
}
if (process.env.MAIL_TEST_ROOT) install();
module.exports = { createFixture };
