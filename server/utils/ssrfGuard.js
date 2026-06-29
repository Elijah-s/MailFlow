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

function getSafeAllowLoopback() {
    return process.env.NODE_ENV !== 'production' && process.env.SSRF_ALLOW_LOOPBACK === 'true';
}

function normalizeIpv4MappedIpv6(ip) {
    const normalized = String(ip || '').trim().toLowerCase();
    const dottedMatch = normalized.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (dottedMatch) {
        return net.isIP(dottedMatch[1]) === 4 ? dottedMatch[1] : null;
    }

    const hexMatch = normalized.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (!hexMatch) return null;
    const high = Number.parseInt(hexMatch[1], 16);
    const low = Number.parseInt(hexMatch[2], 16);
    if (!Number.isInteger(high) || !Number.isInteger(low)) return null;
    return [
        (high >> 8) & 0xff,
        high & 0xff,
        (low >> 8) & 0xff,
        low & 0xff,
    ].join('.');
}

function isForbiddenIp(ip, { allowLoopback }) {
    const ipVersion = net.isIP(ip);
    const mappedIpv4 = normalizeIpv4MappedIpv6(ip);
    if (mappedIpv4) {
        return isForbiddenIp(mappedIpv4, { allowLoopback });
    }

    if (ipVersion === 4) {
        if (ip === '0.0.0.0') return true;
        if (ip === '169.254.169.254') return true; // Cloud metadata (AWS/Azure/etc.)
        if (isIpv4InCidr(ip, '10.0.0.0', 8)) return true; // RFC1918 private
        if (isIpv4InCidr(ip, '172.16.0.0', 12)) return true; // RFC1918 private
        if (isIpv4InCidr(ip, '192.168.0.0', 16)) return true; // RFC1918 private
        if (isIpv4InCidr(ip, '100.64.0.0', 10)) return true; // Carrier-grade NAT
        if (isIpv4InCidr(ip, '169.254.0.0', 16)) return true; // Link-local
        if (isIpv4InCidr(ip, '192.0.0.0', 24)) return true; // IETF protocol assignments
        if (isIpv4InCidr(ip, '192.0.2.0', 24)) return true; // Documentation
        if (isIpv4InCidr(ip, '198.18.0.0', 15)) return true; // Benchmarking
        if (isIpv4InCidr(ip, '198.51.100.0', 24)) return true; // Documentation
        if (isIpv4InCidr(ip, '203.0.113.0', 24)) return true; // Documentation
        if (isIpv4InCidr(ip, '224.0.0.0', 4)) return true; // Multicast/reserved
        if (isIpv4InCidr(ip, '240.0.0.0', 4)) return true; // Reserved
        if (!allowLoopback && isIpv4InCidr(ip, '127.0.0.0', 8)) return true; // Loopback
        return false;
    }

    if (ipVersion === 6) {
        const normalized = ip.toLowerCase();
        if (normalized === '::') return true;
        if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // Unique local
        if (normalized.startsWith('fe80:')) return true; // IPv6 link-local
        if (normalized.startsWith('ff')) return true; // Multicast
        if (normalized.startsWith('2001:db8:')) return true; // Documentation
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
    getSafeAllowLoopback,
    _internal: {
        isForbiddenIp,
        normalizeIpv4MappedIpv6,
    },
};
