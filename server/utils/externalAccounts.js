const LEGACY_ACCOUNT_CODE_MAP = Object.freeze({});

const LEGACY_CODE_ACCOUNT_MAP = Object.freeze(
    Object.fromEntries(Object.entries(LEGACY_ACCOUNT_CODE_MAP).map(([accountId, code]) => [code, Number(accountId)]))
);

const RESERVED_EXTERNAL_CODES = new Set(Object.values(LEGACY_ACCOUNT_CODE_MAP));
const EXTERNAL_CODE_MAX_LENGTH = 32;
const API_KEY_PREFIX_MAX_LENGTH = 10;

function getLegacyExternalCodeByAccountId(accountId) {
    return LEGACY_ACCOUNT_CODE_MAP[Number(accountId)] || null;
}

function getLegacyAccountIdByExternalCode(code) {
    return LEGACY_CODE_ACCOUNT_MAP[String(code || '').trim().toUpperCase()] || null;
}

function isLegacyAccountId(accountId) {
    return Boolean(getLegacyExternalCodeByAccountId(accountId));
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

function buildApiKeyPrefix(accountId, externalCode) {
    const legacyCode = getLegacyExternalCodeByAccountId(accountId);
    if (legacyCode) {
        return legacyCode.toLowerCase();
    }

    const normalized = normalizeExternalCode(externalCode);
    const sanitized = normalized.toLowerCase().replace(/[^a-z0-9]+/g, '');
    return (sanitized || 'account').slice(0, API_KEY_PREFIX_MAX_LENGTH);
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
    accountId,
    email,
    requestedCode,
    excludeAccountId = null,
    findAccountByCode,
}) {
    const legacyCode = getLegacyExternalCodeByAccountId(accountId);
    if (legacyCode) {
        return legacyCode;
    }

    const normalizedRequested = normalizeExternalCode(requestedCode);
    if (normalizedRequested && isReservedExternalCode(normalizedRequested)) {
        throw new Error(`externalCode ${normalizedRequested} is reserved`);
    }

    const desiredCode = normalizedRequested || deriveExternalCodeFromEmail(email);
    const safeDesiredCode = isReservedExternalCode(desiredCode) ? `${desiredCode}_ACCOUNT` : desiredCode;

    return findUniqueExternalCode({
        desiredCode: safeDesiredCode,
        email,
        excludeAccountId,
        findAccountByCode,
    });
}

function resolveBusinessLine(value) {
    return normalizeExternalCode(value) || null;
}

module.exports = {
    LEGACY_ACCOUNT_CODE_MAP,
    LEGACY_CODE_ACCOUNT_MAP,
    RESERVED_EXTERNAL_CODES,
    EXTERNAL_CODE_MAX_LENGTH,
    API_KEY_PREFIX_MAX_LENGTH,
    getLegacyExternalCodeByAccountId,
    getLegacyAccountIdByExternalCode,
    isLegacyAccountId,
    normalizeExternalCode,
    isValidExternalCodeFormat,
    isReservedExternalCode,
    deriveExternalCodeFromEmail,
    buildApiKeyPrefix,
    findUniqueExternalCode,
    buildAccountExternalCode,
    resolveBusinessLine,
};
