const test = require('node:test');
const assert = require('node:assert/strict');

const eventService = require('../services/botNotification/eventService');
const { sequelize } = require('../models');

test('recordIngressFact stores immutable source eligibility with required transaction', async () => {
    const rows = [];
    const result = await eventService.recordIngressFact({
        emailId: 10,
        accountId: 1,
        source: 'cron',
        windowKind: 'live_uid_tail',
        notificationEligibility: 'live_new',
        transaction: { id: 'tx' },
    }, {
        sequelize: {
            getQueryInterface: () => sequelize.getQueryInterface(),
            query: async (sql, options) => {
                rows.push({ sql, options });
                return [[{ emailId: 10 }]];
            },
        },
    });

    assert.equal(result.status, 'created');
    assert.match(rows[0].sql, /ON CONFLICT \("emailId"\) DO NOTHING/);
    assert.deepEqual(rows[0].options.bind.slice(0, 5), [10, 1, 'cron', 'live_uid_tail', 'live_new']);
    assert.equal(rows[0].options.transaction.id, 'tx');
});

test('recordIngressFact rejects unknown source/window/eligibility instead of defaulting live', async () => {
    await assert.rejects(() => eventService.recordIngressFact({
        emailId: 10,
        accountId: 1,
        source: 'surprise',
        windowKind: 'live_uid_tail',
        notificationEligibility: 'live_new',
        transaction: { id: 'tx' },
    }, { models: { BotNotificationIngressFact: { create: async () => ({}) } } }), /BOT_NOTIFICATION_INVALID_SOURCE/);

    await assert.rejects(() => eventService.recordIngressFact({
        emailId: 10,
        accountId: 1,
        source: 'cron',
        windowKind: 'surprise',
        notificationEligibility: 'live_new',
        transaction: { id: 'tx' },
    }, { models: { BotNotificationIngressFact: { create: async () => ({}) } } }), /BOT_NOTIFICATION_INVALID_WINDOW_KIND/);

    await assert.rejects(() => eventService.recordIngressFact({
        emailId: 10,
        accountId: 1,
        source: 'cron',
        windowKind: 'live_uid_tail',
        notificationEligibility: 'surprise',
        transaction: { id: 'tx' },
    }, { models: { BotNotificationIngressFact: { create: async () => ({}) } } }), /BOT_NOTIFICATION_INVALID_ELIGIBILITY/);
});
