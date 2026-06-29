const {
    CONFIG_FILES,
    readJsonConfig,
    updateJsonConfig,
} = require('./runtimeConfigRepository');

const DEFAULT_AI_CONFIG_FOR_ANALYTICS = { providers: [], featureAssignment: {}, customPrompts: {} };

function normalizeAnalyticsAiConfig(config) {
    const incoming = config && typeof config === 'object' ? config : {};
    return {
        ...incoming,
        providers: Array.isArray(incoming.providers) ? incoming.providers : [],
        featureAssignment: incoming.featureAssignment && typeof incoming.featureAssignment === 'object' ? incoming.featureAssignment : {},
        customPrompts: incoming.customPrompts && typeof incoming.customPrompts === 'object' ? incoming.customPrompts : {},
    };
}

function loadAiConfigForAnalytics() {
    return readJsonConfig(CONFIG_FILES.ai, {
        defaultValue: DEFAULT_AI_CONFIG_FOR_ANALYTICS,
        normalize: normalizeAnalyticsAiConfig,
    }).value;
}

function getCustomPrompt(accountId) {
    const aiConfig = loadAiConfigForAnalytics();
    return aiConfig.customPrompts?.[accountId] || null;
}

function updateCustomPrompt(accountId, prompt) {
    return updateJsonConfig(CONFIG_FILES.ai, (current) => {
        const next = normalizeAnalyticsAiConfig(current);
        if (prompt && prompt.trim()) {
            next.customPrompts[accountId] = prompt.trim();
        } else {
            delete next.customPrompts[accountId];
        }
        return next;
    }, {
        defaultValue: DEFAULT_AI_CONFIG_FOR_ANALYTICS,
        normalize: normalizeAnalyticsAiConfig,
    }).value;
}

module.exports = {
    DEFAULT_AI_CONFIG_FOR_ANALYTICS,
    normalizeAnalyticsAiConfig,
    loadAiConfigForAnalytics,
    getCustomPrompt,
    updateCustomPrompt,
};
