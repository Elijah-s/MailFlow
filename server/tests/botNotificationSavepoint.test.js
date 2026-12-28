const test = require('node:test');
const assert = require('node:assert/strict');

const { runNotificationSavepoint } = require('../services/botNotification/savepoint');

function makeSavepoint(overrides = {}) {
    return {
        commit: async () => {},
        rollback: async () => {},
        ...overrides,
    };
}

test('notification operation failure rolls back only the savepoint and returns fail-open status', async () => {
    const calls = [];
    const savepoint = makeSavepoint({
        rollback: async () => calls.push('rollback'),
    });
    const logs = [];
    const operationError = Object.assign(new Error('sensitive database detail'), {
        code: 'BOT_NOTIFICATION_EVENT_WRITE_FAILED',
    });

    const result = await runNotificationSavepoint({
        transaction: { id: 'parent' },
        operation: 'imap_ingress',
        emailId: 17,
        accountId: 3,
        sequelize: {
            transaction: async options => {
                assert.equal(options.transaction.id, 'parent');
                calls.push('begin');
                return savepoint;
            },
        },
        logger: { error: (...args) => logs.push(args) },
        callback: async () => {
            calls.push('operation');
            throw operationError;
        },
    });

    assert.deepEqual(calls, ['begin', 'operation', 'rollback']);
    assert.deepEqual(result, {
        status: 'persistence_failed',
        errorCode: 'BOT_NOTIFICATION_EVENT_WRITE_FAILED',
    });
    assert.equal(logs.length, 1);
    assert.deepEqual(logs[0][1], {
        operation: 'imap_ingress',
        emailId: 17,
        accountId: 3,
        errorCode: 'BOT_NOTIFICATION_EVENT_WRITE_FAILED',
    });
    assert.equal(JSON.stringify(logs).includes(operationError.message), false);
});

test('database driver codes are normalized before logging or returning', async () => {
    const logs = [];
    const result = await runNotificationSavepoint({
        transaction: { id: 'parent' },
        operation: 'imap_ingress',
        sequelize: { transaction: async () => makeSavepoint() },
        logger: { error: (...args) => logs.push(args) },
        callback: async () => {
            throw Object.assign(new Error('column detail'), { code: '23502' });
        },
    });

    assert.equal(result.errorCode, 'BOT_NOTIFICATION_PERSISTENCE_FAILED');
    assert.equal(logs[0][1].errorCode, 'BOT_NOTIFICATION_PERSISTENCE_FAILED');
});

test('savepoint rollback failure propagates instead of pretending core transaction is usable', async () => {
    const operationError = new Error('notification write failed');
    const rollbackError = new Error('savepoint rollback failed');

    await assert.rejects(
        runNotificationSavepoint({
            transaction: { id: 'parent' },
            operation: 'spam_restore',
            sequelize: {
                transaction: async () => makeSavepoint({
                    rollback: async () => {
                        throw rollbackError;
                    },
                }),
            },
            callback: async () => {
                throw operationError;
            },
        }),
        error => error === rollbackError && error.cause === operationError,
    );
});

test('savepoint creation and release failures propagate', async () => {
    const beginError = new Error('cannot create savepoint');
    await assert.rejects(
        runNotificationSavepoint({
            transaction: { id: 'parent' },
            operation: 'imap_ingress',
            sequelize: { transaction: async () => { throw beginError; } },
            callback: async () => {},
        }),
        error => error === beginError,
    );

    const commitError = new Error('cannot release savepoint');
    let rolledBack = false;
    await assert.rejects(
        runNotificationSavepoint({
            transaction: { id: 'parent' },
            operation: 'imap_ingress',
            sequelize: {
                transaction: async () => makeSavepoint({
                    commit: async () => { throw commitError; },
                    rollback: async () => { rolledBack = true; },
                }),
            },
            callback: async () => ({ status: 'created' }),
        }),
        error => error === commitError,
    );
    assert.equal(rolledBack, false);
});

test('successful notification operation releases savepoint and returns its result', async () => {
    const calls = [];
    const expected = { status: 'created' };
    const result = await runNotificationSavepoint({
        transaction: { id: 'parent' },
        operation: 'imap_ingress',
        sequelize: {
            transaction: async () => makeSavepoint({
                commit: async () => calls.push('commit'),
                rollback: async () => calls.push('rollback'),
            }),
        },
        callback: async () => {
            calls.push('operation');
            return expected;
        },
    });

    assert.equal(result, expected);
    assert.deepEqual(calls, ['operation', 'commit']);
});
