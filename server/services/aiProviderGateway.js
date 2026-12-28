const DEFAULT_PROVIDER_CONCURRENCY = 40;
const DEFAULT_FOREGROUND_GUARANTEE = 30;
const DEFAULT_FOREGROUND_DESIGN = 40;
const DEFAULT_MANUAL_ANALYSIS_CONCURRENCY = 1;
const DEFAULT_BACKGROUND_MIN = 1;
const DEFAULT_WAIT_POLL_MS = 100;
const DEFAULT_COOLDOWN_FAILURE_THRESHOLD = 2;
const DEFAULT_COOLDOWN_MS = 15_000;

function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
}

function parsePositiveInt(value, fallback) {
    const parsed = Number.parseInt(String(value ?? ''), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function normalizeProviderId(provider = {}) {
    return String(provider.id || provider.name || '').trim();
}

function buildProviderKey(provider, model) {
    return `${normalizeProviderId(provider)}::${String(model || '').trim()}`;
}

function sleep(ms, signal) {
    if (!ms) return Promise.resolve();
    return new Promise((resolve, reject) => {
        const finish = failure => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
            failure ? reject(failure) : resolve();
        };
        const abort = () => finish(signal.reason);
        const timer = setTimeout(() => finish(), ms);
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
    });
}

function executionError(code, message) {
    const failure = new Error(message);
    failure.code = code;
    failure.retryable = false;
    failure.executionTerminal = true;
    return failure;
}

// Cancellation requests a worker exit. It never races the worker or releases its slot.
function createExecutionControl({ signal, deadline } = {}) {
    const controller = new AbortController();
    const absolute = deadline == null ? null : new Date(deadline).getTime();
    if (absolute !== null && !Number.isFinite(absolute)) throw new TypeError('Invalid AI execution deadline');
    const cancel = () => {
        const reason = signal?.reason;
        const code = typeof reason?.code === 'string' && reason.code ? reason.code : 'AI_EXECUTION_CANCELLED';
        const failure = executionError(code, reason?.message || 'AI execution cancelled');
        controller.abort(failure);
    };
    const expire = () => controller.abort(executionError('AI_EXECUTION_DEADLINE', 'AI execution deadline exceeded'));
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    const timer = absolute === null ? null : setTimeout(expire, Math.max(0, absolute - Date.now()));
    return {
        signal: controller.signal, deadline: absolute,
        check() {
            if (!controller.signal.aborted && absolute !== null && Date.now() >= absolute) expire();
            if (controller.signal.aborted) throw controller.signal.reason;
        },
        dispose() { clearTimeout(timer); signal?.removeEventListener('abort', cancel); },
    };
}

function isRetryableProviderError(err) {
    if (!err) return false;
    const failures = [];
    const pending = [err];
    const seen = new Set();
    while (pending.length) {
        const failure = pending.shift();
        if (!failure || seen.has(failure)) continue;
        seen.add(failure);
        failures.push(failure);
        if (failure.cause) pending.push(failure.cause);
        if (Array.isArray(failure.errors)) pending.push(...failure.errors);
    }

    // Fetch wraps transport failures in a TypeError; permanent causes still win.
    const terminalCodes = ['AI_PROVIDER_BUSY', 'AI_EXECUTION_CANCELLED', 'AI_EXECUTION_DEADLINE',
        'KNOWLEDGE_FORBIDDEN', 'KNOWLEDGE_SESSION_INVALID', 'KNOWLEDGE_SCOPE_CHANGED', 'KNOWLEDGE_GONE'];
    const statusOf = failure => Number(failure.status || failure.statusCode || failure.response?.status)
        || Number(String(failure.message || failure).match(/\b([45]\d{2})\b/)?.[1]);
    for (const failure of failures) {
        const code = String(failure.code || '');
        const message = String(failure.message || failure);
        const status = statusOf(failure);
        if (failure.executionTerminal || failure.retryable === false || terminalCodes.includes(code)
            || (status >= 400 && status < 500 && status !== 429)
            || /insufficient balance|余额不足|invalid_api_key|incorrect api key|model_not_found/i.test(message)
            || /CERT_|CERTIFICATE|TLS_CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)) return false;
    }
    return failures.some(failure => failure.retryable === true
        || statusOf(failure) === 429 || (statusOf(failure) >= 500 && statusOf(failure) < 600)
        || /^(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ENOTFOUND|UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET))$/.test(String(failure.code || ''))
        || failure.name === 'AbortError'
        || /fetch failed|terminated|中断|超时|AbortError|ETIMEDOUT|ECONN|socket|\b5\d{2}\b|internal server error|\b429\b|rate limit|timeout/i.test(String(failure.message || failure)));
}

