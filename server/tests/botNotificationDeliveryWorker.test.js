const test = require('node:test');
const assert = require('node:assert/strict');

const deliveryWorker = require('../services/botNotification/deliveryWorker');

test('delivery outcome plan retries only explicit retryable rejection and leaves unknown without auto retry', () => {
    const now = new Date('2026-09-07T09:00:00.000Z');
    assert.deepEqual(deliveryWorker._internal.deliveryRetryPlan({
        attempts: 1,
        maxAttempts: 5,
        outcome: 'retryable_rejection',
        errorCode: 'BOT_NOTIFICATION_PROVIDER_RATE_LIMITED',
        now,
    }), {
        status: 'retrying_delivery',
        sentAt: null,
        nextRunAt: new Date('2026-09-07T09:01:00.000Z'),
        lastErrorCode: 'BOT_NOTIFICATION_PROVIDER_RATE_LIMITED',
    });
    assert.deepEqual(deliveryWorker._internal.deliveryRetryPlan({
        attempts: 1,
        maxAttempts: 5,
        outcome: 'unknown',
        errorCode: 'BOT_NOTIFICATION_PROVIDER_UNKNOWN',
        now,
    }), {
        status: 'unknown',
        sentAt: null,
        nextRunAt: null,
        lastErrorCode: 'BOT_NOTIFICATION_PROVIDER_UNKNOWN',
    });
    assert.equal(deliveryWorker._internal.deliveryRetryPlan({
        attempts: 1,
        maxAttempts: 5,
        outcome: 'success',
        now,
    }).status, 'sent');
});

test('delivery worker uses per-robot gate plus send slot and continues after an unknown delivery', async () => {
    const gateCalls = [];
    const finalized = [];
    const candidates = [
        { id: 1, robotId: '1' },
        { id: 2, robotId: '2' },
    ];
    const claimed = [
        {
            delivery: { id: 1, robotId: '1', messageType: 'base', messageText: 'first', attempts: 1, maxAttempts: 5, leaseToken: 'lease-1' },
            credentials: { webhookUrl: 'url-1', signingSecret: 'secret-1' },
        },
        {
            delivery: { id: 2, robotId: '2', messageType: 'base', messageText: 'second', attempts: 1, maxAttempts: 5, leaseToken: 'lease-2' },
            credentials: { webhookUrl: 'url-2', signingSecret: 'secret-2' },
        },
    ];

    const results = await deliveryWorker.drainDeliveries({
        maxDeliveries: 2,
        peekDelivery: async () => candidates.shift() || null,
        claimDelivery: async () => claimed.shift() || null,
        acquireGate: async input => {
            gateCalls.push(input);
            return { acquired: true, signal: new AbortController().signal, release: async () => {} };
        },
        sendWebhook: async request => (
            request.text === 'first'
                ? { outcome: 'unknown', success: false, errorCode: 'BOT_NOTIFICATION_PROVIDER_UNKNOWN' }
                : { outcome: 'success', success: true, httpStatus: 200, providerCode: 200 }
        ),
        finalizeDelivery: async input => {
            finalized.push(input);
            return deliveryWorker._internal.deliveryRetryPlan({
                attempts: input.delivery.attempts,
                maxAttempts: input.delivery.maxAttempts,
                outcome: input.result.outcome,
                errorCode: input.result.errorCode,
                now: new Date('2026-09-07T09:00:00.000Z'),
            });
        },
    });

    assert.deepEqual(results.map(item => item.status), ['unknown', 'sent']);
    assert.deepEqual(gateCalls.map(call => [call.robotId, call.send]), [['1', true], ['2', true]]);
    assert.equal(finalized.length, 2);
    assert.equal(finalized[0].result.outcome, 'unknown');
    assert.equal(finalized[1].result.outcome, 'success');
});

