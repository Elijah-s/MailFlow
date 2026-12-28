const AI_REPLY_SIGNATURE_MAX_LENGTH = 120;
const INVALID_AI_REPLY_SIGNATURE_CODE = 'INVALID_AI_REPLY_SIGNATURE_NAME';
const AI_INVALID_RESPONSE_CODE = 'AI_INVALID_RESPONSE';
const FORBIDDEN_SIGNATURE_CHARACTERS = /[\p{Cc}\p{Zl}\p{Zp}<>]/u;
const SMART_POLISH_MARKERS = new Set(['<<<REPLY>>>', '<<<ZH_REVIEW>>>']);

class AiReplySignatureValidationError extends Error {
    constructor(message) {
        super(message);
        this.name = 'AiReplySignatureValidationError';
        this.code = INVALID_AI_REPLY_SIGNATURE_CODE;
        this.statusCode = 400;
    }
}

class AiInvalidResponseError extends Error {
    constructor(message = 'AI 未返回可用的回复正文，请重试') {
        super(message);
        this.name = 'AiInvalidResponseError';
        this.code = AI_INVALID_RESPONSE_CODE;
        this.statusCode = 502;
        this.retryable = true;
    }
}

function normalizeAiReplySignatureName(value) {
    if (value === null || value === undefined) return null;

    if (typeof value !== 'string') {
        throw new AiReplySignatureValidationError('AI 润色落款名称只能填写单行纯文本');
    }
    if (FORBIDDEN_SIGNATURE_CHARACTERS.test(value)) {
        throw new AiReplySignatureValidationError('AI 润色落款名称只能填写单行纯文本');
    }

    const normalized = value.trim();
    if (!normalized) return null;
    if (Array.from(normalized).length > AI_REPLY_SIGNATURE_MAX_LENGTH) {
        throw new AiReplySignatureValidationError(`AI 润色落款名称不能超过 ${AI_REPLY_SIGNATURE_MAX_LENGTH} 个字符`);
    }
    return normalized;
}

// Preserve the current production naming behavior for accounts without an override.
function getTeamNameFromEmail(email) {
    if (!email) return 'The Support Team';

    try {
        const domain = email.split('@')[1];
        if (!domain) return 'The Support Team';

        const mainPart = domain.split('.')[0];
        const teamName = mainPart
            .replace(/([a-z])([A-Z])/g, '$1 $2')
            .split(/[_-]/)
            .map(word => word.charAt(0).toUpperCase() + word.slice(1))
            .join('');

        return `The ${teamName} Team`;
    } catch {
        return 'The Support Team';
    }
}

function resolveAiReplySignature(account) {
    const configuredName = account?.aiReplySignatureName == null
        ? null
        : String(account.aiReplySignatureName).trim() || null;
    const legacyName = getTeamNameFromEmail(account?.email);

    return {
        configuredName,
        effectiveName: configuredName || legacyName,
        legacyName,
        source: configuredName ? 'configured' : 'domain',
    };
}

function buildSignatureCandidates(signature) {
    return new Set([
        signature?.configuredName,
        signature?.legacyName,
        'The Support Team',
    ].filter(Boolean));
}

function isSmartPolishMarker(line) {
    return SMART_POLISH_MARKERS.has(line)
        || /^\[DETECTED_LANGUAGE:\s*[^\]]+\]$/i.test(line);
}

function hasMeaningfulSmartPolishContent(value, signature) {
    const candidates = buildSignatureCandidates(signature);
    return String(value || '')
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .some((line) => {
            const trimmed = line.trim();
            return Boolean(trimmed)
                && !isSmartPolishMarker(trimmed)
                && !candidates.has(trimmed);
        });
}

function finalizeConfiguredSignature(value, signature, options = {}) {
    const required = options.required !== false;
    if (!signature?.configuredName) return value;
    if (!hasMeaningfulSmartPolishContent(value, signature)) {
        if (required) throw new AiInvalidResponseError();
        return null;
    }

    const candidates = buildSignatureCandidates(signature);
    const lines = String(value).replace(/\r\n?/g, '\n').split('\n');
    const removeTrailingBlankLines = () => {
        while (lines.length > 0 && !lines[lines.length - 1].trim()) lines.pop();
    };

    removeTrailingBlankLines();
    while (lines.length > 0 && candidates.has(lines[lines.length - 1].trim())) {
        lines.pop();
        removeTrailingBlankLines();
    }

    return `${lines.join('\n')}\n\n${signature.configuredName}`;
}

function finalizeSmartPolishResult(result, signature) {
    if (!signature?.configuredName) return result;

    const polishedChinese = typeof result?.polishedChinese === 'string' && result.polishedChinese.trim()
        ? finalizeConfiguredSignature(result.polishedChinese, signature, { required: false })
        : result?.polishedChinese ?? null;

    return {
        ...result,
        polished: finalizeConfiguredSignature(result?.polished, signature),
        polishedChinese,
    };
}

function readAccountField(account, field) {
    if (typeof account?.get === 'function') return account.get(field);
    return account?.[field];
}

function serializeMailAccount(account, metadata = {}) {
    const safeAccount = {
        id: readAccountField(account, 'id'),
        email: readAccountField(account, 'email'),
        imapHost: readAccountField(account, 'imapHost'),
        imapPort: readAccountField(account, 'imapPort'),
        smtpHost: readAccountField(account, 'smtpHost'),
        smtpPort: readAccountField(account, 'smtpPort'),
        username: readAccountField(account, 'username'),
        isActive: readAccountField(account, 'isActive'),
        folders: readAccountField(account, 'folders'),
        externalCode: metadata.externalCode ?? readAccountField(account, 'externalCode'),
        aiReplySignatureName: readAccountField(account, 'aiReplySignatureName') ?? null,
    };
    const signature = resolveAiReplySignature(safeAccount);

    return {
        ...safeAccount,
        defaultAiReplySignatureName: signature.legacyName,
        effectiveAiReplySignatureName: signature.effectiveName,
        ...(metadata.externalCodeLocked !== undefined
            ? { externalCodeLocked: Boolean(metadata.externalCodeLocked) }
            : {}),
        ...(metadata.externalCodeLegacy !== undefined
            ? { externalCodeLegacy: Boolean(metadata.externalCodeLegacy) }
            : {}),
    };
}

module.exports = {
    AI_REPLY_SIGNATURE_MAX_LENGTH,
    INVALID_AI_REPLY_SIGNATURE_CODE,
    AiInvalidResponseError,
    finalizeConfiguredSignature,
    finalizeSmartPolishResult,
    getTeamNameFromEmail,
    hasMeaningfulSmartPolishContent,
    normalizeAiReplySignatureName,
    resolveAiReplySignature,
    serializeMailAccount,
};
