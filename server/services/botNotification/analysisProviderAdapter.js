const { buildChatCompletionsEndpoint } = require('../smartPolishService');

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_TOKENS = 8192;
const MAX_ERROR_BODY_CHARS = 200;

class AnalysisProviderError extends Error {
    constructor(code, message, options = {}) {
        super(message);
        this.name = 'AnalysisProviderError';
        this.code = code;
        this.retryable = options.retryable === true;
        this.contentError = options.contentError === true;
        this.aborted = options.aborted === true;
        this.status = Number.isFinite(options.status) ? options.status : null;
        this.providerId = options.providerId || null;
        this.model = options.model || null;
        this.usage = options.usage ? normalizeUsage(options.usage) : null;
        this.modelLatencyMs = Number.isFinite(options.modelLatencyMs) ? options.modelLatencyMs : null;
    }
}

function providerIdOf(provider) {
    return String(provider?.id || provider?.name || '').trim();
}

function modelOf(candidate) {
    return String(candidate?.model || '').trim();
}

function extractResponseText(data) {
    const openAiContent = data?.choices?.[0]?.message?.content;
    if (typeof openAiContent === 'string') return openAiContent;
    if (Array.isArray(openAiContent)) {
        return openAiContent
            .map(part => typeof part === 'string' ? part : part?.text)
            .filter(Boolean)
            .join('');
    }

    const geminiParts = data?.response?.candidates?.[0]?.content?.parts;
    if (Array.isArray(geminiParts)) {
        return geminiParts.map(part => part?.text).filter(Boolean).join('');
    }

    const directParts = data?.candidates?.[0]?.content?.parts;
    if (Array.isArray(directParts)) {
        return directParts.map(part => part?.text).filter(Boolean).join('');
    }

    return null;
}

function normalizeUsage(usage = {}, fallback = {}) {
    const promptTokens = Number(usage.promptTokens ?? usage.prompt_tokens ?? usage.input_tokens ?? fallback.promptTokens ?? 0);
    const completionTokens = Number(usage.completionTokens ?? usage.completion_tokens ?? usage.output_tokens ?? fallback.completionTokens ?? 0);
    const totalTokens = Number(usage.totalTokens ?? usage.total_tokens ?? fallback.totalTokens ?? promptTokens + completionTokens);
    return {
        promptTokens: Number.isFinite(promptTokens) && promptTokens >= 0 ? Math.round(promptTokens) : 0,
        completionTokens: Number.isFinite(completionTokens) && completionTokens >= 0 ? Math.round(completionTokens) : 0,
        totalTokens: Number.isFinite(totalTokens) && totalTokens >= 0 ? Math.round(totalTokens) : 0,
    };
}

function buildTimeoutSignal(timeoutMs) {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        return AbortSignal.timeout(timeoutMs);
    }
    return undefined;
}

function combineAbortSignals(signal, timeoutMs) {
    const timeoutSignal = buildTimeoutSignal(timeoutMs);
    if (!signal || !timeoutSignal) {
        return { signal: signal || timeoutSignal, cleanup: () => {} };
    }
    if (typeof AbortSignal.any === 'function') {
        return { signal: AbortSignal.any([signal, timeoutSignal]), cleanup: () => {} };
    }

    const controller = new AbortController();
    const abort = event => controller.abort(event?.target?.reason);
    signal.addEventListener('abort', abort, { once: true });
    timeoutSignal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) controller.abort(signal.reason);
    else if (timeoutSignal.aborted) controller.abort(timeoutSignal.reason);
    return {
        signal: controller.signal,
        cleanup: () => {
            signal.removeEventListener('abort', abort);
            timeoutSignal.removeEventListener('abort', abort);
        },
    };
}

class AnalysisProviderAdapter {
    constructor(options = {}) {
        this.fetchImpl = options.fetchImpl || globalThis.fetch;
        this.endpointFor = options.endpointFor;
        this.timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
        this.extractText = options.extractText || extractResponseText;
        this.estimateTokens = options.estimateTokens || null;
        this.assertSafeHttpUrl = options.assertSafeHttpUrl || require('../../utils/ssrfGuard').assertSafeHttpUrl;
        this.allowLoopback = options.allowLoopback === true || require('../../utils/ssrfGuard').getSafeAllowLoopback();
    }

