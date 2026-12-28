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

function parseIpv6Groups(ip) {
    const raw = String(ip || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
    const zoneIndex = raw.indexOf('%');
    const clean = zoneIndex >= 0 ? raw.slice(0, zoneIndex) : raw;
    if (net.isIP(clean) !== 6) return null;

    let expanded = clean;
    // Handle trailing dotted IPv4 embedded inside IPv6 (e.g. ::ffff:127.0.0.1 or 0:0:0:0:0:ffff:127.0.0.1)
    const lastColon = expanded.lastIndexOf(':');
    if (lastColon >= 0 && expanded.slice(lastColon + 1).includes('.')) {
        const ipv4Part = expanded.slice(lastColon + 1);
        if (net.isIP(ipv4Part) !== 4) return null;
        const octets = ipv4Part.split('.').map(Number);
        const hi = ((octets[0] << 8) | octets[1]).toString(16);
        const lo = ((octets[2] << 8) | octets[3]).toString(16);
        expanded = `${expanded.slice(0, lastColon)}:${hi}:${lo}`;
    }

    const halves = expanded.split('::');
    if (halves.length > 2) return null;
    const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;

    const groups = [
        ...left.map(part => Number.parseInt(part, 16)),
        ...Array(missing).fill(0),
        ...right.map(part => Number.parseInt(part, 16)),
    ];
    if (groups.length !== 8 || groups.some(n => !Number.isInteger(n) || n < 0 || n > 0xffff)) {
        return null;
    }
    return groups;
}

function normalizeIpv4MappedIpv6(ip) {
    const groups = parseIpv6Groups(ip);
    if (!groups) return null;
    // ::ffff:0:0/96 (IPv4-mapped) or ::0:0/96 excluding :: and ::1 (IPv4-compatible)
    const isMapped = groups[0] === 0 && groups[1] === 0 && groups[2] === 0
        && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff;
    // 64:ff9b::/96 (NAT64 well-known prefix)
    const isNat64 = groups[0] === 0x0064 && groups[1] === 0xff9b
        && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0;
    if (!isMapped && !isNat64) return null;
    return [
        (groups[6] >> 8) & 0xff,
        groups[6] & 0xff,
        (groups[7] >> 8) & 0xff,
        groups[7] & 0xff,
    ].join('.');
}

function isForbiddenIp(ip, { allowLoopback }) {
    const cleanIp = String(ip || '').trim().replace(/^\[|\]$/g, '');
    const ipVersion = net.isIP(cleanIp);
    const mappedIpv4 = normalizeIpv4MappedIpv6(cleanIp);
    if (mappedIpv4) {
        return isForbiddenIp(mappedIpv4, { allowLoopback });
    }

    if (ipVersion === 4) {
        if (isIpv4InCidr(cleanIp, '0.0.0.0', 8)) return true; // "This network" / 0.0.0.0/8
        if (cleanIp === '169.254.169.254') return true; // Cloud metadata (AWS/Azure/etc.)
        if (isIpv4InCidr(cleanIp, '10.0.0.0', 8)) return true; // RFC1918 private
        if (isIpv4InCidr(cleanIp, '172.16.0.0', 12)) return true; // RFC1918 private
        if (isIpv4InCidr(cleanIp, '192.168.0.0', 16)) return true; // RFC1918 private
        if (isIpv4InCidr(cleanIp, '100.64.0.0', 10)) return true; // Carrier-grade NAT
        if (isIpv4InCidr(cleanIp, '169.254.0.0', 16)) return true; // Link-local
        if (isIpv4InCidr(cleanIp, '192.0.0.0', 24)) return true; // IETF protocol assignments
        if (isIpv4InCidr(cleanIp, '192.0.2.0', 24)) return true; // Documentation
        if (isIpv4InCidr(cleanIp, '198.18.0.0', 15)) return true; // Benchmarking
        if (isIpv4InCidr(cleanIp, '198.51.100.0', 24)) return true; // Documentation
        if (isIpv4InCidr(cleanIp, '203.0.113.0', 24)) return true; // Documentation
        if (isIpv4InCidr(cleanIp, '224.0.0.0', 4)) return true; // Multicast/reserved
        if (isIpv4InCidr(cleanIp, '240.0.0.0', 4)) return true; // Reserved
        if (!allowLoopback && isIpv4InCidr(cleanIp, '127.0.0.0', 8)) return true; // Loopback
        return false;
    }

    if (ipVersion === 6) {
        const groups = parseIpv6Groups(cleanIp);
        if (!groups) return true;
        const allZero = groups.every(g => g === 0);
        if (allZero) return true; // ::
        const isLoopback = groups.slice(0, 7).every(g => g === 0) && groups[7] === 1;
        if (!allowLoopback && isLoopback) return true; // ::1 in any expanded/compressed form
        if ((groups[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 Unique local
        if ((groups[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 Link-local (fe80..febf)
        if ((groups[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 Deprecated site-local
        if ((groups[0] & 0xff00) === 0xff00) return true; // ff00::/8 Multicast
        if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true; // 2001:db8::/32 Documentation
        return false;
    }

    return false;
}

function isLikelyLoopbackHostname(hostname) {
    const h = String(hostname || '').trim().toLowerCase();
    return h === 'localhost' || h.endsWith('.localhost') || h === 'host.docker.internal';
}

async function assertSafeHost(host, options = {}) {
    const hostname = String(host || '').trim().replace(/^\[|\]$/g, '');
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
        return [{ address: hostname, family: ipVersion }];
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
    return results;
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
