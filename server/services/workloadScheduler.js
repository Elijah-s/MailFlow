const gateway = require('./aiProviderGateway');

const FEATURE_RUNTIME = {
    polish: { lane: 'customer_foreground', waitBudgetMs: 4000, flag: 'AI_GATEWAY_POLISH_ENABLED' },
    smart_polish: { lane: 'customer_foreground', waitBudgetMs: 4000, flag: 'AI_GATEWAY_POLISH_ENABLED' },
    smart_polish_stream: { lane: 'customer_foreground', waitBudgetMs: 4000, flag: 'AI_GATEWAY_POLISH_ENABLED' },
    knowledge_answer: { lane: 'customer_foreground', waitBudgetMs: 4000, flag: 'AI_GATEWAY_KNOWLEDGE_ENABLED' },
    knowledge_edit: { lane: 'customer_foreground', waitBudgetMs: 4000, flag: 'AI_GATEWAY_KNOWLEDGE_ENABLED' },
    knowledge_gap: { lane: 'background_automatic', waitBudgetMs: 0, flag: 'AI_GATEWAY_KNOWLEDGE_ENABLED', deferred: true },
    reply_suggestion: { lane: 'background_automatic', waitBudgetMs: 0, flag: 'AI_GATEWAY_KNOWLEDGE_ENABLED', deferred: true },
    translation_manual: { lane: 'customer_foreground', waitBudgetMs: 4000, flag: 'AI_GATEWAY_TRANSLATION_ENABLED' },
    translation_retranslation: { lane: 'customer_foreground', waitBudgetMs: 4000, flag: 'AI_GATEWAY_TRANSLATION_ENABLED' },
    translation_job_foreground: { lane: 'customer_foreground', waitBudgetMs: 4000, flag: 'AI_GATEWAY_TRANSLATION_ENABLED' },
    translation_job_background: { lane: 'background_automatic', waitBudgetMs: 0, flag: 'AI_GATEWAY_TRANSLATION_ENABLED', deferred: true },
    translation_preload: { lane: 'background_automatic', waitBudgetMs: 0, flag: 'AI_GATEWAY_TRANSLATION_ENABLED', deferred: true },
    thread_summary_manual: { lane: 'customer_foreground', waitBudgetMs: 4000, flag: 'AI_GATEWAY_THREAD_SUMMARY_ENABLED' },
    thread_summary_preload: { lane: 'realtime_assist', waitBudgetMs: 0, flag: 'AI_GATEWAY_THREAD_SUMMARY_ENABLED', deferred: true },
    analytics_report: { lane: 'manual_analysis', waitBudgetMs: 4000, flag: 'AI_GATEWAY_ANALYTICS_ENABLED' },
    bot_notification_analysis: {
        lane: 'background_automatic',
        waitBudgetMs: 0,
        flag: 'AI_GATEWAY_BOT_NOTIFICATION_ANALYSIS_ENABLED',
        deferred: true,
    },
    spam_filter: { lane: 'background_automatic', waitBudgetMs: 0, flag: 'AI_GATEWAY_SPAM_FILTER_ENABLED', deferred: true },
    chat: { lane: 'customer_foreground', waitBudgetMs: 4000, flag: 'AI_GATEWAY_CHAT_ENABLED' },
    chat_stream: { lane: 'customer_foreground', waitBudgetMs: 4000, flag: 'AI_GATEWAY_CHAT_ENABLED' },
};

function envEnabled(name, defaultValue = true) {
    const raw = process.env[name];
    if (raw === undefined) return defaultValue;
    return !['0', 'false', 'off', 'no'].includes(String(raw).trim().toLowerCase());
}

function isGlobalGatewayEnabled() {
    return envEnabled('AI_PROVIDER_GATEWAY_ENABLED', true);
}

function isFeatureEnabled(feature) {
    const runtime = FEATURE_RUNTIME[feature];
    if (!runtime) return false;
    return isGlobalGatewayEnabled() && envEnabled(runtime.flag, true);
}

function getFeatureRuntime(feature) {
    const runtime = FEATURE_RUNTIME[feature];
    if (!runtime) {
        throw new Error(`Unknown workload feature: ${feature}`);
    }
    return runtime;
}

function pickActiveProvider(aiConfig = {}) {
    return (aiConfig.providers || []).find(provider => provider?.isActive !== false && provider?.apiKey);
}

function findProvider(aiConfig = {}, providerId) {
    if (!providerId) return null;
    return (aiConfig.providers || []).find(provider => provider?.id === providerId && provider?.isActive !== false && provider?.apiKey);
}

function isUsableProvider(provider) {
    return Boolean(provider && provider.isActive !== false && provider.apiKey);
}

function hasModel(provider, model) {
    return Boolean(provider && model && Array.isArray(provider.models) && provider.models.includes(model));
}

function buildCandidate(provider, model) {
    if (!provider) return null;
    const selectedModel = model || provider.models?.[0];
    if (!selectedModel) return null;
    return { provider, model: selectedModel };
}

function dedupeCandidates(candidates = []) {
    const seen = new Set();
    const result = [];
    for (const candidate of candidates) {
        if (!candidate?.provider || !candidate?.model) continue;
        const key = `${candidate.provider.id || candidate.provider.name}::${candidate.model}`;
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(candidate);
    }
    return result;
}

