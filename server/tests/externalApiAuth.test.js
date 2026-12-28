const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { ExternalApiKey, ExternalApiLog } = require('../models');
const { _internal: { verifyApiKey } } = require('../routes/external');

const original = {
    findOne: ExternalApiKey.findOne,
    logCreate: ExternalApiLog.create,
    envKey: process.env.EXTERNAL_API_KEY,
};

test.afterEach(() => {
    ExternalApiKey.findOne = original.findOne;
    ExternalApiLog.create = original.logCreate;
    if (original.envKey === undefined) delete process.env.EXTERNAL_API_KEY;
    else process.env.EXTERNAL_API_KEY = original.envKey;
});

function createResponse() {
    return {
        statusCode: 200,
        payload: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.payload = payload;
            return this;
        },
    };
}

function createRequest(apiKey) {
    return {
        headers: { 'x-api-key': apiKey },
        path: '/email-check',
        query: { email: 'customer@example.com' },
        ip: '127.0.0.1',
    };
}

function hashApiKey(key) {
    return crypto.createHash('sha256').update(key).digest('hex');
}

test('active database keys authenticate and are attached to the request', async () => {
    const apiKey = 'active-database-key';
    const record = { id: 3, accountId: 1, isActive: true };
    ExternalApiKey.findOne = async query => {
        assert.deepEqual(query, { where: { keyHash: hashApiKey(apiKey), isActive: true } });
        return record;
    };

    const req = createRequest(apiKey);
    const res = createResponse();
    let nextCalled = false;
    await verifyApiKey(req, res, () => { nextCalled = true; });

    assert.equal(nextCalled, true);
    assert.equal(req.apiKeyRecord, record);
    assert.equal(res.statusCode, 200);
});

test('the legacy environment key no longer authenticates', async () => {
    process.env.EXTERNAL_API_KEY = 'legacy-environment-key';
    ExternalApiKey.findOne = async () => null;
    ExternalApiLog.create = async () => ({});

    const req = createRequest('legacy-environment-key');
    const res = createResponse();
    let nextCalled = false;
    await verifyApiKey(req, res, () => { nextCalled = true; });

    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.payload, { error: 'Invalid API Key' });
});

test('a disabled database key receives 401 even when it matches the environment value', async () => {
    process.env.EXTERNAL_API_KEY = 'disabled-database-key';
    const disabled = { id: 4, accountId: 1, keyHash: hashApiKey('disabled-database-key'), isActive: false };
    ExternalApiKey.findOne = async ({ where }) => (
        where.isActive === true && disabled.isActive === true && disabled.keyHash === where.keyHash
            ? disabled
            : null
    );
    ExternalApiLog.create = async () => ({});

    const req = createRequest('disabled-database-key');
    const res = createResponse();
    let nextCalled = false;
    await verifyApiKey(req, res, () => { nextCalled = true; });

    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.payload, { error: 'Invalid API Key' });
});
