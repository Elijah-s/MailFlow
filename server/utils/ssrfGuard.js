const dns = require('dns').promises;
const net = require('net');

function ipv4ToInt(ip) {
    return ip.split('.').reduce((acc, octet) => (acc << 8) + Number(octet), 0) >>> 0;
}

function isIpv4InCidr(ip, base, maskBits) {
    const ipInt = ipv4ToInt(ip);
    const baseInt = ipv4ToInt(base);
    const mask = maskBits === 0 ? 0 : (0xffffffff << (32 - maskBits)) >>> 0;
    return (ipInt & mask) === (baseInt & mask);
}

function isForbiddenIp(ip, { allowLoopback }) {
    const ipVersion = net.isIP(ip);
    if (ipVersion === 4) {
        if (ip === '0.0.0.0') return true;
        if (ip === '169.254.169.254') return true; // Cloud metadata (AWS/Azure/etc.)
        if (isIpv4InCidr(ip, '169.254.0.0', 16)) return true; // Link-local
        if (!allowLoopback && isIpv4InCidr(ip, '127.0.0.0', 8)) return true; // Loopback
        return false;
    }

    if (ipVersion === 6) {
        const normalized = ip.toLowerCase();
        if (normalized === '::') return true;
        if (normalized.startsWith('fe80:')) return true; // IPv6 link-local
        if (!allowLoopback && normalized === '::1') return true;
        return false;
    }

    return false;
}

function isLikelyLoopbackHostname(hostname) {
    const h = String(hostname || '').trim().toLowerCase();
    return h === 'localhost' || h.endsWith('.localhost') || h === 'host.docker.internal';
}

async function assertSafeHost(host, options = {}) {
    const hostname = String(host || '').trim();
    const allowLoopback = options.allowLoopback === true;

    if (!hostname) {
        throw new Error('Host is required');
    }

    if (!allowLoopback && isLikelyLoopbackHostname(hostname)) {
        throw new Error('Loopback hostnames are not allowed');
    }

    const ipVersion = net.isIP(hostname);
    if (ipVersion) {
        if (isForbiddenIp(hostname, { allowLoopback })) {
            throw new Error('Target IP is not allowed');
        }
        return;
    }

    const results = await dns.lookup(hostname, { all: true, verbatim: true });
    if (!results || results.length === 0) {
        throw new Error('Host could not be resolved');
    }

    for (const item of results) {
        if (isForbiddenIp(item.address, { allowLoopback })) {
            throw new Error('Resolved IP is not allowed');
        }
    }
}

async function assertSafeHttpUrl(url, options = {}) {
    const raw = String(url || '').trim();
    if (!raw) throw new Error('URL is required');

    let parsed;
    try {
        parsed = new URL(raw);
    } catch {
        throw new Error('Invalid URL');
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('Only http/https URLs are allowed');
    }

    await assertSafeHost(parsed.hostname, options);
}

module.exports = {
    assertSafeHost,
    assertSafeHttpUrl,
};