class AiProviderBusyError extends Error {
    constructor({
        feature,
        lane,
        reason = 'busy',
        waitMs = 0,
        retryable = true,
        deferred = false,
        providerId = null,
        model = null,
    } = {}) {
        super(reason === 'cooldown' ? 'AI provider is cooling down' : 'AI provider is busy');
        this.name = 'AiProviderBusyError';
        this.code = 'AI_PROVIDER_BUSY';
        this.feature = feature || null;
        this.lane = lane || null;
        this.reason = reason;
        this.waitMs = waitMs;
        this.retryable = retryable;
        this.deferred = deferred;
        this.providerId = providerId;
        this.model = model;
    }
}

function isBusyError(err) {
    return Boolean(err && err.code === 'AI_PROVIDER_BUSY');
}

class AiProviderGateway {
    constructor() {
        this.activeByProvider = new Map();
        this.cooldowns = new Map();
        this.failures = new Map();
    }

    reset() {
        this.activeByProvider.clear();
        this.cooldowns.clear();
        this.failures.clear();
    }

    getLaneConfig() {
        return {
            providerConcurrency: parsePositiveInt(process.env.AI_PROVIDER_DEFAULT_CONCURRENCY, DEFAULT_PROVIDER_CONCURRENCY),
            foregroundGuarantee: parsePositiveInt(process.env.AI_FOREGROUND_GUARANTEE, DEFAULT_FOREGROUND_GUARANTEE),
            foregroundDesignCapacity: parsePositiveInt(process.env.AI_FOREGROUND_CAPACITY, DEFAULT_FOREGROUND_DESIGN),
            manualAnalysisConcurrency: parsePositiveInt(process.env.AI_MANUAL_ANALYSIS_CONCURRENCY, DEFAULT_MANUAL_ANALYSIS_CONCURRENCY),
            backgroundMinimum: parsePositiveInt(process.env.AI_BACKGROUND_MIN_CAPACITY, DEFAULT_BACKGROUND_MIN),
            cooldownFailureThreshold: parsePositiveInt(process.env.AI_PROVIDER_COOLDOWN_FAILURE_THRESHOLD, DEFAULT_COOLDOWN_FAILURE_THRESHOLD),
            cooldownMs: parsePositiveInt(process.env.AI_PROVIDER_COOLDOWN_MS, DEFAULT_COOLDOWN_MS),
            waitPollMs: clamp(parsePositiveInt(process.env.AI_PROVIDER_WAIT_POLL_MS, DEFAULT_WAIT_POLL_MS), 20, 1000),
        };
    }

    getProviderCapacity(provider) {
        const laneConfig = this.getLaneConfig();
        const fromProvider = parsePositiveInt(
            provider?.workloadConcurrency ||
            provider?.concurrency ||
            provider?.concurrencyLimit,
            NaN
        );
        if (Number.isFinite(fromProvider)) return fromProvider;

        const providerId = normalizeProviderId(provider).replace(/[^a-zA-Z0-9]+/g, '_').toUpperCase();
        if (providerId) {
            const envValue = process.env[`AI_PROVIDER_CAPACITY_${providerId}`];
            const parsed = parsePositiveInt(envValue, NaN);
            if (Number.isFinite(parsed)) return parsed;
        }

        return laneConfig.providerConcurrency;
    }

    getCounts(providerKey) {
        const existing = this.activeByProvider.get(providerKey);
        if (existing) return existing;
        return {
            total: 0,
            customer_foreground: 0,
            manual_analysis: 0,
            realtime_assist: 0,
            background_automatic: 0,
        };
    }

    getGlobalCounts() {
        const totals = {
            total: 0,
            customer_foreground: 0,
            manual_analysis: 0,
            realtime_assist: 0,
            background_automatic: 0,
        };

        for (const counts of this.activeByProvider.values()) {
            totals.total += counts.total || 0;
            totals.customer_foreground += counts.customer_foreground || 0;
            totals.manual_analysis += counts.manual_analysis || 0;
            totals.realtime_assist += counts.realtime_assist || 0;
            totals.background_automatic += counts.background_automatic || 0;
        }

        return totals;
    }

    logEvent(level, payload) {
        const line = JSON.stringify({
            ts: new Date().toISOString(),
            component: 'AiProviderGateway',
            ...payload,
        });
        if (level === 'warn') {
            console.warn(line);
            return;
        }
        console.log(line);
    }

