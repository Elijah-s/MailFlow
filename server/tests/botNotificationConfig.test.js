const test = require('node:test');
const assert = require('node:assert/strict');

const configService = require('../services/botNotification/configService');
const {
    DEFAULT_ANALYSIS_MESSAGE_TEMPLATE,
    DEFAULT_MESSAGE_TEMPLATE,
} = require('../services/botNotification/messageTemplate');

const {
    getSettings,
    previewNotification,
    sanitizeConfigInfo,
    updateSettings,
} = configService;

function configRow(values = {}) {
    return {
        enabled: false,
        configVersion: '0',
        activationEpoch: '0',
        eligibleFromWindow: new Date('2026-09-07T09:00:00.000Z'),
        dispatchVersion: 2,
        async update(next) {
            Object.assign(this, next);
            return this;
        },
        ...values,
    };
}

test('v2 global settings serialize dispatch policy and server-owned template metadata', async () => {
    const value = await getSettings({
        models: {
            BotNotificationConfig: {
                findByPk: async () => configRow({
                    enabled: true,
                    configVersion: 7n,
                    activationEpoch: 3n,
                    eligibleFromWindow: new Date('2026-09-07T11:00:00.000Z'),
                }),
            },
        },
    });

    assert.equal(value.enabled, true);
    assert.equal(value.configVersion, '7');
    assert.equal(value.activationEpoch, '3');
    assert.equal(value.eligibleFromWindow, '2026-09-07T11:00:00.000Z');
    assert.equal(value.dispatchVersion, 2);
    assert.deepEqual(value.deliveryPolicy, {
        schedule: 'hourly',
        timezone: 'Asia/Shanghai',
        splitBy: 'business_line',
        historicalIncluded: false,
        retryMode: 'bounded',
    });
    assert.equal(value.templates.base.defaultTemplate, DEFAULT_MESSAGE_TEMPLATE);
    assert.equal(value.templates.analysis.defaultTemplate, DEFAULT_ANALYSIS_MESSAGE_TEMPLATE);
    assert.ok(Array.isArray(value.templates.base.variables));
    assert.ok(Number.isSafeInteger(value.templates.analysis.limits.templateCharacters));
});

test('v2 global settings update uses global exclusive gate, optimistic version, cancellation and required audit', async () => {
    const calls = [];
    const audits = [];
    const eventUpdates = [];
    const now = new Date('2026-09-07T10:30:00.000Z');
    const transaction = { id: 'tx', LOCK: { UPDATE: 'UPDATE' } };
    const config = configRow({
        enabled: true,
        configVersion: '4',
        activationEpoch: '2',
    });

    const result = await updateSettings({
        expectedConfigVersion: '4',
        enabled: false,
        userId: 9,
        requestId: 'req-settings',
        lockTimeoutMs: 5,
    }, {
        models: {
            BotNotificationConfig: {
                findByPk: async (id, options) => {
                    calls.push(['config.findByPk', id, options.lock]);
                    return config;
                },
            },
            AuditLog: {
                create: async (row, options) => {
                    audits.push({ row, options });
                    return row;
                },
            },
            BotNotificationEvent: {
                update: async (values, options) => {
                    eventUpdates.push({ values, options });
                    return [2];
                },
            },
        },
        sequelize: { transaction: async callback => callback(transaction) },
        acquireGate: async (options) => {
            calls.push(['gate.acquire', options]);
            return { acquired: true, release: async () => calls.push(['gate.release']) };
        },
        cancellationService: {
            cancelDeliveries: async (input) => {
                calls.push(['cancelDeliveries', input]);
                return { cancelledDeliveryCount: 5 };
            },
        },
        now: () => now,
    });

    assert.equal(result.enabled, false);
    assert.equal(result.configVersion, '5');
    assert.equal(result.activationEpoch, '2');
    assert.deepEqual(calls[0], ['gate.acquire', { globalExclusive: true, waitMs: 5 }]);
    assert.equal(eventUpdates.length, 1);
    assert.deepEqual(eventUpdates[0].values, {
        status: 'cancelled',
        cancelReason: 'global_disabled',
        updatedAt: now,
    });
    assert.deepEqual(eventUpdates[0].options.where, { status: 'pending' });
    assert.equal(eventUpdates[0].options.transaction, transaction);
    assert.equal(calls.some(call => call[0] === 'cancelDeliveries' && call[1].reason === 'global_disabled'), true);
    assert.equal(audits.length, 1);
    assert.equal(audits[0].options.transaction, transaction);
    assert.equal(audits[0].row.action, 'bot_notification.settings.update');
    assert.equal(audits[0].row.details.cancelledDeliveryCount, 5);
    assert.equal(audits[0].row.details.cancelledEventCount, 2);
    assert.equal(calls.at(-1)[0], 'gate.release');
});

