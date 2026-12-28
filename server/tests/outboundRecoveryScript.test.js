const test = require('node:test');
const assert = require('node:assert/strict');

const {
    DEFAULT_STALE_AFTER_MS,
} = require('../services/outboundSendService');
const {
    parseArgs,
    runRecovery,
} = require('../scripts/recover-outbound-send-attempts');

test('stale recovery command defaults to read-only and accepts explicit apply', () => {
    assert.deepEqual(parseArgs([]), {
        apply: false,
        limit: 100,
        olderThanMs: DEFAULT_STALE_AFTER_MS,
    });
    assert.deepEqual(parseArgs(['--apply', '--limit=12', '--older-than-ms', '60000']), {
        apply: true,
        limit: 12,
        olderThanMs: 60000,
    });
    assert.throws(() => parseArgs(['--unknown']), /Unknown option/);
});

test('stale recovery runner passes exact sent-copy callbacks but never an SMTP callback', async () => {
    const calls = [];
    const result = await runRecovery({
        argv: ['--apply'],
        dependencies: { marker: 'test-dependencies' },
        recover: async options => {
            calls.push(options);
            return { dryRun: !options.apply, scanned: 0, reconciled: 0, markedUnknown: 0, skippedActive: 0 };
        },
        logger: { log: value => calls.push(value) },
    });

    assert.equal(result.dryRun, false);
    assert.equal(calls[0].apply, true);
    assert.equal(Object.hasOwn(calls[0], 'send'), false);
    assert.equal(typeof calls[0].findExistingOutgoing, 'function');
    assert.equal(typeof calls[0].finalizeSend, 'function');
});
