const {
    CONFIG_FILES,
    readJsonConfig,
    updateJsonConfig,
} = require('../runtimeConfigRepository');

const CONFIG_FILE = CONFIG_FILES.autoReply;

const DEFAULT_CONFIG = {
    enabled: false,
    autoSendEnabled: false,
    auditMode: true,
    killSwitch: false,
    confidenceThreshold: 0.9,
    hourlyLimitPerSender: 1,
    dailyLimitPerAccount: 20,
    maxConcurrentJobs: 1,
    knowledgeVersion: null,
    knowledge: {
        vaultPath: process.env.KNOWLEDGE_VAULT_PATH || '',
        publishBranch: process.env.KNOWLEDGE_PUBLISH_BRANCH || 'knowledge-prod',
        includeGlobs: ['products/**/*.md', 'policies/**/*.md', 'templates/**/*.md'],
        excludeGlobs: ['.obsidian/**', 'drafts/**', 'attachments/**'],
        requirePublishedStatus: true,
    },
    embedding: {
        providerId: '',
        model: 'text-embedding-3-small',
        dimension: 1536,
        batchSize: 32,
        timeoutMs: 30000,
    },
    retrieval: {
        topKKeyword: 8,
        topKFullText: 8,
        topKVector: 12,
        rerankTopK: 6,
        minEvidenceScore: 0.85,
        minVectorSimilarity: 0.62,
    },
    reranker: {
        enabled: true,
        providerId: '',
        model: '',
        topK: 30,
        finalTopK: 6,
        minTopScore: 0.72,
        minScoreGap: 0.08,
        timeoutMs: 8000,
        onFailure: 'manual_required',
    },
    models: {
        planner: { providerId: '', model: '', fallbackProviderId: '', fallbackModel: '' },
        generator: { providerId: '', model: '', fallbackProviderId: '', fallbackModel: '' },
        verifier: { providerId: '', model: '', fallbackProviderId: '', fallbackModel: '' },
    },
    updatedAt: null,
};

function deepMerge(base, incoming) {
    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return { ...base };
    const output = { ...base };
    for (const [key, value] of Object.entries(incoming)) {
        if (value && typeof value === 'object' && !Array.isArray(value) && base[key] && typeof base[key] === 'object' && !Array.isArray(base[key])) {
            output[key] = deepMerge(base[key], value);
        } else {
            output[key] = value;
        }
    }
    return output;
}

function clampNumber(value, fallback, min, max) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(Math.max(number, min), max);
}

function normalizeFailureMode(value) {
    return value === 'skip_rerank' ? 'skip_rerank' : DEFAULT_CONFIG.reranker.onFailure;
}

function normalizeConfig(config) {
    const merged = deepMerge(DEFAULT_CONFIG, config);
    return {
        ...merged,
        enabled: merged.enabled === true && process.env.AUTO_REPLY_ENABLED !== 'false',
        autoSendEnabled: merged.autoSendEnabled === true && process.env.AUTO_REPLY_AUTO_SEND !== 'false',
        auditMode: merged.auditMode !== false,
        killSwitch: merged.killSwitch === true || process.env.AUTO_REPLY_KILL_SWITCH === 'true',
        confidenceThreshold: clampNumber(merged.confidenceThreshold, DEFAULT_CONFIG.confidenceThreshold, 0.5, 1),
        hourlyLimitPerSender: clampNumber(merged.hourlyLimitPerSender, DEFAULT_CONFIG.hourlyLimitPerSender, 1, 20),
        dailyLimitPerAccount: clampNumber(merged.dailyLimitPerAccount, DEFAULT_CONFIG.dailyLimitPerAccount, 1, 500),
        maxConcurrentJobs: clampNumber(merged.maxConcurrentJobs, DEFAULT_CONFIG.maxConcurrentJobs, 1, 5),
        embedding: {
            ...merged.embedding,
            dimension: clampNumber(merged.embedding?.dimension, DEFAULT_CONFIG.embedding.dimension, 128, 4096),
            batchSize: clampNumber(merged.embedding?.batchSize, DEFAULT_CONFIG.embedding.batchSize, 1, 128),
            timeoutMs: clampNumber(merged.embedding?.timeoutMs, DEFAULT_CONFIG.embedding.timeoutMs, 5000, 120000),
        },
        retrieval: {
            ...merged.retrieval,
            topKKeyword: clampNumber(merged.retrieval?.topKKeyword, DEFAULT_CONFIG.retrieval.topKKeyword, 1, 50),
            topKFullText: clampNumber(merged.retrieval?.topKFullText, DEFAULT_CONFIG.retrieval.topKFullText, 1, 50),
            topKVector: clampNumber(merged.retrieval?.topKVector, DEFAULT_CONFIG.retrieval.topKVector, 1, 50),
            rerankTopK: clampNumber(merged.retrieval?.rerankTopK, DEFAULT_CONFIG.retrieval.rerankTopK, 1, 20),
            minEvidenceScore: clampNumber(merged.retrieval?.minEvidenceScore, DEFAULT_CONFIG.retrieval.minEvidenceScore, 0, 1),
            minVectorSimilarity: clampNumber(merged.retrieval?.minVectorSimilarity, DEFAULT_CONFIG.retrieval.minVectorSimilarity, 0, 1),
        },
        reranker: {
            ...merged.reranker,
            enabled: merged.reranker?.enabled !== false,
            providerId: String(merged.reranker?.providerId || '').trim(),
            model: String(merged.reranker?.model || '').trim(),
            topK: clampNumber(merged.reranker?.topK, DEFAULT_CONFIG.reranker.topK, 1, 50),
            finalTopK: clampNumber(merged.reranker?.finalTopK, DEFAULT_CONFIG.reranker.finalTopK, 1, 12),
            minTopScore: clampNumber(merged.reranker?.minTopScore, DEFAULT_CONFIG.reranker.minTopScore, 0, 1),
            minScoreGap: clampNumber(merged.reranker?.minScoreGap, DEFAULT_CONFIG.reranker.minScoreGap, 0, 1),
            timeoutMs: clampNumber(merged.reranker?.timeoutMs, DEFAULT_CONFIG.reranker.timeoutMs, 1000, 30000),
            onFailure: normalizeFailureMode(merged.reranker?.onFailure),
        },
    };
}

function loadConfig() {
    return readJsonConfig(CONFIG_FILE, {
        defaultValue: DEFAULT_CONFIG,
        normalize: normalizeConfig,
    }).value;
}

function saveConfig(nextConfig) {
    return updateJsonConfig(CONFIG_FILE, current => ({
        ...current,
        ...nextConfig,
        updatedAt: new Date().toISOString(),
    }), {
        defaultValue: DEFAULT_CONFIG,
        normalize: normalizeConfig,
    }).value;
}

function getStatus(config = loadConfig()) {
    if (config.killSwitch) return 'stopped';
    if (!config.enabled) return 'disabled';
    if (!config.autoSendEnabled) return 'audit_only';
    return 'ready';
}

module.exports = {
    DEFAULT_CONFIG,
    loadConfig,
    saveConfig,
    normalizeConfig,
    getStatus,
};
