const test = require('node:test');
const assert = require('node:assert/strict');

const eventService = require('../services/botNotification/eventService');
const { sequelize } = require('../models');

function buildDeps(overrides = {}) {
    const state = {
        fact: {
            emailId: 10,
            accountId: 1,
            source: 'idle',
            windowKind: 'live_seq_tail',
            notificationEligibility: 'live_new',
        },
        config: {
            id: 1,
            enabled: true,
            activationEpoch: 7,
        },
        account: {
            id: 1,
            externalCode: 'GAMMA',
            isActive: true,
            removedAt: null,
        },
        events: [],
        lockCalls: [],
        now: new Date('2026-09-01T08:00:31.000Z'),
        ...overrides,
    };

    const deps = {
        sequelize: {
            getDialect: () => 'postgres',
            getQueryInterface: () => sequelize.getQueryInterface(),
            query: async (sql, options) => {
                if (!sql.includes('INSERT INTO')) return [[{ now: state.now }]];
                const fields = /INSERT INTO [^(]+\(([^)]+)\)/.exec(sql)[1]
                    .split(',').map(field => field.trim().replaceAll('"', ''));
                const row = Object.fromEntries(fields.map((field, index) => [field, options.bind[index]]));
                state.events.push(row);
                return [[{ id: state.events.length, ...row }]];
            },
        },
        models: {
            BotNotificationIngressFact: {
                findByPk: async () => state.fact,
                create: async (row) => row,
            },
            BotNotificationConfig: {
                findByPk: async () => state.config,
            },
            MailAccount: {
                findByPk: async () => state.account,
            },
        },
        windowBarrier: {
            acquireSharedWindowLock: async (input) => {
                state.lockCalls.push(input);
                return { acquired: true };
            },
        },
        logger: { warn() {}, error() {}, info() {} },
    };
    return { state, deps };
}

test('recordInboxEntry creates one pending event only for live_new facts under enabled epoch', async () => {
    const { state, deps } = buildDeps();
    const result = await eventService.recordInboxEntry({
        emailId: 10,
        accountId: 1,
        entryType: 'direct_inbox',
        transaction: { id: 'tx' },
    }, deps);

    assert.equal(result.status, 'created');
    assert.equal(state.lockCalls.length, 1);
    assert.equal(state.events.length, 1);
    assert.equal(state.events[0].businessLine, 'GAMMA');
    assert.equal(state.events[0].activationEpoch, 7);
    assert.equal(state.events[0].status, 'pending');
    assert.equal(state.events[0].occurredAt, state.now);
});

test('recordInboxEntry treats missing or historical ingress fact as non-notifiable', async () => {
    for (const fact of [null, { notificationEligibility: 'historical' }]) {
        const { state, deps } = buildDeps({ fact });
        const result = await eventService.recordInboxEntry({
            emailId: 10,
            accountId: 1,
            entryType: 'restored_from_spam',
            transaction: { id: 'tx' },
        }, deps);
        assert.equal(result.status, 'historical');
        assert.equal(state.events.length, 0);
        assert.equal(state.lockCalls.length, 0);
    }
});

test('recordInboxEntry does not create pending event while disabled', async () => {
    const { state, deps } = buildDeps({ config: { id: 1, enabled: false, activationEpoch: 3 } });
    const result = await eventService.recordInboxEntry({
        emailId: 10,
        accountId: 1,
        entryType: 'direct_inbox',
        transaction: { id: 'tx' },
    }, deps);

    assert.equal(result.status, 'disabled');
    assert.equal(state.events.length, 0);
});

test('recordInboxEntry records invalid business line as failed event without fallback name', async () => {
    const { state, deps } = buildDeps({ account: { id: 1, externalCode: 'Alpha App', isActive: true, removedAt: null } });
    const result = await eventService.recordInboxEntry({
        emailId: 10,
        accountId: 1,
        entryType: 'direct_inbox',
        transaction: { id: 'tx' },
    }, deps);

    assert.equal(result.status, 'invalid_business_line');
    assert.equal(state.events.length, 1);
    assert.equal(state.events[0].businessLine, null);
    assert.equal(state.events[0].status, 'failed');
    assert.equal(state.events[0].errorCode, 'INVALID_BUSINESS_LINE');
});
