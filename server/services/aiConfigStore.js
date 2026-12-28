'use strict';

const {
    CONFIG_FILES,
    readJsonConfig,
    writeJsonConfig,
} = require('./runtimeConfigRepository');

const DEFAULT_FEATURE_ASSIGNMENT = {
    translation: { providerId: '', model: '', fallbackProviderId: '', fallbackModel: '' },
    polish: { providerId: '', model: '', fallbackProviderId: '', fallbackModel: '' },
    analysis: { providerId: '', model: '', fallbackProviderId: '', fallbackModel: '', enabled: false },
    spamFilter: { providerId: '', model: '', fallbackProviderId: '', fallbackModel: '' },
    threadSummary: { providerId: '', model: '', fallbackProviderId: '', fallbackModel: '' },
    knowledge: { providerId: '', model: '', fallbackProviderId: '', fallbackModel: '' },
    replySuggestion: { providerId: '', model: '', fallbackProviderId: '', fallbackModel: '' },
    replySuggestionLight: { providerId: '', model: '', fallbackProviderId: '', fallbackModel: '' },
};

function buildDefaultConfig() {
    return {
        providers: [],
        targetLanguage: 'zh-CN',
        featureAssignment: { ...DEFAULT_FEATURE_ASSIGNMENT },
    };
}

function normalizeConfig(config) {
    const defaults = buildDefaultConfig();
    const incoming = config && typeof config === 'object' ? config : {};
    const incomingFeatureAssignment = incoming.featureAssignment || {};
    return {
        ...defaults,
        targetLanguage: incoming.targetLanguage || defaults.targetLanguage,
        customPrompts: incoming.customPrompts || {},
        providers: Array.isArray(incoming.providers) ? incoming.providers : defaults.providers,
        featureAssignment: {
            translation: { ...defaults.featureAssignment.translation, ...(incomingFeatureAssignment.translation || {}) },
            polish: { ...defaults.featureAssignment.polish, ...(incomingFeatureAssignment.polish || {}) },
            analysis: { ...defaults.featureAssignment.analysis, ...(incomingFeatureAssignment.analysis || {}) },
            spamFilter: { ...defaults.featureAssignment.spamFilter, ...(incomingFeatureAssignment.spamFilter || {}) },
            threadSummary: { ...defaults.featureAssignment.threadSummary, ...(incomingFeatureAssignment.threadSummary || {}) },
            knowledge: { ...defaults.featureAssignment.knowledge, ...(incomingFeatureAssignment.knowledge || {}) },
            replySuggestion: { ...defaults.featureAssignment.replySuggestion, ...(incomingFeatureAssignment.replySuggestion || {}) },
            replySuggestionLight: { ...defaults.featureAssignment.replySuggestionLight, ...(incomingFeatureAssignment.replySuggestionLight || {}) },
        },
    };
}

const CONFIG_FILE = CONFIG_FILES.ai;

function loadConfig() {
    return readJsonConfig(CONFIG_FILE, {
        defaultValue: buildDefaultConfig(),
        normalize: normalizeConfig,
    }).value;
}

// 数据分析 owns customPrompts and writes them straight to the file; a save from here must not
// write back the stale copy this module loaded at startup.
function withStoredCustomPrompts(config, stored) {
    return { ...config, customPrompts: stored?.customPrompts && typeof stored.customPrompts === 'object' ? stored.customPrompts : {} };
}

function mergeStoredConfig(config, stored) {
    const next = withStoredCustomPrompts(normalizeConfig(config), stored);
    // Other and retired sections stay on disk, but are never exposed or accepted by this API.
    return { ...stored, ...next, featureAssignment: { ...stored.featureAssignment, ...next.featureAssignment } };
}

function saveConfig(config) {
    try {
        const stored = readJsonConfig(CONFIG_FILE, { defaultValue: {} }).value;
        const next = mergeStoredConfig(config, stored);
        writeJsonConfig(CONFIG_FILE, next);
        aiConfig = normalizeConfig(next);
        console.log('[AI Config] Configuration saved to file');
        return true;
    } catch (error) {
        console.error('[AI Config] Error saving config:', error);
        return false;
    }
}

// All readers use this getter so later saves are visible without reloading the module.
let aiConfig = loadConfig();

function getAiConfig() {
    if (['web','worker'].includes(process.env.PROCESS_ROLE)) return loadConfig();
    return aiConfig;
}

module.exports = { getAiConfig, saveConfig, normalizeConfig, withStoredCustomPrompts, mergeStoredConfig };
