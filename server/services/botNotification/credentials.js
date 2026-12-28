const crypto = require('crypto');
const { encrypt, decrypt, isEncrypted } = require('../../utils/crypto');
const { validateWebhookUrl } = require('./webhookClient');

class BotNotificationCredentialError extends Error {
    constructor(code, message) {
        super(message ? `${code}: ${message}` : code);
        this.code = code;
    }
}

function encryptCredential(value, fieldName = 'credential') {
    const plaintext = String(value || '');
    if (!plaintext) {
        throw new BotNotificationCredentialError('BOT_NOTIFICATION_CREDENTIAL_EMPTY', `${fieldName} is required`);
    }
    const encrypted = encrypt(plaintext);
    if (!isEncrypted(encrypted)) {
        throw new BotNotificationCredentialError('BOT_NOTIFICATION_SECRET_ENCRYPT_FAILED', `${fieldName} encryption failed`);
    }
    return encrypted;
}

function decryptCredential(encryptedValue, fieldName = 'credential') {
    if (!isEncrypted(encryptedValue)) {
        throw new BotNotificationCredentialError('BOT_NOTIFICATION_SECRET_DECRYPT_FAILED', `${fieldName} is not encrypted`);
    }

    const plaintext = decrypt(encryptedValue);
    if (!plaintext || plaintext === encryptedValue) {
        throw new BotNotificationCredentialError('BOT_NOTIFICATION_SECRET_DECRYPT_FAILED', `${fieldName} decrypt failed`);
    }
    return plaintext;
}

function normalizeWebhookUrl(rawUrl) {
    return validateWebhookUrl(rawUrl).url;
}

function fingerprintWebhookUrl(rawUrl) {
    return crypto.createHash('sha256').update(normalizeWebhookUrl(rawUrl)).digest('hex');
}

function maskWebhookUrl(rawUrl) {
    if (!rawUrl) return null;
    try {
        const { url, token } = validateWebhookUrl(rawUrl);
        const parsed = new URL(url);
        const suffixSource = token || parsed.search.slice(-4) || '';
        const suffix = suffixSource ? suffixSource.slice(-4).padStart(Math.min(4, suffixSource.length), '*') : '';
        return `${parsed.origin}/****${suffix}`;
    } catch {
        return null;
    }
}

module.exports = {
    decryptCredential,
    encryptCredential,
    fingerprintWebhookUrl,
    maskWebhookUrl,
    normalizeWebhookUrl,
};