test('v2 global settings update uses database clock over app clock on Postgres', async () => {
    const appNow = new Date('2026-09-07T10:30:00.000Z');
    const dbNow = new Date('2026-09-07T09:30:00.000Z');
    const transaction = { id: 'tx', LOCK: { UPDATE: 'UPDATE' } };
    const config = configRow({
        enabled: false,
        configVersion: '1',
        activationEpoch: '0',
    });
    const queries = [];

    const result = await updateSettings({
        expectedConfigVersion: '1',
        enabled: true,
    }, {
        models: {
            BotNotificationConfig: { findByPk: async () => config },
            AuditLog: { create: async row => row },
        },
        sequelize: {
            getDialect: () => 'postgres',
            query: async (sql, options) => {
                queries.push({ sql, options });
                return [[{ now: dbNow }]];
            },
            transaction: async callback => callback(transaction),
        },
        acquireGate: async () => ({ acquired: true, release: async () => {} }),
        activationGuard: async () => {},
        now: () => appNow,
    });

    assert.equal(queries[0].sql, 'SELECT clock_timestamp() AS "now"');
    assert.equal(queries[0].options.transaction, transaction);
    assert.equal(config.updatedAt, dbNow);
    assert.equal(result.eligibleFromWindow, '2026-09-07T10:00:00.000Z');
});

test('v2 global settings update strips server metadata but rejects unknown client fields', async () => {
    const config = configRow({ configVersion: '1', activationEpoch: '0' });
    const transaction = { LOCK: { UPDATE: 'UPDATE' } };
    const models = {
        BotNotificationConfig: { findByPk: async () => config },
        AuditLog: { create: async row => row },
    };
    const deps = {
        models,
        sequelize: { transaction: async callback => callback(transaction) },
        acquireGate: async () => ({ acquired: true, release: async () => {} }),
        activationGuard: async () => {},
        now: () => new Date('2026-09-07T10:30:00.000Z'),
    };

    const result = await updateSettings({
        expectedConfigVersion: '1',
        enabled: true,
        userId: 9,
        requestId: 'server-req',
        lockTimeoutMs: 1,
    }, deps);

    assert.equal(result.enabled, true);
    assert.equal(result.activationEpoch, '1');
    assert.equal(result.eligibleFromWindow, '2026-09-07T11:00:00.000Z');

    await assert.rejects(
        () => updateSettings({ expectedConfigVersion: '2', enabled: false, legacyWebhookUrl: 'x' }, deps),
        error => error.code === 'BOT_NOTIFICATION_CONFIG_INVALID',
    );
});

test('v2 global settings update fails when audit persistence is unavailable', async () => {
    await assert.rejects(
        () => updateSettings({ expectedConfigVersion: '1', enabled: false }, {
            models: {
                BotNotificationConfig: { findByPk: async () => configRow({ configVersion: '1' }) },
            },
            sequelize: { transaction: async callback => callback({ LOCK: { UPDATE: 'UPDATE' } }) },
            acquireGate: async () => ({ acquired: true, release: async () => {} }),
        }),
        error => error.code === 'BOT_NOTIFICATION_AUDIT_UNAVAILABLE',
    );
});

test('previewNotification returns renderer output and sanitizeConfigInfo redacts provider details', () => {
    const preview = previewNotification({ kind: 'base', template: DEFAULT_MESSAGE_TEMPLATE });

    assert.equal(typeof preview.text, 'string');
    assert.equal(preview.characterCount, Array.from(preview.text).length);
    assert.equal(
        sanitizeConfigInfo('token=abc user@example.com https://hooks.example.com/webhook/raw'),
        'token=[redacted] [email redacted] [webhook-url-redacted]',
    );
    assert.throws(
        () => previewNotification({ kind: 'legacy', template: DEFAULT_MESSAGE_TEMPLATE }),
        error => error.code === 'BOT_NOTIFICATION_TEMPLATE_KIND_INVALID',
    );
});

test('configService exposes only v2 settings, preview and redaction helpers', () => {
    assert.deepEqual(Object.keys(configService).sort(), [
        'getSettings',
        'previewNotification',
        'sanitizeConfigInfo',
        'updateSettings',
    ]);
});
