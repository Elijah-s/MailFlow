// Fetches remote images referenced by an email so the browser never contacts the sender's servers
// (tracking pixels learn neither the open time nor the office IP). Only URLs that appear in the email's
// own HTML are fetched, every hop is resolved and checked against private ranges, and the socket is
// pinned to the checked address so DNS cannot change between the check and the connection.
const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');
const { _internal: { isForbiddenIp } } = require('../utils/ssrfGuard');

const MAX_BYTES = 5 * 1024 * 1024;
const TIMEOUT_MS = 8000;
const MAX_REDIRECTS = 3;
const MAX_URL_LENGTH = 2048;
const ALLOWED_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp', 'image/x-icon', 'image/vnd.microsoft.icon']);

function remoteImageError(message, status = 400) {
    return Object.assign(new Error(message), { status });
}

function decodeHtmlEntities(value) {
    return String(value || '')
        .replace(/&amp;/gi, '&')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
        .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number.parseInt(dec, 10)));
}

function parseRemoteUrl(raw) {
    const value = String(raw || '').trim();
    if (!value || value.length > MAX_URL_LENGTH) throw remoteImageError('invalid image url');
    let parsed;
    try {
        parsed = new URL(value);
    } catch {
        throw remoteImageError('invalid image url');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw remoteImageError('unsupported protocol');
    if (parsed.username || parsed.password) throw remoteImageError('credentials in url are not allowed');
    if (parsed.port && !['80', '443'].includes(parsed.port)) throw remoteImageError('port not allowed');
    return parsed;
}

/** True when the URL is referenced by the email's HTML (attribute values are entity-encoded in storage). */
function isReferencedByEmail(url, htmlBody) {
    if (!htmlBody) return false;
    return decodeHtmlEntities(htmlBody).includes(url);
}

function normalizeHostname(hostname) {
    const value = String(hostname || '').trim();
    if (value.startsWith('[') && value.endsWith(']')) return value.slice(1, -1);
    return value;
}

function safeLookup(hostname, options, callback) {
    dns.lookup(normalizeHostname(hostname), { all: true, verbatim: true }, (error, addresses) => {
        if (error) return callback(error);
        const list = Array.isArray(addresses) ? addresses : [];
        if (!list.length) return callback(remoteImageError('host could not be resolved', 502));
        const forbidden = list.find(item => isForbiddenIp(item.address, { allowLoopback: false }));
        if (forbidden) return callback(remoteImageError('target address is not allowed', 403));
        const first = list[0];
        if (options && options.all) return callback(null, list);
        return callback(null, first.address, first.family);
    });
}

function requestOnce(url) {
    return new Promise((resolve, reject) => {
        const hostname = normalizeHostname(url.hostname);
        if (net.isIP(hostname) && isForbiddenIp(hostname, { allowLoopback: false })) {
            reject(remoteImageError('target address is not allowed', 403));
            return;
        }
        const client = url.protocol === 'https:' ? https : http;
        const request = client.get(url, {
            lookup: safeLookup,
            timeout: TIMEOUT_MS,
            headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MailImageProxy/1.0)', Accept: 'image/*' },
        }, response => resolve(response));
        request.on('timeout', () => request.destroy(remoteImageError('remote image timed out', 504)));
        request.on('error', error => reject(error.status ? error : remoteImageError('remote image unavailable', 502)));
    });
}

async function fetchRemoteImage(rawUrl) {
    let url = parseRemoteUrl(rawUrl);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        const response = await requestOnce(url);
        if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
            response.resume();
            url = parseRemoteUrl(new URL(response.headers.location, url).toString());
            continue;
        }
        if (response.statusCode !== 200) {
            response.resume();
            throw remoteImageError('remote image unavailable', 502);
        }
        const contentType = String(response.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (!ALLOWED_TYPES.has(contentType)) {
            response.resume();
            throw remoteImageError('not an allowed image type', 415);
        }
        const declared = Number.parseInt(response.headers['content-length'] || '0', 10);
        if (declared > MAX_BYTES) {
            response.resume();
            throw remoteImageError('image too large', 413);
        }
        const chunks = [];
        let total = 0;
        await new Promise((resolve, reject) => {
            response.on('data', chunk => {
                total += chunk.length;
                if (total > MAX_BYTES) {
                    response.destroy();
                    reject(remoteImageError('image too large', 413));
                    return;
                }
                chunks.push(chunk);
            });
            response.on('end', resolve);
            response.on('error', () => reject(remoteImageError('remote image unavailable', 502)));
        });
        return { contentType, body: Buffer.concat(chunks) };
    }
    throw remoteImageError('too many redirects', 502);
}

module.exports = {
    fetchRemoteImage,
    isReferencedByEmail,
    parseRemoteUrl,
    _internal: { decodeHtmlEntities, normalizeHostname, safeLookup, ALLOWED_TYPES, MAX_BYTES },
};
