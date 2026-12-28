const test = require('node:test');
const assert = require('node:assert/strict');

const {
    DEFAULT_ANALYSIS_MESSAGE_TEMPLATE,
    DEFAULT_MESSAGE_TEMPLATE,
} = require('../services/botNotification/messageTemplate');
const {
    nextWindow,
    normalizeRobotPayload,
    parseConfigVersion,
    parseRobotId,
} = require('../services/botNotification/robotContract');

function validPayload(overrides = {}) {
    return {
        name: '  运营通知  ',
        note: '',
        scope: { mode: 'selected', accountIds: [] },
        message: { bodyTemplate: DEFAULT_MESSAGE_TEMPLATE },
        analysis: {
            enabled: false,
            threshold: 15,
            primary: { providerId: null, model: null },
            fallback: { providerId: null, model: null },
            messageTemplate: DEFAULT_ANALYSIS_MESSAGE_TEMPLATE,
        },
        ...overrides,
    };
}

test('robot contract computes the next complete UTC hour even at an exact boundary', () => {
    assert.equal(nextWindow(new Date('2026-09-07T10:30:00.000Z')).toISOString(), '2026-09-07T11:00:00.000Z');
    assert.equal(nextWindow(new Date('2026-09-07T11:00:00.000Z')).toISOString(), '2026-09-07T12:00:00.000Z');
});

test('base notification mode is strict, defaults on for creation and changes the idempotency hash only for opt-out', () => {
    const normal = normalizeRobotPayload(validPayload(), { creating: true });
    assert.equal(normal.baseEnabled, true);
    assert.equal(normalizeRobotPayload(validPayload({ enabled: false })).baseEnabled, undefined);
    const explicit = normalizeRobotPayload(validPayload({ baseEnabled: true }), { creating: true });
    assert.equal(normal.requestHash, explicit.requestHash);
    const independent = normalizeRobotPayload(validPayload({ baseEnabled: false }), { creating: true });
    assert.equal(independent.baseEnabled, false);
    assert.notEqual(normal.requestHash, independent.requestHash);
    for (const baseEnabled of [null, 'false', 0]) {
        assert.throws(() => normalizeRobotPayload(validPayload({ baseEnabled }), { creating: true }), /CONFIG_INVALID/);
    }
});

test('robot contract parses IDs and BIGINT versions without Number coercion', () => {
    assert.equal(parseRobotId('9007199254740993'), '9007199254740993');
    assert.equal(parseConfigVersion('0'), '0');
    assert.equal(parseConfigVersion('9007199254740993'), '9007199254740993');

    for (const value of [0, '0', '-1', '01', 1, '1.2', '9223372036854775808']) {
        assert.throws(() => parseRobotId(value), error => error.code === 'ROBOT_NOT_FOUND');
    }
    for (const value of [-1, '01', 1, '1.2', '9223372036854775808']) {
        assert.throws(() => parseConfigVersion(value), error => error.code === 'BOT_NOTIFICATION_CONFIG_VERSION_INVALID');
    }
});

test('robot payload normalization allows a disabled draft without credentials or selected accounts', () => {
    const normalized = normalizeRobotPayload(validPayload(), { creating: true });

    assert.equal(normalized.name, '运营通知');
    assert.equal(normalized.note, null);
    assert.equal(normalized.enabled, false);
    assert.deepEqual(normalized.scope, { mode: 'selected', accountIds: [] });
    assert.equal(normalized.credentials.webhookUrl, null);
    assert.equal(normalized.credentials.signingSecret, null);
    assert.match(normalized.requestHash, /^[0-9a-f]{64}$/);
});

test('robot payload normalization rejects hidden fields, implicit types, null credentials and enabled invalid scope', () => {
    assert.throws(
        () => normalizeRobotPayload(validPayload({ credentialState: 'configured' }), { creating: true }),
        error => error.code === 'BOT_NOTIFICATION_CONFIG_INVALID',
    );
    assert.throws(
        () => normalizeRobotPayload(validPayload({ webhookUrl: null }), { creating: true }),
        error => error.code === 'BOT_NOTIFICATION_CONFIG_INVALID',
    );
    assert.throws(
        () => normalizeRobotPayload(validPayload({ analysis: { ...validPayload().analysis, threshold: '15' } }), { creating: true }),
        error => error.code === 'BOT_NOTIFICATION_ANALYSIS_THRESHOLD_INVALID',
    );
    assert.throws(
        () => normalizeRobotPayload(validPayload({ enabled: true }), { creating: true }),
        error => error.code === 'ROBOT_SCOPE_INVALID',
    );
});

test('robot create request hash includes credential digests but never depends on object key order', () => {
    const payload = validPayload({
        webhookUrl: 'https://hooks.example.com/webhook/token1234',
        signingSecret: 'secret-one',
    });
    const reordered = {
        analysis: payload.analysis,
        message: payload.message,
        signingSecret: 'secret-one',
        webhookUrl: 'https://hooks.example.com/webhook/token1234',
        scope: payload.scope,
        note: payload.note,
        name: payload.name,
    };
    const changedSecret = validPayload({
        webhookUrl: 'https://hooks.example.com/webhook/token1234',
        signingSecret: 'secret-two',
    });

    assert.equal(
        normalizeRobotPayload(payload, { creating: true }).requestHash,
        normalizeRobotPayload(reordered, { creating: true }).requestHash,
    );
    assert.notEqual(
        normalizeRobotPayload(payload, { creating: true }).requestHash,
        normalizeRobotPayload(changedSecret, { creating: true }).requestHash,
    );
});
