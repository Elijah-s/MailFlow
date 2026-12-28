const test = require('node:test');
const assert = require('node:assert/strict');

const aiRoutes = require('../routes/ai');

test('AI fetchWithTimeout rejects unsafe provider endpoints before fetch', async () => {
    const originalFetch = global.fetch;
    let called = false;
    global.fetch = async () => {
        called = true;
        return { ok: true };
    };

    try {
        await assert.rejects(
            () => aiRoutes.fetchWithTimeout('https://127.0.0.1/v1/chat/completions', {}, 1000),
            /Target IP is not allowed/,
        );
        assert.equal(called, false);
    } finally {
        global.fetch = originalFetch;
    }
});
