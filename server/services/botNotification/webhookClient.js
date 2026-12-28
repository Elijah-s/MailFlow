const crypto = require('crypto');
const net = require('net');
const { isValidExternalCodeFormat } = require('../../utils/externalAccounts');
const { assertSafeHost, _internal: ssrfInternal } = require('../../utils/ssrfGuard');

const MAX_WEBHOOK_URL_LENGTH = 1024;
const MAX_PROVIDER_INFO_LENGTH = 500;
const MAX_RESPONSE_BYTES = 8192;

class BotNotificationWebhookError extends Error {
    constructor(code, message) {
        super(message ? `${code}: ${message}` : code);
        this.code = code;
    }
}

function generateSign(timestamp, secret) {
    const key = `${timestamp}\n${secret}`;
    return crypto.createHmac('sha256', key).update('').digest('base64');
}

function parseAllowedHosts(rawAllowlist = process.env.BOT_WEBHOOK_ALLOWED_HOSTS) {
    const list = String(rawAllowlist || '')
        .split(',')
        .map(item => item.trim().toLowerCase())
        .filter(Boolean);
    return list.length > 0 ? new Set(list) : null;
}

function isHostAllowed(hostname, allowedHosts) {
    if (!allowedHosts || allowedHosts.size === 0) return true;
    const normalized = String(hostname || '').trim().toLowerCase();
    for (const pattern of allowedHosts) {
        if (pattern.startsWith('*.')) {
            const suffix = pattern.slice(1);
            if (normalized.endsWith(suffix) && normalized.length > suffix.length) return true;
        } else if (normalized === pattern) {
            return true;
        }
    }
    return false;
}

function validateWebhookUrl(rawValue, options = {}) {
    if (typeof rawValue !== 'string') {
        throw new BotNotificationWebhookError('BOT_NOTIFICATION_INVALID_WEBHOOK', 'webhook URL must be a string');
    }
    // eslint-disable-next-line no-control-regex -- rejects control characters in a runtime URL
    if (rawValue !== rawValue.trim() || /[\u0000-\u001F\u007F]/.test(rawValue)) {
        throw new BotNotificationWebhookError('BOT_NOTIFICATION_INVALID_WEBHOOK', 'webhook URL must be canonical');
    }
    if (!rawValue || rawValue.length > MAX_WEBHOOK_URL_LENGTH) {
        throw new BotNotificationWebhookError('BOT_NOTIFICATION_INVALID_WEBHOOK', 'webhook URL is too long');
    }

    let parsed;
    try {
        parsed = new URL(rawValue);
    } catch {
        throw new BotNotificationWebhookError('BOT_NOTIFICATION_INVALID_WEBHOOK', 'webhook URL is invalid');
    }

    const hostname = parsed.hostname.toLowerCase();
    if (
        parsed.protocol !== 'https:' ||
        parsed.username !== '' ||
        parsed.password !== '' ||
        parsed.hash !== '' ||
        !hostname ||
        hostname.endsWith('.') ||
        hostname === 'localhost' ||
        hostname.endsWith('.localhost') ||
        hostname === 'host.docker.internal'
    ) {
        throw new BotNotificationWebhookError('BOT_NOTIFICATION_INVALID_WEBHOOK', 'webhook URL is not canonical');
    }

    // Reject uppercase hostnames or explicit default :443 port to keep canonical deduplication fingerprints stable.
    if (parsed.href !== rawValue) {
        throw new BotNotificationWebhookError('BOT_NOTIFICATION_INVALID_WEBHOOK', 'webhook URL is not canonical');
    }

    const cleanHost = hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(cleanHost) && ssrfInternal.isForbiddenIp(cleanHost, { allowLoopback: false })) {
        throw new BotNotificationWebhookError('BOT_NOTIFICATION_INVALID_WEBHOOK', 'webhook URL target IP is not allowed');
    }

    const allowedHosts = options.allowedHosts !== undefined
        ? (options.allowedHosts ? new Set(options.allowedHosts.map(h => String(h).trim().toLowerCase()).filter(Boolean)) : null)
        : parseAllowedHosts();
    if (!isHostAllowed(hostname, allowedHosts)) {
        throw new BotNotificationWebhookError('BOT_NOTIFICATION_INVALID_WEBHOOK', 'webhook URL host is not in allowlist');
    }

    const pathSegments = parsed.pathname.split('/').filter(Boolean);
    const token = pathSegments[pathSegments.length - 1] || '';

    return { url: rawValue, hostname, token };
}

