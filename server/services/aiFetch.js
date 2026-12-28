'use strict';

const {
    assertSafeHttpUrl,
    getSafeAllowLoopback,
} = require('../utils/ssrfGuard');

const DEFAULT_AI_TIMEOUT_MS = 90_000;

function isRedirectFetchError(error) {
    const evidence = [error?.message, error?.cause?.message, error?.code]
        .filter(Boolean)
        .join(' ');
    return /redirect/i.test(evidence);
}

function toProviderFetchError(error) {
    if (!isRedirectFetchError(error)) return error;
    const redirectError = new Error('AI 供应商返回了不允许的重定向');
    redirectError.code = 'AI_PROVIDER_REDIRECT';
    redirectError.cause = error;
    return redirectError;
}

async function fetchWithTimeout(url, options, timeoutMs = DEFAULT_AI_TIMEOUT_MS, execution = {}) {
    const checkDeadline = () => {
        if (execution.deadline != null && Date.now() >= execution.deadline) {
            throw Object.assign(new Error('AI execution deadline exceeded'), { code:'AI_EXECUTION_DEADLINE', executionTerminal:true });
        }
    };
    checkDeadline();
    const remaining = Math.min(timeoutMs, execution.deadline == null ? timeoutMs : execution.deadline - Date.now());
    const signals = [options.signal, execution.signal, AbortSignal.timeout(Math.max(0, Math.floor(remaining)))].filter(Boolean);
    const signal = AbortSignal.any(signals);
    signal.throwIfAborted();
    await assertSafeHttpUrl(url, { allowLoopback: getSafeAllowLoopback() });
    signal.throwIfAborted();
    checkDeadline();
    execution.onSend?.();
    try {
        return await fetch(url, { ...options, redirect: 'error', signal });
    } catch (err) {
        if (signal.aborted) throw signal.reason;
        throw toProviderFetchError(err);
    }
}

module.exports = { DEFAULT_AI_TIMEOUT_MS, fetchWithTimeout, toProviderFetchError };
