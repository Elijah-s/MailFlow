const crypto = require('crypto');
const { validateMessageTemplate } = require('./messageTemplate');

const MAX_POSTGRES_BIGINT = 9223372036854775807n;
const WINDOW_MS = 60 * 60 * 1000;
const MAX_NAME_CHARS = 60;
const MAX_NOTE_CHARS = 160;
const MAX_PROVIDER_MODEL_LENGTH = 100;

const CREATE_FIELDS = new Set([
    'name',
    'note',
    'enabled',
    'baseEnabled',
    'scope',
    'message',
    'analysis',
    'webhookUrl',
    'signingSecret',
]);
const UPDATE_FIELDS = new Set([...CREATE_FIELDS, 'expectedConfigVersion', 'clearSigningSecret']);

function codedError(code, status = 400) {
    const error = new Error(code);
    error.code = code;
    error.status = status;
    return error;
}

function assertPlainObject(value, code = 'BOT_NOTIFICATION_CONFIG_INVALID') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw codedError(code);
    }
}

function charLength(value) {
    return Array.from(String(value)).length;
}

function parseUnsignedBigIntString(value, { allowZero, code, status = 400 }) {
    if (typeof value !== 'string' || !/^(0|[1-9]\d*)$/.test(value)) {
        throw codedError(code, status);
    }
    if (!allowZero && value === '0') throw codedError(code, status);
    const parsed = BigInt(value);
    if (parsed > MAX_POSTGRES_BIGINT) throw codedError(code, status);
    return value;
}

function parseRobotId(value) {
    return parseUnsignedBigIntString(value, {
        allowZero: false,
        code: 'ROBOT_NOT_FOUND',
        status: 404,
    });
}

function parseConfigVersion(value) {
    return parseUnsignedBigIntString(value, {
        allowZero: true,
        code: 'BOT_NOTIFICATION_CONFIG_VERSION_INVALID',
        status: 400,
    });
}

function nextWindow(date) {
    const value = date instanceof Date ? date : new Date(date);
    if (!Number.isFinite(value.getTime())) throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    return new Date(Math.floor(value.getTime() / WINDOW_MS) * WINDOW_MS + WINDOW_MS);
}

function normalizeName(value) {
    if (typeof value !== 'string') throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    const name = value.trim();
    if (!name || charLength(name) > MAX_NAME_CHARS) throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    return name;
}

function normalizeNote(value) {
    if (value == null) return null;
    if (typeof value !== 'string') throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    const note = value.trim();
    if (!note) return null;
    if (charLength(note) > MAX_NOTE_CHARS) throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    return note;
}

function normalizeAccountId(value) {
    if (!Number.isSafeInteger(value) || value <= 0) {
        throw codedError('ROBOT_SCOPE_INVALID');
    }
    return value;
}

function normalizeScope(value, { enabled }) {
    assertPlainObject(value, 'ROBOT_SCOPE_INVALID');
    if (Object.keys(value).some(key => !['mode', 'accountIds'].includes(key))) {
        throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    }
    if (!['all', 'selected'].includes(value.mode)) throw codedError('ROBOT_SCOPE_INVALID');

    const rawAccountIds = value.accountIds == null ? [] : value.accountIds;
    if (!Array.isArray(rawAccountIds)) throw codedError('ROBOT_SCOPE_INVALID');
    const seen = new Set();
    const accountIds = [];
    for (const raw of rawAccountIds) {
        const id = normalizeAccountId(raw);
        if (!seen.has(id)) {
            seen.add(id);
            accountIds.push(id);
        }
    }
    if (value.mode === 'all' && accountIds.length > 0) throw codedError('ROBOT_SCOPE_INVALID');
    if (enabled && value.mode === 'selected' && accountIds.length === 0) {
        throw codedError('ROBOT_SCOPE_INVALID');
    }
    return { mode: value.mode, accountIds };
}

function normalizeMessage(value) {
    assertPlainObject(value);
    if (Object.keys(value).some(key => key !== 'bodyTemplate')) {
        throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    }
    if (typeof value.bodyTemplate !== 'string') throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    validateMessageTemplate('base', value.bodyTemplate);
    return { bodyTemplate: value.bodyTemplate };
}