test('processOneDelivery defaults the gate lock pool to the model notification lock pool', async () => {
    let gateInput;
    const lockPool = { name: 'notification-lock-pool' };

    const result = await deliveryWorker.processOneDelivery({
        models: { notificationLockSequelize: lockPool },
        peekDelivery: async () => ({ id: 1, robotId: '1' }),
        acquireGate: async input => {
            gateInput = input;
            return { acquired: true, signal: new AbortController().signal, release: async () => {} };
        },
        claimDelivery: async () => ({
            delivery: { id: 1, robotId: '1', messageText: 'hello', attempts: 1, maxAttempts: 5, leaseToken: 'lease-1' },
            credentials: { webhookUrl: 'url', signingSecret: 'secret' },
        }),
        sendWebhook: async () => ({ outcome: 'success', success: true, httpStatus: 200, providerCode: 200 }),
        finalizeDelivery: async () => ({ status: 'sent', sentAt: new Date('2026-09-07T09:00:00.000Z'), nextRunAt: null, lastErrorCode: null }),
    });

    assert.equal(result.status, 'sent');
    assert.equal(gateInput.lockSequelize, lockPool);
});

test('delivery worker acquires the per-robot send gate before taking a delivery lease and skips busy robots', async () => {
    const calls = [];
    const candidates = [
        { id: 10, robotId: '1' },
        { id: 11, robotId: '2' },
    ];

    const results = await deliveryWorker.drainDeliveries({
        localConcurrency: 1,
        maxDeliveries: 3,
        peekDelivery: async ({ skipRobotIds }) => {
            calls.push(`peek:${[...skipRobotIds].join(',')}`);
            return candidates.find(candidate => !skipRobotIds.has(String(candidate.robotId))) || null;
        },
        acquireGate: async ({ robotId }) => {
            calls.push(`gate:${robotId}`);
            if (robotId === '1') return { acquired: false, release: async () => {} };
            return { acquired: true, signal: new AbortController().signal, release: async () => { calls.push(`release:${robotId}`); } };
        },
        claimDelivery: async ({ deliveryId }) => {
            calls.push(`claim:${deliveryId}`);
            const index = candidates.findIndex(candidate => Number(candidate.id) === Number(deliveryId));
            if (index >= 0) candidates.splice(index, 1);
            return {
                delivery: { id: deliveryId, robotId: '2', messageText: 'ready', attempts: 1, maxAttempts: 5, leaseToken: 'lease-2' },
                credentials: { webhookUrl: 'url-2', signingSecret: 'secret-2' },
            };
        },
        sendWebhook: async () => ({ outcome: 'success', success: true, httpStatus: 200, providerCode: 200 }),
        finalizeDelivery: async () => ({ status: 'sent', sentAt: new Date('2026-09-07T09:00:00.000Z'), nextRunAt: null, lastErrorCode: null }),
    });

    assert.deepEqual(results.map(item => item.status), ['sender_busy', 'sent', 'idle']);
    assert.deepEqual(calls, [
        'peek:',
        'gate:1',
        'peek:1',
        'gate:2',
        'claim:11',
        'release:2',
        'peek:1',
    ]);
});

test('delivery drain runs a fixed local pool of at most four workers', async () => {
    let active = 0;
    let maxActive = 0;
    let processed = 0;

    const results = await deliveryWorker.drainDeliveries({
        maxDeliveries: 8,
        processDelivery: async () => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            await new Promise(resolve => setTimeout(resolve, 10));
            processed += 1;
            active -= 1;
            return { status: 'sent', deliveryId: processed };
        },
    });

    assert.equal(results.length, 8);
    assert.equal(maxActive, 4);
});

