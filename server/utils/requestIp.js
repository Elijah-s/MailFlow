function parseTrustedProxyCidrs(value = process.env.TRUST_PROXY_CIDRS) {
    return String(value || '')
        .split(',')
        .map(item => item.trim())
        .filter(Boolean);
}

function shouldTrustProxy() {
    return parseTrustedProxyCidrs().length > 0;
}

function getExpressTrustProxy() {
    const cidrs = parseTrustedProxyCidrs();
    return cidrs.length > 0 ? cidrs : false;
}

function isTrustedRequestProxy(req) {
    const cidrs = parseTrustedProxyCidrs();
    if (cidrs.length > 0) {
        const remoteAddress = req.socket?.remoteAddress || req.connection?.remoteAddress;
        if (!remoteAddress) return false;
        try {
            return proxyaddr.compile(cidrs)(remoteAddress);
        } catch {
            return false;
        }
    }
    return false;
}

function getClientIp(req) {
    if (shouldTrustProxy() && isTrustedRequestProxy(req)) {
        const forwardedFor = String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
        if (forwardedFor) return forwardedFor;

        const realIp = String(req.headers?.['x-real-ip'] || '').trim();
        if (realIp) return realIp;
    }

    return req.ip || req.socket?.remoteAddress || req.connection?.remoteAddress || 'unknown';
}

module.exports = {
    getClientIp,
    getExpressTrustProxy,
};
const proxyaddr = require('proxy-addr');
