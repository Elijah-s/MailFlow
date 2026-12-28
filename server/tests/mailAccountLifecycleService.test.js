const test = require('node:test');
const assert = require('node:assert/strict');

const {
    ACCOUNT_LIFECYCLE_CODES,
    MailAccountLifecycleError,
    assertMailAccountOperational,
    buildExistingAccountIdentityError,
    buildRestoreValues,
    getMailAccountSourceMutationLockName,
    normalizeMailAccountEmail,
    removeMailAccount,
    withMailAccountLifecycleMutation,
    withOperationalSourceMutation,
} = require('../services/mailAccountLifecycleService');

function deferred() {
    let resolve;
    const promise = new Promise(resolvePromise => {
        resolve = resolvePromise;
    });
    return { promise, resolve };
}

function makeExclusiveLockDb() {
    let owner = null;
    const waiters = [];
    return {
        getDialect: () => 'postgres',
        connectionManager: {
            async getConnection() {
                const connection = {
                    async query(sql) {
                        if (sql.includes('pg_advisory_unlock')) {
                            assert.equal(owner, connection);
                            owner = null;
                            const next = waiters.shift();
                            if (next) {
                                owner = next.connection;
                                next.resolve({ rows: [] });
                            }
                            return { rows: [{ unlocked: true }] };
                        }
                        if (sql.includes('pg_advisory_lock(')) {
                            if (!owner) {
                                owner = connection;
                                return { rows: [] };
                            }
                            return new Promise(resolve => {
                                waiters.push({ connection, resolve });
                            });
                        }
                        throw new Error(`Unexpected advisory lock SQL: ${sql}`);
                    },
                };
                return connection;
            },
            async releaseConnection() {},
            async destroyConnection() {},
        },
    };
}

test('normalizes mailbox identity and rejects removed accounts', () => {
    assert.equal(normalizeMailAccountEmail('  Support@Example.COM '), 'support@example.com');
    assert.equal(assertMailAccountOperational({ id: 1, removedAt: null }).id, 1);
    assert.throws(
        () => assertMailAccountOperational({ id: 2, removedAt: new Date() }),
        error => error instanceof MailAccountLifecycleError
            && error.code === ACCOUNT_LIFECYCLE_CODES.REMOVED,
    );
});

test('classifies normalized identity conflicts from the winning account state', () => {
    const connected = buildExistingAccountIdentityError({
        id: 7,
        email: 'live@example.com',
        removedAt: null,
    });
    assert.equal(connected.code, ACCOUNT_LIFECYCLE_CODES.ALREADY_EXISTS);
    assert.equal(connected.details, null);

    const removed = buildExistingAccountIdentityError({
        id: 8,
        email: 'removed@example.com',
        externalCode: 'REMOVED',
        removedAt: new Date(),
    });
    assert.equal(removed.code, ACCOUNT_LIFECYCLE_CODES.RESTORE_CONFIRMATION_REQUIRED);
    assert.deepEqual(removed.details, {
        account: {
            id: 8,
            email: 'removed@example.com',
            externalCode: 'REMOVED',
        },
    });
});

test('source mutation gate re-reads account state under the lifecycle lock', async () => {
    const calls = [];
    const account = { id: 7, removedAt: null };
    const result = await withOperationalSourceMutation(
        7,
        async freshAccount => {
            calls.push(['callback', freshAccount.id]);
            return 'sent';
        },
        {
            accountModel: {
                async findByPk(id) {
                    calls.push(['findByPk', id]);
                    return account;
                },
            },
            sequelizeInstance: { getDialect: () => 'sqlite' },
        },
    );

    assert.equal(getMailAccountSourceMutationLockName(7), 'mail-account-source-mutation:7');
    assert.equal(result, 'sent');
    assert.deepEqual(calls, [['findByPk', 7], ['callback', 7]]);
});

test('source mutation gate keeps long-lived locks off the business query pool', async () => {
    let businessPoolUsedForLock = false;
    let sourcePoolUsedForLock = false;
    const businessDb = {
        getDialect() {
            businessPoolUsedForLock = true;
            return 'sqlite';
        },
    };
    const sourceLockDb = {
        getDialect() {
            sourcePoolUsedForLock = true;
            return 'sqlite';
        },
    };

    const result = await withOperationalSourceMutation(
        7,
        async account => account.id,
        {
            accountModel: {
                findByPk: async () => ({ id: 7, removedAt: null }),
            },
            sequelizeInstance: businessDb,
            lockSequelizeInstance: sourceLockDb,
        },
    );

    assert.equal(result, 7);
    assert.equal(sourcePoolUsedForLock, true);
    assert.equal(businessPoolUsedForLock, false);
});

test('source mutation gate rejects removed accounts before invoking the callback', async () => {
    let callbackCalled = false;
    await assert.rejects(
        withOperationalSourceMutation(
            7,
            async () => {
                callbackCalled = true;
            },
            {
                accountModel: {
                    findByPk: async () => ({ id: 7, removedAt: new Date() }),
                },
                sequelizeInstance: { getDialect: () => 'sqlite' },
            },
        ),
        error => error.code === ACCOUNT_LIFECYCLE_CODES.REMOVED,
    );
    assert.equal(callbackCalled, false);
});