    canAcquire({ lane, provider, model }) {
        const laneConfig = this.getLaneConfig();
        const providerKey = buildProviderKey(provider, model);
        const counts = this.getCounts(providerKey);
        const globalCounts = this.getGlobalCounts();
        const capacity = this.getProviderCapacity(provider);
        const foregroundGuarantee = Math.min(laneConfig.foregroundGuarantee, capacity);
        const foregroundDesign = Math.min(laneConfig.foregroundDesignCapacity, capacity);
        const nonForegroundCapacity = Math.max(0, capacity - foregroundGuarantee);
        const backgroundReserve = nonForegroundCapacity > 0
            ? Math.min(laneConfig.backgroundMinimum, nonForegroundCapacity)
            : 0;
        const nonForegroundActive =
            counts.manual_analysis +
            counts.realtime_assist +
            counts.background_automatic;

        if (counts.total >= capacity) {
            return { allowed: false, reason: 'capacity' };
        }

        if (lane === 'customer_foreground') {
            return {
                allowed: counts.customer_foreground < foregroundDesign &&
                    globalCounts.customer_foreground < laneConfig.foregroundDesignCapacity,
                reason: counts.customer_foreground < foregroundDesign &&
                    globalCounts.customer_foreground < laneConfig.foregroundDesignCapacity
                    ? 'ok'
                    : 'foreground_limit',
            };
        }

        if (nonForegroundCapacity <= 0) {
            return { allowed: false, reason: 'reserved_for_foreground' };
        }

        if (lane === 'manual_analysis') {
            if (globalCounts.manual_analysis >= laneConfig.manualAnalysisConcurrency) {
                return { allowed: false, reason: 'manual_lane_limit' };
            }
            return {
                allowed: nonForegroundActive < nonForegroundCapacity,
                reason: nonForegroundActive < nonForegroundCapacity ? 'ok' : 'non_foreground_capacity',
            };
        }

        if (lane === 'realtime_assist') {
            const realtimeCap = Math.max(0, nonForegroundCapacity - backgroundReserve);
            if (realtimeCap <= 0) {
                return { allowed: false, reason: 'background_reserved' };
            }
            if (counts.realtime_assist >= realtimeCap) {
                return { allowed: false, reason: 'realtime_lane_limit' };
            }
            return {
                allowed: nonForegroundActive < nonForegroundCapacity,
                reason: nonForegroundActive < nonForegroundCapacity ? 'ok' : 'non_foreground_capacity',
            };
        }

        if (lane === 'background_automatic') {
            return {
                allowed: nonForegroundActive < nonForegroundCapacity,
                reason: nonForegroundActive < nonForegroundCapacity ? 'ok' : 'non_foreground_capacity',
            };
        }

        return { allowed: false, reason: 'unknown_lane' };
    }

    tryAcquire({ lane, provider, model }) {
        const providerKey = buildProviderKey(provider, model);
        const allowed = this.canAcquire({ lane, provider, model });
        if (!allowed.allowed) return null;

        const counts = { ...this.getCounts(providerKey) };
        counts.total += 1;
        counts[lane] += 1;
        this.activeByProvider.set(providerKey, counts);
        return { providerKey, lane };
    }

    release(token) {
        if (!token?.providerKey || !token?.lane) return;
        const counts = this.getCounts(token.providerKey);
        counts.total = Math.max(0, counts.total - 1);
        counts[token.lane] = Math.max(0, counts[token.lane] - 1);
        if (counts.total === 0 &&
            counts.customer_foreground === 0 &&
            counts.manual_analysis === 0 &&
            counts.realtime_assist === 0 &&
            counts.background_automatic === 0) {
            this.activeByProvider.delete(token.providerKey);
            return;
        }
        this.activeByProvider.set(token.providerKey, counts);
    }

    isCoolingDown(provider, model) {
        const providerKey = buildProviderKey(provider, model);
        const until = this.cooldowns.get(providerKey);
        if (!until) return false;
        if (until <= Date.now()) {
            this.cooldowns.delete(providerKey);
            return false;
        }
        return true;
    }

    recordSuccess(provider, model) {
        const providerKey = buildProviderKey(provider, model);
        this.failures.delete(providerKey);
        this.cooldowns.delete(providerKey);
    }

