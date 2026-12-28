const { afterEach, test } = require('node:test');
const assert = require('node:assert/strict');

const disputeService = require('../services/disputeService');

const ORIGINAL_ENV = { ...process.env };
const originalFetch = global.fetch;

function resetDisputeEnv() {
    for (const key of Object.keys(process.env)) {
        if (key.startsWith('DISPUTE_API_')) {
            delete process.env[key];
        }
    }
    Object.assign(process.env, ORIGINAL_ENV);
}

afterEach(() => {
    resetDisputeEnv();
    global.fetch = originalFetch;
});

test('account without dispute API env skips external fetch cleanly', async () => {
    delete process.env.DISPUTE_API_URL;
    delete process.env.DISPUTE_API_KEY;
    delete process.env.DISPUTE_API_URL_STORE_B;
    delete process.env.DISPUTE_API_KEY_STORE_B;

    let fetchCalled = false;
    global.fetch = async () => {
        fetchCalled = true;
        throw new Error('fetch should not be called');
    };

    const result = await disputeService.checkDispute('customer@example.com', {
        account: { id: 2, externalCode: 'STORE_B' },
    });

    assert.equal(fetchCalled, false);
    assert.equal(result.hasDispute, false);
    assert.equal(result.error, 'API_NOT_CONFIGURED');
    assert.deepEqual(result.disputeConfig, {
        accountId: 2,
        accountExternalCode: 'STORE_B',
        configScope: 'missing',
        configured: false,
    });
});

test('account falls back to default global dispute config when configured', async () => {
    process.env.DISPUTE_API_URL = 'https://dispute.example.test/check';
    process.env.DISPUTE_API_KEY = 'default-secret';

    const calls = [];
    global.fetch = async (url, options) => {
        calls.push({ url, options });
        return {
            ok: true,
            json: async () => ({ status: 'success', orders: [] }),
        };
    };

    const result = await disputeService.checkDispute('customer@example.com', {
        account: { id: 1, externalCode: 'SUPPORT' },
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://dispute.example.test/check?email=customer%40example.com');
    assert.equal(calls[0].options.headers.Authorization, 'default-secret');
    assert.equal(result.hasDispute, false);
    assert.deepEqual(result.disputeConfig, {
        accountId: 1,
        accountExternalCode: 'SUPPORT',
        configScope: 'default',
        configured: true,
    });
});

test('per-account dispute config uses externalCode env template over default', async () => {
    process.env.DISPUTE_API_URL = 'https://default.example.test/dispute';
    process.env.DISPUTE_API_KEY = 'default-secret';
    process.env.DISPUTE_API_URL_STORE_B = 'https://store-b.example.test/dispute';
    process.env.DISPUTE_API_KEY_STORE_B = 'store-b-secret';

    const calls = [];
    global.fetch = async (url, options) => {
        calls.push({ url, options });
        return {
            ok: true,
            json: async () => ({
                status: 'success',
                orders: [{ created_at: '2026-07-08T00:00:00.000Z', amount: '$9.99 USD' }],
            }),
        };
    };

    const result = await disputeService.checkDispute('customer@example.com', {
        account: { id: 2, externalCode: 'STORE_B' },
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://store-b.example.test/dispute?email=customer%40example.com');
    assert.equal(calls[0].options.headers.Authorization, 'store-b-secret');
    assert.equal(result.hasDispute, true);
    assert.equal(result.totalAmount, '$9.99 USD');
    assert.deepEqual(result.disputeConfig, {
        accountId: 2,
        accountExternalCode: 'STORE_B',
        configScope: 'account',
        configured: true,
    });
});

test('removed account dispute checks return ACCOUNT_REMOVED before external fetch', async () => {
    process.env.DISPUTE_API_URL_SUPPORT = 'https://support.example.test/dispute';
    process.env.DISPUTE_API_KEY_SUPPORT = 'support-secret';

    let fetchCalled = false;
    global.fetch = async () => {
        fetchCalled = true;
        throw new Error('fetch should not be called for removed accounts');
    };

    await assert.rejects(
        () => disputeService.checkDispute('customer@example.com', {
            account: {
                id: 1,
                externalCode: 'SUPPORT',
                removedAt: new Date('2026-07-25T00:00:00Z'),
            },
        }),
        error => error.code === 'ACCOUNT_REMOVED',
    );
    assert.equal(fetchCalled, false);
});

test('queueDisputeCheck silently skips an unconfigured mailbox', () => {
    const before = disputeService.getQueueStatus().queueLength;
    const queued = disputeService.queueDisputeCheck(999, 'customer@example.com', {
        account: { id: 6, externalCode: 'UNCONFIGURED' },
    });

    assert.equal(queued, false);
    assert.equal(disputeService.getQueueStatus().queueLength, before);
});