test('buildRestoreValues requires fresh credentials and preserves business identity', () => {
    assert.throws(
        () => buildRestoreValues({ email: 'a@example.com' }, { externalCode: 'A' }),
        /Missing required mail account fields/,
    );
    assert.throws(
        () => buildRestoreValues({
            email: 'a@example.com',
            imapHost: 'imap.example.com',
            smtpHost: 'smtp.example.com',
            username: 'a@example.com',
            password: 'secret',
            externalCode: 'OTHER',
        }, { externalCode: 'A' }),
        error => error.code === ACCOUNT_LIFECYCLE_CODES.EXTERNAL_CODE_MISMATCH,
    );

    const values = buildRestoreValues({
        email: ' A@Example.COM ',
        imapHost: ' imap.example.com ',
        smtpHost: ' smtp.example.com ',
        username: ' a@example.com ',
        password: 'secret',
        externalCode: 'a',
    }, { externalCode: 'A' });
    assert.equal(values.email, 'a@example.com');
    assert.equal(values.removedAt, null);
    assert.equal(values.isActive, true);
});

test('removeMailAccount tombstones and scrubs credentials without destroying history', async () => {
    const updates = [];
    const account = {
        id: 8,
        email: 'test@example.com',
        externalCode: 'TEST',
        removedAt: null,
        removedBy: null,
        async update(values, options) {
            updates.push({ values, options });
            Object.assign(this, values);
        },
    };
    const transaction = { LOCK: { UPDATE: 'UPDATE' } };
    const accountModel = {
        async findByPk(id, options) {
            assert.equal(id, 8);
            assert.equal(options.lock, 'UPDATE');
            return account;
        },
    };
    const sequelizeInstance = {
        async query(sql) { assert.match(sql, /pg_advisory_xact_lock\(7716, 1\)/); },
        async transaction(callback) {
            return callback(transaction);
        },
    };
    const removedAt = new Date('2026-07-25T00:00:00.000Z');

    const result = await removeMailAccount({
        accountId: 8,
        actorUserId: 3,
        accountModel,
        sequelizeInstance,
        now: () => removedAt,
    });

    assert.equal(result.alreadyRemoved, false);
    assert.equal(updates.length, 1);
    assert.deepEqual(updates[0].values, {
        isActive: false,
        imapHost: null,
        smtpHost: null,
        username: null,
        password: null,
        folders: null,
        removedAt,
        removedBy: 3,
    });
    assert.equal(typeof account.destroy, 'undefined');
});

test('removeMailAccount is idempotent and preserves the first removal audit', async () => {
    const firstRemovedAt = new Date('2026-07-24T00:00:00.000Z');
    const account = {
        id: 8,
        email: 'test@example.com',
        externalCode: 'TEST',
        removedAt: firstRemovedAt,
        removedBy: 2,
        async update(values) {
            Object.assign(this, values);
        },
    };
    const sequelizeInstance = {
        async query(sql) { assert.match(sql, /pg_advisory_xact_lock\(7716, 1\)/); },
        async transaction(callback) {
            return callback({ LOCK: { UPDATE: 'UPDATE' } });
        },
    };

    const result = await removeMailAccount({
        accountId: 8,
        actorUserId: 9,
        accountModel: { findByPk: async () => account },
        sequelizeInstance,
    });

    assert.equal(result.alreadyRemoved, true);
    assert.equal(account.removedAt, firstRemovedAt);
    assert.equal(account.removedBy, 2);
});

test('remove keeps the exclusive lifecycle lock through runtime invalidation before restore enters', async () => {
    const events = [];
    const invalidationStarted = deferred();
    const allowInvalidation = deferred();
    const lockDb = makeExclusiveLockDb();
    const account = {
        id: 8,
        email: 'test@example.com',
        externalCode: 'TEST',
        removedAt: null,
        removedBy: null,
        async update(values) {
            events.push('tombstone');
            Object.assign(this, values);
        },
    };
    const sequelizeInstance = {
        async query(sql) { assert.match(sql, /pg_advisory_xact_lock\(7716, 1\)/); },
        async transaction(callback) {
            const result = await callback({ LOCK: { UPDATE: 'UPDATE' } });
            events.push('commit');
            return result;
        },
    };

    const removal = removeMailAccount({
        accountId: account.id,
        accountModel: { findByPk: async () => account },
        sequelizeInstance,
        lockSequelizeInstance: lockDb,
        afterCommit: async () => {
            events.push('invalidate-start');
            invalidationStarted.resolve();
            await allowInvalidation.promise;
            events.push('invalidate-end');
        },
    });
    await invalidationStarted.promise;

    let restoreEntered = false;
    const restore = withMailAccountLifecycleMutation(
        account.id,
        async () => {
            restoreEntered = true;
            events.push('restore');
        },
        { sequelizeInstance, lockSequelizeInstance: lockDb },
    );
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(restoreEntered, false);

    allowInvalidation.resolve();
    await removal;
    await restore;

    assert.deepEqual(events, [
        'tombstone',
        'commit',
        'invalidate-start',
        'invalidate-end',
        'restore',
    ]);
});
