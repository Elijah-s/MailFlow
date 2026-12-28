const crypto = require('crypto');
const { PROMPT_VERSION, SCHEMA_VERSION } = require('./analysisService');
const { codedError } = require('./robotContract');

const POLICY_CONTRACT_VERSION = 'bot-analysis-policy/v2';
const ANALYSIS_ALGORITHM_VERSION = 'map-reduce-no-merge/v2';
const MAX_PROVIDER_MODEL_LENGTH = 100;

function supportedSnapshotVersion(version, keys, supportedValue) {
    const providedKey = keys.find(key => Object.prototype.hasOwnProperty.call(version, key));
    if (!providedKey || version[providedKey] == null) return supportedValue;
    if (String(version[providedKey]) !== supportedValue) {
        throw codedError('BOT_NOTIFICATION_ANALYSIS_POLICY_VERSION_UNSUPPORTED', 409);
    }
    return supportedValue;
}

function normalizeRoute(version, prefix, { required }) {
    const providerId = version[`${prefix}ProviderId`] == null
        ? null
        : String(version[`${prefix}ProviderId`]).trim() || null;
    const model = version[`${prefix}Model`] == null
        ? null
        : String(version[`${prefix}Model`]).trim() || null;
    const code = prefix === 'primary'
        ? 'BOT_NOTIFICATION_ANALYSIS_MODEL_REQUIRED'
        : 'BOT_NOTIFICATION_ANALYSIS_FALLBACK_INVALID';

    if (required && (!providerId || !model)) throw codedError(code);
    if (Boolean(providerId) !== Boolean(model)) throw codedError(code);
    if ((providerId && providerId.length > MAX_PROVIDER_MODEL_LENGTH)
        || (model && model.length > MAX_PROVIDER_MODEL_LENGTH)) {
        throw codedError(prefix === 'primary'
            ? 'BOT_NOTIFICATION_ANALYSIS_MODEL_INVALID'
            : 'BOT_NOTIFICATION_ANALYSIS_FALLBACK_INVALID');
    }
    return { providerId, model };
}

function buildAnalysisPolicy(version = {}) {
    const primary = normalizeRoute(version, 'primary', { required: true });
    const fallback = normalizeRoute(version, 'fallback', { required: false });
    if (fallback.providerId
        && primary.providerId === fallback.providerId
        && primary.model === fallback.model) {
        throw codedError('BOT_NOTIFICATION_ANALYSIS_FALLBACK_INVALID');
    }

    const promptVersion = supportedSnapshotVersion(version, ['promptVersion'], PROMPT_VERSION);
    const schemaVersion = supportedSnapshotVersion(version, ['schemaVersion'], SCHEMA_VERSION);
    const analysisAlgorithmVersion = supportedSnapshotVersion(version, [
        'analysisAlgorithmVersion',
        'algorithmVersion',
    ], ANALYSIS_ALGORITHM_VERSION);

    const policyTuple = [
        POLICY_CONTRACT_VERSION,
        primary.providerId,
        primary.model,
        fallback.providerId,
        fallback.model,
        promptVersion,
        schemaVersion,
        analysisAlgorithmVersion,
    ];
    const analysisPolicyHash = crypto
        .createHash('sha256')
        .update(JSON.stringify(policyTuple))
        .digest('hex');

    return {
        analysisPolicyHash,
        primaryProviderId: primary.providerId,
        primaryModel: primary.model,
        fallbackProviderId: fallback.providerId,
        fallbackModel: fallback.model,
        promptVersion,
        schemaVersion,
    };
}

module.exports = {
    buildAnalysisPolicy,
};
