const test = require('node:test');
const assert = require('node:assert/strict');

const {
    normalizeProcessRole,
    shouldRunHttpServer,
    shouldRunBackgroundTasks,
} = require('../services/processRole');

test('PROCESS_ROLE defaults to all for backward-compatible production startup', () => {
    const original = process.env.PROCESS_ROLE;
    delete process.env.PROCESS_ROLE;
    try {
        assert.equal(normalizeProcessRole(), 'all');
        assert.equal(shouldRunHttpServer('all'), true);
        assert.equal(shouldRunBackgroundTasks('all'), true);
    } finally {
        if (original === undefined) {
            delete process.env.PROCESS_ROLE;
        } else {
            process.env.PROCESS_ROLE = original;
        }
    }
});

test('PROCESS_ROLE=web starts HTTP only', () => {
    assert.equal(normalizeProcessRole('WEB'), 'web');
    assert.equal(shouldRunHttpServer('web'), true);
    assert.equal(shouldRunBackgroundTasks('web'), false);
});

test('PROCESS_ROLE=worker skips public HTTP unless explicitly enabled', () => {
    assert.equal(shouldRunHttpServer('worker', { WORKER_HTTP_ENABLED: 'false' }), false);
    assert.equal(shouldRunHttpServer('worker', { WORKER_HTTP_ENABLED: 'true' }), true);
    assert.equal(shouldRunBackgroundTasks('worker'), true);
});

test('invalid PROCESS_ROLE fails startup loudly', () => {
    assert.throws(() => normalizeProcessRole('frontend'), /Invalid PROCESS_ROLE/);
});
