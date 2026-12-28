'use strict';

const TIMEOUT_CODES = new Set([
    'ETIMEDOUT',
    'ESOCKETTIMEDOUT',
    'AI_EXECUTION_DEADLINE',
    'AI_PROVIDER_TIMEOUT',
    'TIMEOUT',
    'TIMEOUT_ERR',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT',
]);

const ABORT_CODES = new Set([
    'ABORT_ERR',
    'AI_EXECUTION_CANCELLED',
    'UND_ERR_ABORTED',
]);

const NETWORK_CODES = new Set([
    'ECONNABORTED',
    'ECONNREFUSED',
    'ECONNRESET',
    'EHOSTUNREACH',
    'ENETDOWN',
    'ENETUNREACH',
    'ENOTFOUND',
    'EAI_AGAIN',
    'EPIPE',
    'UND_ERR_CLOSED',
    'UND_ERR_SOCKET',
]);

const CONFIG_CODES = new Set([
    'AI_NOT_CONFIGURED',
    'AI_PROVIDER_NOT_CONFIGURED',
    'API_NOT_CONFIGURED',
    'CONFIG_MISSING',
    'INVALID_API_KEY',
    'INVALID_CONFIG',
    'MISSING_API_KEY',
    'MISSING_CONFIG',
    'NOT_CONFIGURED',
]);

function readField(value, key) {
    try {
        return value?.[key];
    } catch {
        return undefined;
    }
}

function readString(value, key) {
    const field = readField(value, key);
    return typeof field === 'string' ? field : null;
}

function readFlag(value, key) {
    return readField(value, key) === true;
}

function toStatus(value) {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599) return value;
    if (typeof value === 'string' && /^[1-5]\d{2}$/.test(value)) return Number(value);
    return null;
}

function readStatus(value) {
    if (!value || typeof value !== 'object') return null;
    for (const key of ['status', 'statusCode']) {
        const status = toStatus(readField(value, key));
        if (status !== null) return status;
    }
    const response = readField(value, 'response');
    return toStatus(readField(response, 'status')) ?? toStatus(readField(response, 'statusCode'));
}

function collectFailures(error) {
    const failures = [];
    const pending = [error];
    const seen = new Set();
    while (pending.length > 0) {
        const failure = pending.shift();
        if (!failure || (typeof failure !== 'object' && typeof failure !== 'function')) continue;
        if (seen.has(failure)) continue;
        seen.add(failure);
        failures.push(failure);

        const cause = readField(failure, 'cause');
        if (cause) pending.push(cause);
        const nested = readField(failure, 'errors');
        if (Array.isArray(nested)) pending.push(...nested);
    }
    return failures;
}

function isTimeout(failure) {
    const name = readString(failure, 'name');
    const code = readString(failure, 'code');
    return name === 'TimeoutError'
        || readFlag(failure, 'timedOut')
        || (code !== null && (TIMEOUT_CODES.has(code) || code.startsWith('UND_ERR_') && code.includes('TIMEOUT')));
}

function isAborted(failure) {
    const name = readString(failure, 'name');
    const code = readString(failure, 'code');
    return name === 'AbortError'
        || readFlag(failure, 'aborted')
        || (code !== null && ABORT_CODES.has(code));
}

function isConfig(failure) {
    const code = readString(failure, 'code');
    if (code === null) return false;
    return CONFIG_CODES.has(code)
        || code.endsWith('_NOT_CONFIGURED')
        || code.startsWith('CONFIG_')
        || /_CONFIG_(?:MISSING|INVALID|REQUIRED|CONFLICT)$/.test(code);
}

function isNetwork(failure) {
    const code = readString(failure, 'code');
    return code !== null && (NETWORK_CODES.has(code)
        || (code.startsWith('UND_ERR_') && !code.includes('TIMEOUT') && !code.includes('ABORT')));
}

/**
 * Classify a failure using structural fields only. The error message is never read.
 * @returns {{kind: 'timeout'|'aborted'|'upstream_4xx'|'upstream_5xx'|'network'|'parse'|'config'|'other', status: number|null}}
 */
function classifyError(error) {
    const failures = collectFailures(error);
    let status = null;
    for (const failure of failures) {
        if (status === null) status = readStatus(failure);
    }

    if (failures.some(isTimeout)) return { kind: 'timeout', status };
    if (failures.some(isAborted)) return { kind: 'aborted', status };
    if (failures.some(failure => readString(failure, 'name') === 'SyntaxError' || readString(failure, 'code') === 'MODEL_OUTPUT_INVALID')) {
        return { kind: 'parse', status };
    }
    if (failures.some(isConfig)) return { kind: 'config', status };
    if (status !== null && status >= 400 && status < 500) return { kind: 'upstream_4xx', status };
    if (status !== null && status >= 500 && status < 600) return { kind: 'upstream_5xx', status };
    if (failures.some(isNetwork)) return { kind: 'network', status };
    return { kind: 'other', status };
}

module.exports = {
    classifyError,
};
