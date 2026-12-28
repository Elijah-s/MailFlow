/**
 * Crypto utility for encrypting/decrypting sensitive data (e.g., mail account passwords)
 * 
 * Uses AES-256-GCM for authenticated encryption.
 * Encryption key should be set via MAIL_ENCRYPTION_KEY environment variable.
 */

const crypto = require('crypto');

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16; // GCM IV length (matches existing stored ciphertexts)
const TAG_LENGTH = 16; // GCM auth tag length

// Cache derived 32-byte key by raw env value so scryptSync does not block the event loop on every row hydration
let cachedKeySource = null;
let cachedDerivedKey = null;

/**
 * Get encryption key from environment variable
 * Key must be 32 bytes (256 bits) for AES-256
 * @returns {Buffer} Encryption key
 */
function getEncryptionKey() {
    const key = process.env.MAIL_ENCRYPTION_KEY;
    if (!key) {
        // In development, use a default key (insecure, but allows local testing)
        if (process.env.NODE_ENV !== 'production') {
            if (cachedKeySource !== '__DEV_DEFAULT__') {
                console.warn('[Crypto] ⚠️ MAIL_ENCRYPTION_KEY not set, using insecure default key (dev only)');
                cachedKeySource = '__DEV_DEFAULT__';
                cachedDerivedKey = crypto.scryptSync('dev-only-default-key', 'salt', 32);
            }
            return cachedDerivedKey;
        }
        throw new Error('MAIL_ENCRYPTION_KEY environment variable is required in production');
    }

    if (cachedKeySource === key && cachedDerivedKey) {
        return cachedDerivedKey;
    }

    let derived;
    // If key is already 32 bytes hex (64 chars), use directly
    if (key.length === 64 && /^[a-fA-F0-9]+$/.test(key)) {
        derived = Buffer.from(key, 'hex');
    } else {
        // Otherwise, derive key from the provided string using scrypt (cached per env value)
        derived = crypto.scryptSync(key, 'mailflow-salt', 32);
    }

    cachedKeySource = key;
    cachedDerivedKey = derived;
    return derived;
}

/**
 * Encrypt a plaintext string
 * @param {string} plaintext - Text to encrypt
 * @returns {string} Encrypted string in format: iv:tag:ciphertext (all hex encoded)
 */
function encrypt(plaintext) {
    if (!plaintext) return plaintext;

    const key = getEncryptionKey();
    const iv = crypto.randomBytes(IV_LENGTH);

    const cipher = crypto.createCipheriv(ALGORITHM, key, iv);

    let encrypted = cipher.update(plaintext, 'utf8', 'hex');
    encrypted += cipher.final('hex');

    const tag = cipher.getAuthTag();

    // Format: iv:tag:ciphertext (all hex)
    return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted}`;
}

/**
 * Decrypt an encrypted string
 * @param {string} encryptedText - Encrypted text in format: iv:tag:ciphertext
 * @returns {string} Decrypted plaintext
 */
function decrypt(encryptedText) {
    if (!encryptedText) return encryptedText;

    // Check if this looks like encrypted data (iv:tag:ciphertext format)
    const parts = encryptedText.split(':');
    if (parts.length !== 3) {
        // Not encrypted format, return as-is (for backwards compatibility with unencrypted passwords)
        return encryptedText;
    }

    const [ivHex, tagHex, ciphertext] = parts;

    // Validate hex format and exact IV/tag lengths (prevents truncated GCM auth tags)
    if (
        ivHex.length !== IV_LENGTH * 2
        || tagHex.length !== TAG_LENGTH * 2
        || ciphertext.length === 0
        || ciphertext.length % 2 !== 0
        || !/^[a-fA-F0-9]+$/.test(ivHex)
        || !/^[a-fA-F0-9]+$/.test(tagHex)
        || !/^[a-fA-F0-9]+$/.test(ciphertext)
    ) {
        // Not valid encrypted format, return as-is (legacy plaintext compatibility)
        return encryptedText;
    }

    try {
        const key = getEncryptionKey();
        const iv = Buffer.from(ivHex, 'hex');
        const tag = Buffer.from(tagHex, 'hex');

        const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_LENGTH });
        decipher.setAuthTag(tag);

        let decrypted = decipher.update(ciphertext, 'hex', 'utf8');
        decrypted += decipher.final('utf8');

        return decrypted;
    } catch (error) {
        console.error('[Crypto] Decryption failed:', error.message);
        if (process.env.NODE_ENV === 'production') {
            throw new Error('Credential decryption failed');
        }
        // Preserve dev/test migration fallback
        return encryptedText;
    }
}

/**
 * Check if a string appears to be encrypted
 * @param {string} text - Text to check
 * @returns {boolean} True if text appears to be encrypted
 */
function isEncrypted(text) {
    if (!text) return false;
    const parts = text.split(':');
    if (parts.length !== 3) return false;

    const [ivHex, tagHex, ciphertext] = parts;

    // Check all parts are valid hex and correct lengths
    return (
        ivHex.length === IV_LENGTH * 2 &&
        tagHex.length === TAG_LENGTH * 2 &&
        ciphertext.length > 0 &&
        /^[a-fA-F0-9]+$/.test(ivHex) &&
        /^[a-fA-F0-9]+$/.test(tagHex) &&
        /^[a-fA-F0-9]+$/.test(ciphertext)
    );
}

module.exports = {
    encrypt,
    decrypt,
    isEncrypted,
};
