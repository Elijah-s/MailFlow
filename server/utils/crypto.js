/**
 * Crypto utility for encrypting/decrypting sensitive data (e.g., mail account passwords)
 * 
 * Uses AES-256-GCM for authenticated encryption.
 * Encryption key should be set via MAIL_ENCRYPTION_KEY environment variable.
 */

const crypto = require('crypto');

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16; // GCM recommended IV length
const TAG_LENGTH = 16; // GCM auth tag length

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
            console.warn('[Crypto] ⚠️ MAIL_ENCRYPTION_KEY not set, using insecure default key (dev only)');
            return crypto.scryptSync('dev-only-default-key', 'salt', 32);
        }
        throw new Error('MAIL_ENCRYPTION_KEY environment variable is required in production');
    }

    if (key.length === 64 && /^[a-fA-F0-9]+$/.test(key)) {
        return Buffer.from(key, 'hex');
    }

    if (process.env.NODE_ENV === 'production') {
        throw new Error('MAIL_ENCRYPTION_KEY must be a 64-character hex string in production');
    }

    // In development, allow passphrases for local testing convenience.
    return crypto.scryptSync(key, 'mailflow-salt', 32);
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

    // Validate hex format
    if (!/^[a-fA-F0-9]+$/.test(ivHex) || !/^[a-fA-F0-9]+$/.test(tagHex) || !/^[a-fA-F0-9]+$/.test(ciphertext)) {
        // Not valid encrypted format, return as-is
        return encryptedText;
    }

    try {
        const key = getEncryptionKey();
        const iv = Buffer.from(ivHex, 'hex');
        const tag = Buffer.from(tagHex, 'hex');

        const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
        decipher.setAuthTag(tag);

        let decrypted = decipher.update(ciphertext, 'hex', 'utf8');
        decrypted += decipher.final('utf8');

        return decrypted;
    } catch (error) {
        console.error('[Crypto] Decryption failed:', error.message);
        // Return original value if decryption fails (migration scenario)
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

/**
 * Generate a random encryption key
 * @returns {string} 64-character hex string (256-bit key)
 */
function generateKey() {
    return crypto.randomBytes(32).toString('hex');
}

module.exports = {
    encrypt,
    decrypt,
    isEncrypted,
    generateKey,
};