function normalizeRoute(value, kind) {
    const code = kind === 'primary'
        ? 'BOT_NOTIFICATION_ANALYSIS_MODEL_REQUIRED'
        : 'BOT_NOTIFICATION_ANALYSIS_FALLBACK_INVALID';
    assertPlainObject(value, code);
    if (Object.keys(value).some(key => !['providerId', 'model'].includes(key))) {
        throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    }
    for (const key of ['providerId', 'model']) {
        if (value[key] != null && typeof value[key] !== 'string') throw codedError(code);
    }
    const providerId = value.providerId == null ? null : value.providerId.trim() || null;
    const model = value.model == null ? null : value.model.trim() || null;
    if (Boolean(providerId) !== Boolean(model)) throw codedError(code);
    if ((providerId && providerId.length > MAX_PROVIDER_MODEL_LENGTH)
        || (model && model.length > MAX_PROVIDER_MODEL_LENGTH)) {
        throw codedError(kind === 'primary'
            ? 'BOT_NOTIFICATION_ANALYSIS_MODEL_INVALID'
            : 'BOT_NOTIFICATION_ANALYSIS_FALLBACK_INVALID');
    }
    return { providerId, model };
}

function normalizeAnalysis(value) {
    assertPlainObject(value);
    if (Object.keys(value).some(key => ![
        'enabled',
        'threshold',
        'primary',
        'fallback',
        'messageTemplate',
    ].includes(key))) {
        throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    }
    if (typeof value.enabled !== 'boolean') throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    if (!Number.isSafeInteger(value.threshold) || value.threshold < 1 || value.threshold > 10000) {
        throw codedError('BOT_NOTIFICATION_ANALYSIS_THRESHOLD_INVALID');
    }
    if (typeof value.messageTemplate !== 'string') throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    validateMessageTemplate('analysis', value.messageTemplate);
    return {
        enabled: value.enabled,
        threshold: value.threshold,
        primary: normalizeRoute(value.primary, 'primary'),
        fallback: normalizeRoute(value.fallback, 'fallback'),
        messageTemplate: value.messageTemplate,
    };
}

function normalizeCredential(value, key) {
    if (!Object.prototype.hasOwnProperty.call(value, key) || value[key] === '') return null;
    if (value[key] === null || typeof value[key] !== 'string') {
        throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    }
    if (value[key] !== value[key].trim()) throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    return value[key] || null;
}

function stableJson(value) {
    if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value);
}

function sha256(value) {
    return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function requestHashFor(normalized) {
    return sha256(stableJson({
        name: normalized.name,
        note: normalized.note,
        enabled: normalized.enabled,
        ...(normalized.baseEnabled === false ? { baseEnabled: false } : {}),
        scope: normalized.scope,
        message: normalized.message,
        analysis: normalized.analysis,
        credentials: {
            webhookUrlSha256: normalized.credentials.webhookUrl == null ? null : sha256(normalized.credentials.webhookUrl),
            signingSecretSha256: normalized.credentials.signingSecret == null ? null : sha256(normalized.credentials.signingSecret),
            ...(normalized.credentials.clearSigningSecret ? { clearSigningSecret: true } : {}),
        },
    }));
}

function normalizeRobotPayload(payload, { creating = false } = {}) {
    assertPlainObject(payload);
    const allowedFields = creating ? CREATE_FIELDS : UPDATE_FIELDS;
    if (Object.keys(payload).some(key => !allowedFields.has(key))) {
        throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    }
    if (!creating && !Object.prototype.hasOwnProperty.call(payload, 'enabled')) {
        throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    }
    if (Object.prototype.hasOwnProperty.call(payload, 'enabled') && typeof payload.enabled !== 'boolean') {
        throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    }
    const enabled = creating ? payload.enabled === true : payload.enabled;
    if (Object.prototype.hasOwnProperty.call(payload, 'baseEnabled') && typeof payload.baseEnabled !== 'boolean') {
        throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    }
    if (Object.prototype.hasOwnProperty.call(payload, 'clearSigningSecret') && typeof payload.clearSigningSecret !== 'boolean') {
        throw codedError('BOT_NOTIFICATION_CONFIG_INVALID');
    }
    const signingSecret = normalizeCredential(payload, 'signingSecret');
    const clearSigningSecret = !creating && payload.clearSigningSecret === true && !signingSecret;
    const normalized = {
        name: normalizeName(payload.name),
        note: normalizeNote(payload.note),
        enabled,
        baseEnabled: payload.baseEnabled ?? (creating ? true : undefined),
        scope: normalizeScope(payload.scope, { enabled }),
        message: normalizeMessage(payload.message),
        analysis: normalizeAnalysis(payload.analysis),
        credentials: {
            webhookUrl: normalizeCredential(payload, 'webhookUrl'),
            signingSecret,
            clearSigningSecret,
        },
    };
    normalized.requestHash = requestHashFor(normalized);
    return normalized;
}

module.exports = {
    codedError,
    nextWindow,
    normalizeRobotPayload,
    parseConfigVersion,
    parseRobotId,
    _internal: {
        MAX_POSTGRES_BIGINT,
        requestHashFor,
        stableJson,
    },
};
