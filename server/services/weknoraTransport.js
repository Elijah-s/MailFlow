'use strict';

const fs = require('fs');
const http = require('http');
const https = require('https');
const { failure } = require('./knowledgeAdmin/errors');

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const MAX_CACHED_FILES = 16;
const fileReadCache = new Map();

function clearFileCache() {
    fileReadCache.clear();
}

async function readCachedFile(filePath, encoding = null) {
    const cacheKey = `${filePath}::${encoding || 'buffer'}`;
    try {
        const stat = await fs.promises.stat(filePath);
        const cached = fileReadCache.get(cacheKey);
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
            return cached.value;
        }
        const value = encoding
            ? await fs.promises.readFile(filePath, encoding)
            : await fs.promises.readFile(filePath);
        if (fileReadCache.size >= MAX_CACHED_FILES && !fileReadCache.has(cacheKey)) {
            const oldestKey = fileReadCache.keys().next().value;
            if (oldestKey !== undefined) fileReadCache.delete(oldestKey);
        }
        fileReadCache.set(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, value });
        return value;
    } catch (error) {
        fileReadCache.delete(cacheKey);
        throw error;
    }
}

async function readConfig({ write = false } = {}) {
    const base = String(process.env.KNOWLEDGE_WEKNORA_BASE_URL || '').trim().replace(/\/+$/, '');
    const keyFile = write ? process.env.KNOWLEDGE_WEKNORA_WRITE_API_KEY_FILE || '/run/mail-knowledge/write-api-key.txt'
        : process.env.KNOWLEDGE_WEKNORA_API_KEY_FILE || '/run/mail-knowledge/retrieval-api-key.txt';
    let apiKey = '';
    try { apiKey = String(await readCachedFile(keyFile, 'utf8')).trim(); }
    catch (error) {
        if (!['ENOENT', 'EACCES'].includes(error.code)) throw error;
    }
    if (!apiKey) {
        const envKey = write ? process.env.KNOWLEDGE_WEKNORA_WRITE_API_KEY : process.env.KNOWLEDGE_WEKNORA_API_KEY;
        apiKey = String(envKey || '').trim();
    }
    if (!apiKey) throw failure(write ? '未配置写入密钥' : '知识库服务未配置', 503);
    if (!base) throw failure('知识库服务未配置', 503);
    const caFile = process.env.KNOWLEDGE_WEKNORA_CA_FILE;
    const ca = caFile ? await readCachedFile(caFile) : undefined;
    return { base, apiKey, ca,
        userId: write ? 'mail-knowledge-admin' : process.env.KNOWLEDGE_WEKNORA_USER_ID || 'mail-retrieval' };
}

function createClient({ write = false } = {}) {
    async function requestRaw(method, path, body, signal, { maxBytes = Infinity, accept, headers: extraHeaders, rawBody, timeoutMs } = {}) {
        const config = await readConfig({ write });
        const url = new URL(`${config.base}${path}`);
        const payload = rawBody ?? (body === undefined ? null : JSON.stringify(body));
        const headers = { 'X-API-Key': config.apiKey, 'X-External-User-ID': config.userId, ...extraHeaders };
        if (payload !== null) {
            if (!rawBody) headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = Buffer.byteLength(payload);
        }
        return new Promise((resolve, reject) => {
            let settled = false;
            const fail = (reason, upstreamStatus) => {
                if (settled) return;
                settled = true;
                console.error(`[Knowledge] WeKnora ${method} ${path.split('?')[0]} failed: ${reason}`);
                const message = write && upstreamStatus === 409 ? '文档内容已存在，请重新生成草稿' : '知识库服务暂时不可用';
                reject(Object.assign(failure(message, write && upstreamStatus === 409 ? 409 : 503), { upstreamStatus }));
            };
            const req = (url.protocol === 'http:' ? http : https).request(url, {
                method, headers, ...(url.protocol === 'https:' && config.ca ? { ca: config.ca } : {}),
            }, res => {
                if (res.statusCode < 200 || res.statusCode >= 300) { res.resume(); return fail(`HTTP ${res.statusCode}`, res.statusCode); }
                const contentType = String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
                if (accept && !accept.includes(contentType)) { res.resume(); return fail(`unexpected content type ${contentType}`); }
                const chunks = [];
                let size = 0;
                res.on('data', chunk => {
                    size += chunk.length;
                    if (size > maxBytes) { fail('response too large'); req.destroy(); return; }
                    chunks.push(chunk);
                });
                res.on('error', error => fail(error.code || 'response error'));
                res.on('end', () => { if (!settled) { settled = true; resolve({ contentType, body: Buffer.concat(chunks) }); } });
            });
            const abort = () => req.destroy(new Error('aborted'));
            const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
                ? Math.max(100, Math.floor(timeoutMs))
                : 30_000;
            const timer = setTimeout(abort, effectiveTimeoutMs);
            signal?.addEventListener('abort', abort, { once: true });
            if (signal?.aborted) abort();
            req.on('error', error => fail(error.code || error.message));
            req.on('close', () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); });
            req.end(payload);
        });
    }

    async function requestJson(method, path, body, signal, options) {
        const { body: raw } = await requestRaw(method, path, body, signal, options);
        try { return JSON.parse(raw.toString('utf8')); }
        catch { throw failure(write ? '知识库服务返回了无效数据' : '知识库服务暂时不可用', 503); }
    }
    return { requestRaw, requestJson };
}

module.exports = {
    createClient,
    failure,
    MAX_IMAGE_BYTES,
    IMAGE_TYPES,
    _internal: {
        readConfig,
        readCachedFile,
        clearFileCache,
    },
};