    recordFailure(provider, model, err) {
        // A feature's response contract can require fallback without indicating provider downtime.
        if (err?.affectsProviderHealth === false || !isRetryableProviderError(err)) return;
        const laneConfig = this.getLaneConfig();
        const providerKey = buildProviderKey(provider, model);
        const failureCount = (this.failures.get(providerKey) || 0) + 1;
        this.failures.set(providerKey, failureCount);
        if (failureCount >= laneConfig.cooldownFailureThreshold) {
            this.cooldowns.set(providerKey, Date.now() + laneConfig.cooldownMs);
            this.failures.set(providerKey, 0);
        }
    }

    async execute({
        feature,
        lane,
        candidates = [],
        waitBudgetMs = 0,
        deferred = false,
        run,
        signal,
        deadline,
    }) {
        if (typeof run !== 'function') {
            throw new Error('AiProviderGateway.execute requires run()');
        }

        const control = createExecutionControl({ signal, deadline });
        try {
        control.check();
        const start = Date.now();
        const laneConfig = this.getLaneConfig();
        const normalizedCandidates = candidates.filter(candidate => candidate?.provider && candidate?.model);
        if (normalizedCandidates.length === 0) {
            throw new Error(`No AI provider candidates available for feature ${feature}`);
        }

        let lastReason = 'busy';
        let lastCandidate = normalizedCandidates[0];

        while (true) {
            control.check();
            for (let index = 0; index < normalizedCandidates.length; index += 1) {
                control.check();
                const candidate = normalizedCandidates[index];
                lastCandidate = candidate;

                if (this.isCoolingDown(candidate.provider, candidate.model)) {
                    lastReason = 'cooldown';
                    continue;
                }

                const {split,admit}=require('./sharedState');
                const token = split() ? await admit(this,lane,candidate.provider,candidate.model) : this.tryAcquire({
                    lane,
                    provider: candidate.provider,
                    model: candidate.model,
                });

                if (!token) {
                    lastReason = 'busy';
                    continue;
                }

                const queueWaitMs = Date.now() - start;
                let outcome;
                try {
                    control.check();
                    const result = await run({
                        provider: candidate.provider,
                        model: candidate.model,
                        usedFallback: index > 0,
                        queueWaitMs,
                        lane,
                        feature,
                        signal: control.signal,
                        deadline: control.deadline,
                    });
                    control.check();
                    outcome='success';
                    this.recordSuccess(candidate.provider, candidate.model);
                    this.logEvent('info', {
                        event: 'ai_gateway_success',
                        feature,
                        lane,
                        providerId: normalizeProviderId(candidate.provider),
                        model: candidate.model,
                        usedFallback: index > 0,
                        queueWaitMs,
                    });
                    if (result && typeof result === 'object') {
                        result.usedFallback = Boolean(index > 0);
                        result.queueWaitMs = queueWaitMs;
                    }
                    return result;
                } catch (err) {
                    control.check();
                    if (err?.affectsProviderHealth!==false && isRetryableProviderError(err)) outcome='failure';
                    this.recordFailure(candidate.provider, candidate.model, err);
                    const canTryNext = index < normalizedCandidates.length - 1 && isRetryableProviderError(err);
                    if (!canTryNext) {
                        throw err;
                    }
                } finally {
                    if (token.finish) await token.finish(outcome).catch(error=>console.error('[AI] Slot release deferred',error.code||error.name));
                    else this.release(token);
                }
            }

            const elapsed = Date.now() - start;
            if (elapsed >= waitBudgetMs) {
                this.logEvent('warn', {
                    event: 'ai_gateway_busy',
                    feature,
                    lane,
                    providerId: normalizeProviderId(lastCandidate?.provider),
                    model: lastCandidate?.model || null,
                    reason: lastReason,
                    waitMs: elapsed,
                    deferred,
                });
                throw new AiProviderBusyError({
                    feature,
                    lane,
                    reason: lastReason,
                    waitMs: elapsed,
                    deferred,
                    providerId: normalizeProviderId(lastCandidate?.provider),
                    model: lastCandidate?.model || null,
                });
            }

            await sleep(Math.min(laneConfig.waitPollMs, Math.max(1, waitBudgetMs - elapsed)), control.signal);
        }
        } finally { control.dispose(); }
    }
}

const gateway = new AiProviderGateway();

module.exports = gateway;
module.exports.AiProviderBusyError = AiProviderBusyError;
module.exports.isBusyError = isBusyError;
module.exports.isRetryableProviderError = isRetryableProviderError;
module.exports.createExecutionControl = createExecutionControl;
module.exports._internal = {
    buildProviderKey,
    normalizeProviderId,
    parsePositiveInt,
    clamp,
    AiProviderGateway,
};