function resolveConfiguredFeatureCandidates(aiConfig = {}, featureKey, options = {}) {
    const assignment = aiConfig.featureAssignment?.[featureKey] || {};
    let primary = null;

    if (assignment.providerId) {
        primary = findProvider(aiConfig, assignment.providerId);
    }
    if (!primary && !assignment.providerId && Array.isArray(options.fallbackFeatureKeys)) {
        for (const fallbackKey of options.fallbackFeatureKeys) {
            const fallbackAssignment = aiConfig.featureAssignment?.[fallbackKey] || {};
            if (fallbackAssignment.providerId) {
                primary = findProvider(aiConfig, fallbackAssignment.providerId);
                if (primary) {
                    return dedupeCandidates([
                        buildCandidate(primary, fallbackAssignment.model || primary.models?.[0]),
                        buildCandidate(findProvider(aiConfig, fallbackAssignment.fallbackProviderId), fallbackAssignment.fallbackModel),
                    ]);
                }
            }
        }
    }
    if (!primary && !assignment.providerId && options.allowActiveFallback !== false) {
        primary = pickActiveProvider(aiConfig);
    }

    const primaryCandidate = buildCandidate(primary, assignment.model);
    const fallbackCandidate = buildCandidate(findProvider(aiConfig, assignment.fallbackProviderId), assignment.fallbackModel);

    return dedupeCandidates([primaryCandidate, fallbackCandidate]);
}

function buildValidCandidate(provider, model) {
    if (!isUsableProvider(provider)) return null;
    const selectedModel = model || provider.models?.[0];
    if (!hasModel(provider, selectedModel)) return null;
    return { provider, model: selectedModel };
}

function resolveAnalyticsCandidates(aiConfig = {}, { requestedProviderId, requestedModel } = {}) {
    const assignment = aiConfig.featureAssignment?.analysis || {};
    const hasExplicitSelection = Boolean(requestedProviderId || requestedModel);

    if (hasExplicitSelection) {
        const provider = findProvider(aiConfig, requestedProviderId);
        if (!provider || !hasModel(provider, requestedModel)) {
            const err = new Error('所选分析模型不可用，请重新选择模型');
            err.statusCode = 400;
            err.code = 'AI_PROVIDER_NOT_ALLOWED';
            throw err;
        }
        return [{ provider, model: requestedModel }];
    }

    const primary = buildValidCandidate(findProvider(aiConfig, assignment.providerId), assignment.model);
    const fallback = buildValidCandidate(findProvider(aiConfig, assignment.fallbackProviderId), assignment.fallbackModel);
    const candidates = dedupeCandidates([primary, fallback]);
    if (!candidates.length) {
        for (const provider of aiConfig.providers || []) {
            const candidate = buildValidCandidate(provider);
            if (candidate) return [candidate];
        }
    }

    return candidates;
}

function resolveChatCandidates(aiConfig = {}, { providerId, model } = {}) {
    let provider = null;
    if (providerId) {
        provider = findProvider(aiConfig, providerId);
    }
    if (!provider) {
        provider = pickActiveProvider(aiConfig) || (aiConfig.providers || []).find(item => item?.apiKey);
    }
    if (!provider) return [];
    const configuredModels = Array.isArray(provider.models) ? provider.models.filter(Boolean) : [];
    let selectedModel = configuredModels[0];
    if (model) {
        if (configuredModels.length > 0 && !configuredModels.includes(model)) {
            const err = new Error('所选对话模型不在该服务商配置列表中');
            err.statusCode = 400;
            err.code = 'AI_MODEL_NOT_ALLOWED';
            throw err;
        }
        selectedModel = model;
    }
    return [buildCandidate(provider, selectedModel)].filter(Boolean);
}

async function runFeature(feature, { candidates, run, waitBudgetMs, disabledMode, signal, deadline } = {}) {
    const runtime = getFeatureRuntime(feature);
    if (!isFeatureEnabled(feature) && (disabledMode==='defer' || !require('./sharedState').split())) {
        const control = gateway.createExecutionControl({ signal, deadline });
        try {
        control.check();
        if (disabledMode === 'defer') {
            const error = new gateway.AiProviderBusyError({
                feature,
                lane: runtime.lane,
                reason: 'disabled',
                waitMs: 0,
                deferred: true,
            });
            error.disabled = true;
            error.deferred = true;
            throw error;
        }

        let lastError = null;
        for (let index = 0; index < (candidates || []).length; index += 1) {
            const candidate = candidates[index];
            try {
                control.check();
                const result = await run({
                    provider: candidate?.provider,
                    model: candidate?.model,
                    usedFallback: index > 0,
                    queueWaitMs: 0,
                    lane: runtime.lane,
                    feature,
                    signal: control.signal,
                    deadline: control.deadline,
                });
                control.check();
                return result;
            } catch (err) {
                control.check();
                lastError = err;
                const canTryNext = index < candidates.length - 1 &&
                    typeof gateway.isRetryableProviderError === 'function' &&
                    gateway.isRetryableProviderError(err);
                if (!canTryNext) throw err;
            }
        }
        throw lastError || new Error(`No AI provider candidates available for feature ${feature}`);
        } finally { control.dispose(); }
    }

    return gateway.execute({
        feature,
        lane: runtime.lane,
        candidates,
        waitBudgetMs: waitBudgetMs ?? runtime.waitBudgetMs,
        deferred: Boolean(runtime.deferred),
        run,
        signal,
        deadline,
    });
}

module.exports = {
    FEATURE_RUNTIME,
    getFeatureRuntime,
    isGlobalGatewayEnabled,
    isFeatureEnabled,
    resolveConfiguredFeatureCandidates,
    resolveAnalyticsCandidates,
    resolveChatCandidates,
    runFeature,
    isBusyError: gateway.isBusyError || require('./aiProviderGateway').isBusyError,
    isRetryableProviderError: gateway.isRetryableProviderError,
    AiProviderBusyError: gateway.AiProviderBusyError,
};
