const LEGACY_CODE_ACCOUNT_MAP = Object.freeze({});
const RESERVED_EXTERNAL_CODES = new Set();
const EXTERNAL_CODE_MAX_LENGTH = 32;
const API_KEY_PREFIX_MAX_LENGTH = 10;

function getLegacyExternalCodeByAccountId(_accountId) {
    return null;
}

function getLegacyAccountIdByExternalCode(_code) {
    return null;
}

function normalizeExternalCode(value) {
    const input = String(value || '').trim().toUpperCase();
    if (!input) return '';

    return input
        .replace(/[^A-Z0-9]+/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, EXTERNAL_CODE_MAX_LENGTH);
}

function isValidExternalCodeFormat(code) {
    return /^[A-Z0-9_]{1,32}$/.test(String(code || ''));
}

function isReservedExternalCode(code) {
    return RESERVED_EXTERNAL_CODES.has(String(code || '').trim().toUpperCase());
}

function deriveExternalCodeFromEmail(email) {
    const domain = String(email || '').split('@')[1] || '';
    const mainPart = domain.split('.')[0] || '';
    return normalizeExternalCode(mainPart) || 'ACCOUNT';
}

function buildApiKeyPrefix(_accountId, externalCode) {
    const normalized = normalizeExternalCode(externalCode);
    const sanitized = normalized.toLowerCase().replace(/[^a-z0-9]+/g, '');
    return (sanitized || 'mf').slice(0, API_KEY_PREFIX_MAX_LENGTH);
}

async function findUniqueExternalCode({
    desiredCode,
    email,
    excludeAccountId = null,
    findAccountByCode,
}) {
    const baseCode = normalizeExternalCode(desiredCode) || deriveExternalCodeFromEmail(email);
    let candidate = baseCode;
    let suffix = 2;

    while (true) {
        const existing = await findAccountByCode(candidate);
        if (!existing || Number(existing.id) === Number(excludeAccountId)) {
            return candidate;
        }

        const suffixToken = `_${suffix}`;
        const truncatedBase = baseCode.slice(0, EXTERNAL_CODE_MAX_LENGTH - suffixToken.length) || 'ACCOUNT';
        candidate = `${truncatedBase}${suffixToken}`;
        suffix += 1;
    }
}

async function buildAccountExternalCode({
    email,
    requestedCode,
    excludeAccountId = null,
    findAccountByCode,
}) {
    const normalizedRequested = normalizeExternalCode(requestedCode);
    const desiredCode = normalizedRequested || deriveExternalCodeFromEmail(email);

    return findUniqueExternalCode({
        desiredCode,
        email,
        excludeAccountId,
        findAccountByCode,
    });
}

function resolveBusinessLine(value) {
    return normalizeExternalCode(value) || null;
}

module.exports = {
    LEGACY_CODE_ACCOUNT_MAP,
    getLegacyExternalCodeByAccountId,
    getLegacyAccountIdByExternalCode,
    normalizeExternalCode,
    isValidExternalCodeFormat,
    isReservedExternalCode,
    deriveExternalCodeFromEmail,
    buildApiKeyPrefix,
    buildAccountExternalCode,
    resolveBusinessLine,
};
