const test = require('node:test');
const assert = require('node:assert/strict');

const {
    listDeliveries,
    serializeDelivery,
} = require('../services/botNotification/deliveryQueryService');

test('serializeDelivery returns the v2 redacted delivery contract with string IDs', () => {
    const value = serializeDelivery({
        id: 9007199254740993n,
        batchId: 44,
        robotId: 101,
        robotName: '运营通知',
        groupNote: '运营群',
        batch: {
            accountId: 11,
            businessLine: 'GAMMA',
            windowStartedAt: new Date('2026-09-07T09:00:00.000Z'),
            windowClosedAt: new Date('2026-09-07T10:00:00.000Z'),
        },
        messageType: 'analysis',
        status: 'sent',
        attempts: 1,
        maxAttempts: 5,
        nextRunAt: null,
        createdAt: new Date('2026-09-07T10:01:00.000Z'),
        updatedAt: new Date('2026-09-07T10:02:00.000Z'),
        sentAt: new Date('2026-09-07T10:02:00.000Z'),
        lastHttpStatus: 200,
        lastProviderCode: 200,
        lastErrorCode: null,
        lastProviderInfo: 'ok https://hooks.example.com/webhook/token1234 secret=raw',
        analysisJob: {
            id: 77,
            status: 'succeeded',
            progressPhase: 'reduce',
            nextWorkIndex: 2,
            sourceEmailCount: 17,
            analyzedEmailCount: 17,
            modelUsed: 'model-a',
            providerUsed: 'provider-a',
            progressUpdatedAt: new Date('2026-09-07T10:01:30.000Z'),
            lastErrorCode: null,
        },
        messageText: 'must not be returned',
        webhookUrlEncrypted: 'must not be returned',
    });

    assert.equal(value.id, '9007199254740993');
    assert.equal(value.batchId, '44');
    assert.equal(value.robotId, '101');
    assert.equal(value.accountId, 11);
    assert.equal(value.businessLine, 'GAMMA');
    assert.equal(value.messageType, 'analysis');
    assert.equal(value.status, 'sent');
    assert.equal(value.attempts, 1);
    assert.equal(value.maxAttempts, 5);
    assert.equal(value.analysis.id, '77');
    assert.equal(value.lastProviderInfo.includes('token1234'), false);
    assert.equal(JSON.stringify(value).includes('must not be returned'), false);
});

test('serializeDelivery rejects missing required delivery snapshot fields instead of returning nulls', () => {
    assert.throws(
        () => serializeDelivery({
            id: 1,
            batchId: 2,
            robotId: 3,
            robotName: '运营通知',
            messageType: 'base',
            status: 'queued',
            attempts: 0,
            maxAttempts: 5,
            createdAt: new Date('2026-09-07T10:00:00.000Z'),
            updatedAt: new Date('2026-09-07T10:00:00.000Z'),
        }),
        error => error.code === 'BOT_NOTIFICATION_DATA_INTEGRITY_INVALID'
            && error.field === 'delivery.accountId',
    );
});

test('listDeliveries applies strict filters, date limit and keyset cursor without raw SQL', async () => {
    const findOptions = [];
    const countOptions = [];
    const models = {
        BotNotificationDelivery: {
            findAll: async (options) => {
                findOptions.push(options);
                return [{
                    id: 10,
                    batchId: 20,
                    robotId: 101,
                    robotName: '运营通知',
                    batch: {
                        accountId: 11,
                        businessLine: 'GAMMA',
                        windowStartedAt: new Date('2026-09-07T09:00:00.000Z'),
                        windowClosedAt: new Date('2026-09-07T10:00:00.000Z'),
                    },
                    messageType: 'base',
                    status: 'queued',
                    attempts: 0,
                    maxAttempts: 5,
                    createdAt: new Date('2026-09-07T10:00:00.000Z'),
                    updatedAt: new Date('2026-09-07T10:00:00.000Z'),
                }];
            },
            count: async (options) => {
                countOptions.push(options);
                return 1;
            },
        },
        BotNotificationBatch: {},
    };

    const result = await listDeliveries({
        robotId: '101',
        accountId: '11',
        type: 'base',
        status: 'queued',
        from: '2026-09-01T00:00:00.000Z',
        to: '2026-09-30T00:00:00.000Z',
        limit: '1',
    }, { models, now: () => new Date('2026-09-07T12:00:00.000Z') });

    assert.deepEqual(result, {
        items: [serializeDelivery({
            id: 10,
            batchId: 20,
            robotId: 101,
            robotName: '运营通知',
            batch: {
                accountId: 11,
                businessLine: 'GAMMA',
                windowStartedAt: new Date('2026-09-07T09:00:00.000Z'),
                windowClosedAt: new Date('2026-09-07T10:00:00.000Z'),
            },
            messageType: 'base',
            status: 'queued',
            attempts: 0,
            maxAttempts: 5,
            createdAt: new Date('2026-09-07T10:00:00.000Z'),
            updatedAt: new Date('2026-09-07T10:00:00.000Z'),
        })],
        nextCursor: null,
        total: 1,
    });
    assert.equal(findOptions[0].limit, 2);
    assert.equal(findOptions[0].where.robotId, '101');
    assert.equal(Object.hasOwn(findOptions[0].where, 'accountId'), false);
    assert.equal(Object.hasOwn(findOptions[0].where, 'windowStartedAt'), false);
    assert.equal(findOptions[0].where.messageType, 'base');
    assert.equal(findOptions[0].where.status, 'queued');
    const batchInclude = findOptions[0].include.find(item => item.as === 'batch');
    assert.equal(batchInclude.required, true);
    assert.equal(batchInclude.where.accountId, 11);
    assert.equal(batchInclude.where.windowStartedAt, countOptions[0].include.find(item => item.as === 'batch').where.windowStartedAt);
    assert.equal(Object.hasOwn(findOptions[0], 'query'), false);
});

test('listDeliveries rejects invalid ids, statuses and ranges wider than 31 days', async () => {
    await assert.rejects(
        () => listDeliveries({ robotId: '01' }, { models: {} }),
        error => error.code === 'ROBOT_NOT_FOUND',
    );
    await assert.rejects(
        () => listDeliveries({ status: 'sent;drop' }, { models: {} }),
        error => error.code === 'BOT_NOTIFICATION_DELIVERY_QUERY_INVALID',
    );
    await assert.rejects(
        () => listDeliveries({ from: '2026-09-01T00:00:00.000Z', to: '2026-10-03T00:00:00.000Z' }, { models: {} }),
        error => error.code === 'BOT_NOTIFICATION_DELIVERY_QUERY_INVALID',
    );
});
