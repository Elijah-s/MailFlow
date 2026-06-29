const test = require('node:test');
const assert = require('node:assert/strict');

const { decrypt, encrypt, generateKey } = require('../utils/crypto');

function withEnv(nextEnv, fn) {
    const previous = {
        NODE_ENV: process.env.NODE_ENV,
        MAIL_ENCRYPTION_KEY: process.env.MAIL_ENCRYPTION_KEY,
    };
    Object.assign(process.env, nextEnv);
    try {
        return fn();
    } finally {
        if (previous.NODE_ENV === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = previous.NODE_ENV;

        if (previous.MAIL_ENCRYPTION_KEY === undefined) delete process.env.MAIL_ENCRYPTION_KEY;
        else process.env.MAIL_ENCRYPTION_KEY = previous.MAIL_ENCRYPTION_KEY;
    }
}

test('production requires MAIL_ENCRYPTION_KEY to be 64-character hex', () => {
    withEnv({ NODE_ENV: 'production', MAIL_ENCRYPTION_KEY: 'not-hex-passphrase' }, () => {
        assert.throws(
            () => encrypt('secret'),
            /MAIL_ENCRYPTION_KEY must be a 64-character hex string in production/,
        );
    });
});

test('valid hex MAIL_ENCRYPTION_KEY encrypts and decrypts values', () => {
    withEnv({ NODE_ENV: 'production', MAIL_ENCRYPTION_KEY: generateKey() }, () => {
        const encrypted = encrypt('secret');
        assert.notEqual(encrypted, 'secret');
        assert.equal(decrypt(encrypted), 'secret');
    });
});