    async complete({ candidate, messages, stage, chunkIndex, maxTokens, signal } = {}) {
        const provider = candidate?.provider;
        const providerId = providerIdOf(provider);
        const model = modelOf(candidate);
        const providerMaxTokens = Number(provider?.maxTokens);
        const configuredMaxTokens = Number.isFinite(providerMaxTokens) && providerMaxTokens > 0
            ? Math.floor(providerMaxTokens)
            : DEFAULT_MAX_TOKENS;
        const requestedMaxTokens = Number.isFinite(Number(maxTokens)) && Number(maxTokens) > 0
            ? Math.floor(Number(maxTokens))
            : configuredMaxTokens;
        const effectiveMaxTokens = Math.min(requestedMaxTokens, configuredMaxTokens);
        if (!providerId || !model || !provider?.apiKey) {
            throw new AnalysisProviderError(
                'BOT_ANALYSIS_PROVIDER_INVALID',
                'analysis provider candidate is invalid',
                { contentError: true, providerId, model }
            );
        }
        if (typeof this.fetchImpl !== 'function') {
            throw new AnalysisProviderError(
                'BOT_ANALYSIS_FETCH_UNAVAILABLE',
                'analysis provider transport is unavailable',
                { retryable: true, providerId, model }
            );
        }

        let endpoint = this.endpointFor?.(provider);
        if (!endpoint) {
            endpoint = buildChatCompletionsEndpoint(provider.baseUrl);
        }
        if (!endpoint) {
            throw new AnalysisProviderError(
                'BOT_ANALYSIS_PROVIDER_INVALID',
                'analysis provider endpoint is missing',
                { contentError: true, providerId, model }
            );
        }
        try {
            await this.assertSafeHttpUrl(endpoint, { allowLoopback: this.allowLoopback });
        } catch {
            throw new AnalysisProviderError(
                'BOT_ANALYSIS_PROVIDER_UNSAFE_URL',
                'analysis provider endpoint is not allowed',
                { contentError: true, providerId, model }
            );
        }

        const startedAt = Date.now();
        let response;
        const requestSignal = combineAbortSignals(signal, this.timeoutMs);
        try {
            const body = {
                model,
                messages,
                temperature: 0,
            };
            if (provider.sendMaxTokens !== false) body.max_tokens = effectiveMaxTokens;

            response = await this.fetchImpl(endpoint, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${provider.apiKey}`,
                },
                body: JSON.stringify(body),
                signal: requestSignal.signal,
                redirect: 'error',
            });
        } catch (error) {
            requestSignal.cleanup();
            const abortLike = requestSignal.signal?.aborted || error?.name === 'AbortError'
                || error?.name === 'TimeoutError' || error?.code === 'ABORT_ERR';
            if (signal?.aborted) {
                throw new AnalysisProviderError(
                    'BOT_ANALYSIS_PROVIDER_ABORTED',
                    'analysis provider request was aborted by the worker',
                    { aborted: true, providerId, model }
                );
            }
            const redirectEvidence = [error?.message, error?.cause?.message, error?.code]
                .filter(Boolean)
                .join(' ');
            if (/redirect/i.test(redirectEvidence)) {
                throw new AnalysisProviderError(
                    'BOT_ANALYSIS_PROVIDER_REDIRECT',
                    'analysis provider returned a redirect that is not allowed',
                    { providerId, model }
                );
            }
            throw new AnalysisProviderError(
                abortLike ? 'BOT_ANALYSIS_PROVIDER_TIMEOUT' : 'BOT_ANALYSIS_PROVIDER_TRANSPORT',
                'analysis provider request failed',
                { retryable: true, providerId, model }
            );
        }

        try {
            if (!response?.ok) {
                const status = Number(response?.status || 0);
                // Read and discard a bounded body so a connection can be reused without
                // allowing provider error text into application logs or job metadata.
                if (typeof response?.text === 'function') {
                    await response.text().then(value => String(value || '').slice(0, MAX_ERROR_BODY_CHARS)).catch(() => '');
                }
                const retryable = status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
                throw new AnalysisProviderError(
                    retryable ? 'BOT_ANALYSIS_PROVIDER_RETRYABLE' : 'BOT_ANALYSIS_PROVIDER_REJECTED',
                    'analysis provider rejected the request',
                    { retryable, status, providerId, model }
                );
            }

            let data;
            try {
                data = await response.json();
            } catch {
                if (signal?.aborted) {
                    throw new AnalysisProviderError(
                        'BOT_ANALYSIS_PROVIDER_ABORTED',
                        'analysis provider response was aborted by the worker',
                        { aborted: true, providerId, model }
                    );
                }
                if (requestSignal.signal?.aborted) {
                    throw new AnalysisProviderError(
                        'BOT_ANALYSIS_PROVIDER_TIMEOUT',
                        'analysis provider response timed out',
                        { retryable: true, providerId, model }
                    );
                }
                throw new AnalysisProviderError(
                    'BOT_ANALYSIS_PROVIDER_INVALID_RESPONSE',
                    'analysis provider returned invalid JSON',
                    { contentError: true, providerId, model }
                );
            }

            const content = this.extractText(data);
            const responseEvidence = {
                providerId,
                model,
                usage: normalizeUsage(data?.usage),
                modelLatencyMs: Math.max(0, Date.now() - startedAt),
            };
            if (data?.choices?.[0]?.finish_reason === 'length') {
                throw new AnalysisProviderError(
                    'BOT_ANALYSIS_PROVIDER_OUTPUT_LIMIT',
                    'analysis provider exhausted its output budget',
                    { ...responseEvidence, retryable: true }
                );
            }
            if (typeof content !== 'string' || !content.trim()) {
                throw new AnalysisProviderError(
                    'BOT_ANALYSIS_PROVIDER_EMPTY_RESPONSE',
                    'analysis provider returned empty content',
                    { ...responseEvidence, retryable: true }
                );
            }

            const requestText = Array.isArray(messages)
                ? messages.map(message => message?.content || '').join('\n')
                : '';
            const usage = normalizeUsage(data?.usage, this.estimateTokens
                ? { promptTokens: this.estimateTokens(requestText), completionTokens: this.estimateTokens(content) }
                : {});

            return {
                content: content.trim(),
                usage, usageSource: data?.usage ? 'actual' : 'estimated',
                providerId,
                model,
                stage: stage || null,
                chunkIndex: Number.isInteger(chunkIndex) ? chunkIndex : null,
                modelLatencyMs: Math.max(0, Date.now() - startedAt),
            };
        } finally {
            requestSignal.cleanup();
        }
    }
}

function createProductionAnalysisProviderAdapter(options = {}) {
    const { estimateTokens } = require('../tokenUsageService');
    return new AnalysisProviderAdapter({
        ...options,
        endpointFor: options.endpointFor || (provider => buildChatCompletionsEndpoint(provider.baseUrl)),
        estimateTokens: options.estimateTokens || estimateTokens,
    });
}

module.exports = {
    AnalysisProviderAdapter,
    AnalysisProviderError,
    createProductionAnalysisProviderAdapter,
};