function assertBusinessLine(value) {
    if (!isValidExternalCodeFormat(value) || String(value) !== String(value).trim().toUpperCase()) {
        throw new BotNotificationWebhookError('INVALID_BUSINESS_LINE', 'invalid business line');
    }
}

function renderNotificationText({ businessLine, count }) {
    assertBusinessLine(businessLine);
    if (!Number.isSafeInteger(count) || count <= 0) {
        throw new BotNotificationWebhookError('INVALID_NOTIFICATION_COUNT', 'notification count must be positive');
    }
    return `【新邮件通知（每小时汇总）】\n业务线：${businessLine}\n邮件数量：${count}封`;
}

function renderTestNotificationText() {
    return '【新邮件通知（测试）】\n业务线：TEST\n邮件数量：0封';
}

function sanitizeProviderInfo(info, secrets = []) {
    // eslint-disable-next-line no-control-regex -- sanitizes control characters from provider diagnostics
    let text = String(info || '').replace(/[\u0000-\u001F\u007F]/g, ' ').slice(0, MAX_PROVIDER_INFO_LENGTH);
    for (const secret of secrets) {
        const value = String(secret || '');
        if (value.length === 0) continue;
        text = text.split(value).join('[redacted]');
    }
    text = text.replace(/\bhttps?:\/\/[^\s"'<>]+/gi, '[webhook-url-redacted]');
    text = text.replace(/("sign"\s*:\s*")[^"]+(")/gi, '$1[redacted]$2');
    return text.slice(0, MAX_PROVIDER_INFO_LENGTH);
}

async function defaultTransport(request) {
    if (typeof fetch !== 'function') {
        throw new BotNotificationWebhookError('BOT_NOTIFICATION_PROVIDER_UNAVAILABLE', 'fetch is unavailable');
    }

    // DNS-level SSRF protection before dispatching outbound HTTP request.
    const parsed = new URL(request.url);
    try {
        await assertSafeHost(parsed.hostname, { allowLoopback: false });
    } catch {
        throw new BotNotificationWebhookError('BOT_NOTIFICATION_INVALID_WEBHOOK', 'webhook URL resolved to a forbidden IP');
    }

    const controller = new AbortController();
    const abortFromCaller = () => controller.abort(request.signal?.reason);
    if (request.signal?.aborted) {
        abortFromCaller();
    } else {
        request.signal?.addEventListener('abort', abortFromCaller, { once: true });
    }
    const timeout = setTimeout(() => controller.abort(), request.timeoutMs);
    try {
        const response = await fetch(request.url, {
            method: request.method,
            headers: request.headers,
            body: request.body,
            redirect: 'manual',
            signal: controller.signal,
        });

        if (response.status >= 300 && response.status < 400) {
            return { httpStatus: response.status, bodyText: '', redirected: true };
        }

        const reader = response.body?.getReader ? response.body.getReader() : null;
        if (!reader) {
            return { httpStatus: response.status, bodyText: await response.text() };
        }

        const chunks = [];
        let total = 0;
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > MAX_RESPONSE_BYTES) {
                throw new BotNotificationWebhookError('BOT_NOTIFICATION_PROVIDER_REJECTED', 'provider response too large');
            }
            chunks.push(value);
        }
        return {
            httpStatus: response.status,
            bodyText: Buffer.concat(chunks.map(chunk => Buffer.from(chunk))).toString('utf8'),
        };
    } finally {
        clearTimeout(timeout);
        request.signal?.removeEventListener('abort', abortFromCaller);
    }
}

function classifyTransportError(error) {
    if (error?.name === 'AbortError') {
        return {
            outcome: 'unknown',
            success: false,
            retryable: false,
            errorCode: 'BOT_NOTIFICATION_PROVIDER_UNKNOWN',
            providerInfo: 'timeout',
        };
    }
    if (error instanceof BotNotificationWebhookError) {
        return {
            outcome: 'unknown',
            success: false,
            retryable: false,
            errorCode: error.code === 'BOT_NOTIFICATION_PROVIDER_UNAVAILABLE'
                ? 'BOT_NOTIFICATION_PROVIDER_UNKNOWN'
                : error.code,
            providerInfo: sanitizeProviderInfo(error.message),
        };
    }
    return {
        outcome: 'unknown',
        success: false,
        retryable: false,
        errorCode: 'BOT_NOTIFICATION_PROVIDER_UNKNOWN',
        providerInfo: sanitizeProviderInfo(error?.message || 'transport failed'),
    };
}

function unknownProviderReceipt({ httpStatus, providerCode = null, providerInfo = 'invalid provider receipt' } = {}) {
    return {
        outcome: 'unknown',
        success: false,
        retryable: false,
        httpStatus,
        providerCode,
        errorCode: 'BOT_NOTIFICATION_PROVIDER_UNKNOWN',
        providerInfo: sanitizeProviderInfo(providerInfo),
    };
}

function parseProviderPayload(bodyText) {
    let payload;
    try {
        payload = JSON.parse(bodyText || '{}');
    } catch {
        return { ok: false, reason: 'invalid json response' };
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return { ok: false, reason: 'invalid provider receipt shape' };
    }
    if (payload.info != null && typeof payload.info !== 'string') {
        return { ok: false, reason: 'invalid provider receipt info' };
    }
    if (payload.code != null && !Number.isInteger(payload.code)) {
        return { ok: false, reason: 'invalid provider receipt code' };
    }
    if (payload.success != null && typeof payload.success !== 'boolean') {
        return { ok: false, reason: 'invalid provider receipt success' };
    }
    return { ok: true, payload };
}

function providerInfoFromPayload(payload, secrets) {
    return sanitizeProviderInfo(payload.info == null ? (payload.errmsg || payload.msg || '') : payload.info, secrets);
}

function classifyProviderResponse({ httpStatus, bodyText, redirected }, secrets) {
    if (redirected || (httpStatus >= 300 && httpStatus < 400)) {
        return {
            outcome: 'permanent_rejection',
            success: false,
            retryable: false,
            httpStatus,
            errorCode: 'BOT_NOTIFICATION_PROVIDER_REJECTED',
            providerInfo: 'redirect blocked',
        };
    }
    if (httpStatus === 429) {
        const parsed = parseProviderPayload(bodyText);
        if (parsed.ok && parsed.payload.success === true) {
            return unknownProviderReceipt({
                httpStatus,
                providerCode: parsed.payload.code ?? null,
                providerInfo: providerInfoFromPayload(parsed.payload, secrets) || 'provider receipt contradicted HTTP 429',
            });
        }
        return {
            outcome: 'retryable_rejection',
            success: false,
            retryable: true,
            httpStatus,
            errorCode: 'BOT_NOTIFICATION_PROVIDER_RATE_LIMITED',
            providerCode: parsed.ok ? parsed.payload.code ?? null : null,
            providerInfo: parsed.ok ? providerInfoFromPayload(parsed.payload, secrets) : sanitizeProviderInfo(bodyText, secrets),
        };
    }
    if (httpStatus >= 500) {
        return {
            outcome: 'unknown',
            success: false,
            retryable: false,
            httpStatus,
            errorCode: 'BOT_NOTIFICATION_PROVIDER_UNKNOWN',
            providerInfo: sanitizeProviderInfo(bodyText, secrets),
        };
    }
    if (httpStatus < 200 || httpStatus >= 300) {
        return {
            outcome: 'permanent_rejection',
            success: false,
            retryable: false,
            httpStatus,
            errorCode: 'BOT_NOTIFICATION_PROVIDER_REJECTED',
            providerInfo: sanitizeProviderInfo(bodyText, secrets),
        };
    }

    const parsed = parseProviderPayload(bodyText);
    if (!parsed.ok) {
        // Plain-text "ok" (e.g. Slack) or empty 2xx body is treated as success when generic webhook returns 2xx.
        const trimmed = String(bodyText || '').trim().toLowerCase();
        if (trimmed === '' || trimmed === 'ok') {
            return {
                outcome: 'success',
                success: true,
                retryable: false,
                httpStatus,
                providerCode: httpStatus,
                providerInfo: trimmed,
            };
        }
        return unknownProviderReceipt({ httpStatus, providerInfo: parsed.reason });
    }
    const { payload } = parsed;

    // Standard generic JSON webhook receipts:
    // 1. { code: 200, success: true }
    // 2. { errcode: 0 } (WeCom / DingTalk) or { StatusCode: 0 } / { code: 0 } (Feishu)
    if (payload.errcode === 0 || payload.StatusCode === 0 || (payload.code === 0 && payload.success !== false)) {
        return {
            outcome: 'success',
            success: true,
            retryable: false,
            httpStatus,
            providerCode: payload.errcode ?? payload.StatusCode ?? payload.code ?? 0,
            providerInfo: providerInfoFromPayload(payload, secrets),
        };
    }
    if (Number.isInteger(payload.errcode) && payload.errcode !== 0) {
        return {
            outcome: 'permanent_rejection',
            success: false,
            retryable: false,
            httpStatus,
            providerCode: payload.errcode,
            errorCode: 'BOT_NOTIFICATION_PROVIDER_REJECTED',
            providerInfo: providerInfoFromPayload(payload, secrets),
        };
    }

    if (!Number.isInteger(payload.code) || typeof payload.success !== 'boolean') {
        return unknownProviderReceipt({
            httpStatus,
            providerCode: Number.isInteger(payload.code) ? payload.code : null,
            providerInfo: 'incomplete provider receipt',
        });
    }

    const providerInfo = providerInfoFromPayload(payload, secrets);
    if (payload.code === 200 && payload.success === true) {
        return {
            outcome: 'success',
            success: true,
            retryable: false,
            httpStatus,
            providerCode: payload.code,
            providerInfo,
        };
    }

    if (payload.code === 429) {
        if (payload.success !== false) {
            return unknownProviderReceipt({ httpStatus, providerCode: payload.code, providerInfo: providerInfo || 'contradictory provider receipt' });
        }
        return {
            outcome: 'retryable_rejection',
            success: false,
            retryable: true,
            httpStatus,
            providerCode: payload.code,
            errorCode: 'BOT_NOTIFICATION_PROVIDER_RATE_LIMITED',
            providerInfo,
        };
    }

    if (payload.success !== false || payload.code === 200) {
        return unknownProviderReceipt({
            httpStatus,
            providerCode: payload.code,
            providerInfo: providerInfo || 'contradictory provider receipt',
        });
    }

    return {
        outcome: 'permanent_rejection',
        success: false,
        retryable: false,
        httpStatus,
        providerCode: Number.isInteger(payload.code) ? payload.code : null,
        errorCode: 'BOT_NOTIFICATION_PROVIDER_REJECTED',
        providerInfo,
    };
}

async function sendTextWebhook({
    webhookUrl,
    signingSecret,
    text,
    now = new Date(),
    transport = defaultTransport,
    timeoutMs = 10000,
    signal,
}) {
    const { url, token } = validateWebhookUrl(webhookUrl);
    const secret = String(signingSecret || '');
    const timestamp = String(Math.floor(now.getTime() / 1000));
    const sign = secret ? generateSign(timestamp, secret) : null;
    const payloadObj = {
        timestamp,
        ...(sign ? { sign } : {}),
        msg_type: 'text',
        content: { text: String(text || '') },
        text: String(text || ''),
    };
    const body = JSON.stringify(payloadObj);
    const headers = {
        'Content-Type': 'application/json',
        'X-MailFlow-Timestamp': timestamp,
        ...(sign ? { 'X-MailFlow-Signature-256': sign } : {}),
    };

    try {
        const response = await transport({
            url,
            method: 'POST',
            headers,
            body,
            timeoutMs,
            signal,
            maxResponseBytes: MAX_RESPONSE_BYTES,
            redirect: 'manual',
        });
        return classifyProviderResponse(response, [url, token, secret, sign].filter(Boolean));
    } catch (error) {
        return classifyTransportError(error);
    }
}

module.exports = {
    BotNotificationWebhookError,
    generateSign,
    parseAllowedHosts,
    renderNotificationText,
    renderTestNotificationText,
    sanitizeProviderInfo,
    sendTextWebhook,
    validateWebhookUrl,
    _internal: {
        classifyProviderResponse,
        defaultTransport,
        isHostAllowed,
    },
};