test('delivery worker singleton start accepts runtime deps instead of only captured factory deps', async () => {
    const seen = [];
    const worker = deliveryWorker.createDeliveryWorker({
        intervalMs: 1,
        deps: {
            marker: 'captured',
            reconcileDeliveries: async () => ({ checked: 0 }),
            drainDeliveries: async deps => {
                seen.push(deps.marker);
                return [];
            },
        },
    });

    worker.start({
        deps: {
            marker: 'runtime',
            reconcileDeliveries: async () => ({ checked: 0 }),
            drainDeliveries: async deps => {
                seen.push(deps.marker);
                return [];
            },
        },
    });
    for (let index = 0; index < 20 && seen.length === 0; index += 1) {
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    await worker.stop();

    assert.equal(seen[0], 'runtime');
});

test('processOneDelivery propagates programming errors instead of finalizing them as unknown', async () => {
    let finalized = false;
    let released = false;

    await assert.rejects(() => deliveryWorker.processOneDelivery({
        peekDelivery: async () => ({ id: 1, robotId: '1' }),
        acquireGate: async () => ({
            acquired: true,
            signal: new AbortController().signal,
            assertHeld: () => {},
            release: async () => { released = true; },
        }),
        claimDelivery: async () => ({
            delivery: { id: 1, robotId: '1', messageText: 'hello', attempts: 1, maxAttempts: 5, leaseToken: 'lease-1' },
            credentials: { webhookUrl: 'https://hooks.example.com/webhook/token1234', signingSecret: 'secret' },
        }),
        sendWebhook: async () => { throw new ReferenceError('definitelyMissingDeliveryWorkerSymbol'); },
        finalizeDelivery: async () => { finalized = true; },
    }), ReferenceError);

    assert.equal(finalized, false);
    assert.equal(released, true);
});

test('delivery drain waits for sibling local runners before surfacing a programming error', async () => {
    let calls = 0;
    let slowRunnerFinished = false;

    await assert.rejects(() => deliveryWorker.drainDeliveries({
        maxDeliveries: 2,
        processDelivery: async () => {
            calls += 1;
            if (calls === 1) throw new ReferenceError('programming bug');
            await new Promise(resolve => setTimeout(resolve, 10));
            slowRunnerFinished = true;
            return { status: 'sent' };
        },
    }), ReferenceError);

    assert.equal(slowRunnerFinished, true);
});

test('processOneDelivery uses the real webhook client success path with injected transport', async () => {
    let postedBody;
    let finalizedOutcome;

    const result = await deliveryWorker.processOneDelivery({
        now: () => new Date('2026-09-07T09:00:00.000Z'),
        peekDelivery: async () => ({ id: 1, robotId: '1' }),
        acquireGate: async () => ({
            acquired: true,
            signal: new AbortController().signal,
            assertHeld: () => {},
            release: async () => {},
        }),
        claimDelivery: async () => ({
            delivery: { id: 1, robotId: '1', messageText: 'hello from delivery', attempts: 1, maxAttempts: 5, leaseToken: 'lease-1' },
            credentials: { webhookUrl: 'https://hooks.example.com/webhook/token1234', signingSecret: 'secret' },
        }),
        transport: async request => {
            postedBody = JSON.parse(request.body);
            return { httpStatus: 200, bodyText: JSON.stringify({ code: 200, success: true, info: 'ok' }) };
        },
        finalizeDelivery: async ({ result: webhookResult }) => {
            finalizedOutcome = webhookResult.outcome;
            return { status: 'sent', sentAt: new Date('2026-09-07T09:00:00.000Z'), nextRunAt: null, lastErrorCode: null };
        },
    });

    assert.equal(result.status, 'sent');
    assert.equal(postedBody.msg_type, 'text');
    assert.equal(postedBody.content.text, 'hello from delivery');
    assert.equal(finalizedOutcome, 'success');
});

test('processOneDelivery records unknown instead of sent when the gate is lost after a success response', async () => {
    let assertCalls = 0;
    let finalizedOutcome;

    const result = await deliveryWorker.processOneDelivery({
        models: { notificationLockSequelize: { name: 'lock-pool' } },
        now: () => new Date('2026-09-07T09:00:00.000Z'),
        peekDelivery: async () => ({ id: 1, robotId: '1' }),
        acquireGate: async () => ({
            acquired: true,
            signal: new AbortController().signal,
            assertHeld: () => {
                assertCalls += 1;
                if (assertCalls > 1) {
                    const error = new Error('gate lost');
                    error.code = 'BOT_NOTIFICATION_GATE_LOST';
                    throw error;
                }
            },
            release: async () => {},
        }),
        claimDelivery: async () => ({
            delivery: { id: 1, robotId: '1', messageText: 'hello', attempts: 1, maxAttempts: 5, leaseToken: 'lease-1' },
            credentials: { webhookUrl: 'https://hooks.example.com/webhook/token1234', signingSecret: 'secret' },
        }),
        sendWebhook: async () => ({ outcome: 'success', success: true, httpStatus: 200, providerCode: 200 }),
        finalizeDelivery: async ({ delivery, result: webhookResult }) => {
            finalizedOutcome = webhookResult.outcome;
            return deliveryWorker._internal.deliveryRetryPlan({
                attempts: delivery.attempts,
                maxAttempts: delivery.maxAttempts,
                outcome: webhookResult.outcome,
                errorCode: webhookResult.errorCode,
                now: new Date('2026-09-07T09:00:00.000Z'),
            });
        },
    });

    assert.equal(assertCalls, 2);
    assert.equal(finalizedOutcome, 'unknown');
    assert.equal(result.status, 'unknown');
});

test('peekNextDelivery orders due robots by last dispatch NULLS FIRST before earliest due delivery', async () => {
    let findOptions;
    const models = {
        BotNotificationRobot: { name: 'BotNotificationRobot' },
        BotNotificationDelivery: {
            async findOne(options) {
                findOptions = options;
                return null;
            },
        },
    };

    const peeked = await deliveryWorker.peekNextDelivery({
        models,
        sequelize: { transaction: async callback => callback({ id: 'tx', LOCK: { SHARE: 'SHARE' } }) },
        now: () => new Date('2026-09-07T09:00:00.000Z'),
    });

    assert.equal(peeked, null);
    const orderText = JSON.stringify(findOptions.order);
    assert.match(orderText, /lastDispatchStartedAt/);
    assert.ok(orderText.indexOf('lastDispatchStartedAt') < orderText.indexOf('nextRunAt'));
    assert.ok(orderText.lastIndexOf('id') > orderText.indexOf('nextRunAt'));
});

test('claimNextDelivery locks Config then Robot then AnalysisJob then Delivery and rejects stale global epochs', async () => {
    const calls = [];
    const delivery = {
        id: 20,
        batchId: 8,
        robotId: '1',
        messageType: 'analysis',
        analysisJobId: 30,
        parentDeliveryId: 10,
        globalEpoch: '5',
        robotEpoch: '3',
        analysisEpoch: '2',
        credentialVersion: '4',
        messageText: 'analysis ready',
        attempts: 0,
        maxAttempts: 5,
        async update(values) {
            calls.push(`delivery-update:${values.status}`);
            Object.assign(this, values);
        },
        get() { return { ...this }; },
    };
    const robot = {
        id: '1',
        enabled: true,
        aiEnabled: true,
        deletedAt: null,
        activationEpoch: '3',
        analysisEpoch: '2',
        credentialVersion: '4',
        webhookUrlEncrypted: 'plain:https://hooks.example.com/webhook/token1234',
        signingSecretEncrypted: 'plain:secret',
        async update(values) {
            calls.push('robot-update');
            Object.assign(this, values);
        },
    };
    const models = {
        BotNotificationConfig: {
            async findByPk(id, options) {
                calls.push(`config:${options.lock}`);
                return { enabled: true, activationEpoch: '6' };
            },
        },
        BotNotificationRobot: {
            async findByPk(id, options) {
                calls.push(`robot:${options.lock}`);
                return robot;
            },
        },
        BotNotificationAnalysisJob: {
            async findByPk(id, options) {
                calls.push(`job:${options.lock}`);
                return { id, status: 'succeeded' };
            },
        },
        BotNotificationBatch: {
            async findByPk() {
                return { account: { isActive: true, removedAt: null } };
            },
        },
        BotNotificationDelivery: {
            async findOne(options) {
                if (options.lock) calls.push(`delivery:${options.lock.level || options.lock}`);
                return delivery;
            },
            async findByPk(id) {
                return id === 10 ? { id: 10, status: 'sent' } : delivery;
            },
        },
    };

    const result = await deliveryWorker.claimNextDelivery({
        models,
        sequelize: { transaction: async callback => callback({ id: 'tx', LOCK: { SHARE: 'SHARE', UPDATE: 'UPDATE' } }) },
        now: () => new Date('2026-09-07T09:00:00.000Z'),
        deliveryId: 20,
        robotId: '1',
    });

    assert.equal(result.discarded, true);
    assert.equal(result.reason, 'BOT_NOTIFICATION_GLOBAL_NOT_CURRENT');
    assert.deepEqual(calls.filter(item => /^(config|robot|job|delivery):/.test(item)), [
        'config:SHARE',
        'robot:UPDATE',
        'job:SHARE',
        'delivery:UPDATE',
    ]);
    assert.equal(delivery.status, 'failed');
});

test('delivery reconciliation expires stale sending deliveries to unknown and cancels their own analysis child', async () => {
    assert.equal(typeof deliveryWorker.reconcileDeliveries, 'function');
    const expiredBase = {
        id: 1,
        batchId: 8,
        robotId: '1',
        messageType: 'base',
        status: 'sending',
        leaseToken: 'dead',
        leaseExpiresAt: new Date('2026-09-07T08:59:00.000Z'),
        updatedAt: new Date('2026-09-07T08:59:00.000Z'),
        async update(values) { Object.assign(this, values); },
    };
    const child = {
        id: 2,
        batchId: 8,
        robotId: '1',
        messageType: 'analysis',
        status: 'waiting_analysis',
        leaseToken: null,
        updatedAt: new Date('2026-09-07T08:59:01.000Z'),
        async update(values) { Object.assign(this, values); },
    };
    const independent = { ...child, id: 3, robotId: '2', requiresBaseDelivery: false, parentDeliveryId: null };
    const models = {
        BotNotificationDelivery: {
            async findAll(options) {
                if (options.purpose === 'delivery-reconcile-candidates') return [expiredBase];
                if (options.purpose === 'delivery-reconcile-analysis-children') {
                    assert.equal(options.where.requiresBaseDelivery, true);
                    return [child, independent];
                }
                return [];
            },
        },
    };

    const result = await deliveryWorker.reconcileDeliveries({
        models,
        sequelize: { transaction: async callback => callback({ id: 'tx', LOCK: { UPDATE: 'UPDATE' } }) },
        now: () => new Date('2026-09-07T09:01:00.000Z'),
    });

    assert.equal(result.recoveredUnknown, 1);
    assert.equal(result.cancelledAnalysisDeliveries, 1);
    assert.equal(expiredBase.status, 'unknown');
    assert.equal(expiredBase.leaseToken, null);
    assert.equal(child.status, 'cancelled');
    assert.equal(child.lastErrorCode, 'BOT_NOTIFICATION_PARENT_DELIVERY_NOT_SENT');
    assert.equal(independent.status, 'waiting_analysis');
});

test('delivery dependency requires an explicit independent mode and a succeeded job', () => {
    const delivery = { messageType: 'analysis', requiresBaseDelivery: false, parentDelivery: null, analysisJob: { status: 'succeeded' } };
    assert.equal(deliveryWorker._internal.dependencyReady(delivery), true);
    for (const requiresBaseDelivery of [true, undefined, null, 'false']) {
        assert.equal(deliveryWorker._internal.dependencyReady({ ...delivery, requiresBaseDelivery }), false);
    }
    for (const status of ['queued', 'analyzing', 'failed', 'cancelled', 'unknown']) {
        assert.equal(deliveryWorker._internal.dependencyReady({ ...delivery, analysisJob: { status } }), false);
    }
    assert.equal(deliveryWorker._internal.dependencyReady({ ...delivery, requiresBaseDelivery: true, parentDelivery: { status: 'unknown' } }), false);
    assert.equal(deliveryWorker._internal.dependencyReady({ ...delivery, requiresBaseDelivery: true, parentDelivery: { status: 'sent' } }), true);
});

test('independent analysis claims and sends without a base while retaining all send gates', async () => {
    const { encryptCredential } = require('../services/botNotification/credentials');
    const credentials = {
        webhookUrlEncrypted: encryptCredential('https://hooks.example.com/webhook/unit-test-independent'),
        signingSecretEncrypted: encryptCredential(require('node:crypto').randomUUID()),
    };
    const cases = [
        { name: 'valid', sends: 1 },
        { name: 'global off', config: { enabled: false } },
        { name: 'global epoch', config: { activationEpoch: '9' } },
        { name: 'robot off', robot: { enabled: false } },
        { name: 'AI off', robot: { aiEnabled: false } },
        { name: 'deleted', robot: { deletedAt: new Date() } },
        { name: 'robot epoch', robot: { activationEpoch: '9' } },
        { name: 'analysis epoch', robot: { analysisEpoch: '9' } },
        { name: 'credential version', robot: { credentialVersion: '9' } },
        { name: 'account inactive', account: { isActive: false } },
        { name: 'account removed', account: { removedAt: new Date() } },
        { name: 'required parent missing', delivery: { requiresBaseDelivery: true } },
        { name: 'implicit mode forbidden', delivery: { requiresBaseDelivery: undefined } },
        { name: 'job unfinished', jobStatus: 'queued' },
    ];
    for (const scenario of cases) {
        let sends = 0;
        const delivery = {
            id: 1, robotId: '1', batchId: 8, messageType: 'analysis', analysisJobId: 30,
            requiresBaseDelivery: false, parentDeliveryId: null, parentMessageType: null,
            globalEpoch: '3', robotEpoch: '3', analysisEpoch: '2', credentialVersion: '4',
            status: 'queued', messageText: 'saved analysis', attempts: 0,
            async update(values) { Object.assign(this, values); },
            ...scenario.delivery,
        };
        const robot = {
            enabled: true, aiEnabled: true, activationEpoch: '3', analysisEpoch: '2', credentialVersion: '4',
            ...credentials, ...scenario.robot, async update() {},
        };
        const result = await deliveryWorker.processOneDelivery({
            models: {
                BotNotificationConfig: { findByPk: async () => ({ enabled: true, activationEpoch: '3', ...scenario.config }) },
                BotNotificationRobot: { findByPk: async () => robot },
                BotNotificationAnalysisJob: { findByPk: async () => ({ status: scenario.jobStatus || 'succeeded' }) },
                BotNotificationBatch: { findByPk: async () => ({ account: { isActive: true, ...scenario.account } }) },
                BotNotificationDelivery: {
                    findOne: async () => delivery,
                    findByPk: async () => assert.fail('no parent lookup for parentless analysis'),
                    async update(values) { Object.assign(delivery, values); return [1]; },
                },
            },
            sequelize: { transaction: async callback => callback({}) },
            peekDelivery: async () => ({ id: 1, robotId: '1' }),
            acquireGate: async () => ({ acquired: true, release: async () => {} }),
            sendWebhook: async request => {
                assert.equal(request.text, 'saved analysis');
                sends += 1;
                return { outcome: 'success', success: true };
            },
            now: () => new Date('2026-09-07T09:00:00Z'),
        });
        assert.equal(sends, scenario.sends || 0, scenario.name);
        if (scenario.sends) assert.equal(result.status, 'sent');
    }
});

test('delivery tick runs reconciliation before draining sendable deliveries', async () => {
    const events = [];
    const worker = deliveryWorker.createDeliveryWorker();

    const result = await worker.tick({
        reconcileDeliveries: async () => {
            events.push('reconcile');
            return { checked: 1 };
        },
        drainDeliveries: async () => {
            events.push('drain');
            return [{ status: 'idle' }];
        },
    });

    assert.deepEqual(events, ['reconcile', 'drain']);
    assert.equal(result.reconciliation.checked, 1);
});

test('stop waits for in-flight work before reporting stopped', async () => {
    const worker = deliveryWorker.createDeliveryWorker({ intervalMs: 1000 });
    let release;
    const inFlight = new Promise(resolve => { release = resolve; });
    const tickPromise = worker.tick({
        reconcileDeliveries: async () => ({ checked: 0 }),
        drainDeliveries: async () => {
            await inFlight;
            return [{ status: 'sent' }];
        },
    });
    await new Promise(resolve => setImmediate(resolve));
    let stopped = false;
    const stopPromise = worker.stop().then(() => { stopped = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopped, false);
    release();
    await tickPromise;
    await stopPromise;
    assert.equal(stopped, true);
});
