const test = require('node:test');
const assert = require('node:assert/strict');

const worker = require('../services/botNotification/analysisWorker');
const { DEFAULT_ANALYSIS_MESSAGE_TEMPLATE } = require('../services/botNotification/messageTemplate');

function makeJob(overrides = {}) {
    return {
        id: 44,
        batchId: 8,
        activationEpoch: '3',
        status: 'analyzing',
        leaseToken: 'lease-44',
        analysisAttempts: 0,
        maxAnalysisAttempts: 3,
        sourceEmailCount: 1,
        progressJson: null,
        usageJson: null,
        inputHash: null,
        batch: {
            id: 8,
            accountId: 7,
            businessLine: 'GAMMA',
            status: 'sent',
            windowStartedAt: new Date('2026-09-04T08:00:00.000Z'),
            windowClosedAt: new Date('2026-09-04T09:00:00.000Z'),
        },
        ...overrides,
    };
}

function makeProcessDeps(job, { currentOverrides = {} } = {}) {
    const updates = [];
    const tokenRows = [];
    const tokenTransactions = [];
    const current = {
        ...job,
        ...currentOverrides,
    };
    const models = {
        BotNotificationAnalysisJob: {
            findOne: async () => current,
            update: async (values, options) => {
                updates.push({ values, where: options.where, transaction: options.transaction });
                Object.assign(current, values);
                return [1];
            },
        },
        TokenUsageLog: {
            create: async (row, options) => {
                tokenRows.push(row);
                tokenTransactions.push(options?.transaction);
                return row;
            },
        },
    };
    const sequelize = {
        transaction: async callback => callback({ id: 'tx' }),
    };
    return { models, sequelize, updates, tokenRows, tokenTransactions, current };
}

function analysisInput(hash = 'a'.repeat(64)) {
    return {
        inputHash: hash,
        emails: [{
            opaqueId: 'm0001',
            threadId: 't0001',
            subject: '无法登录',
            visibleText: '验证码始终收不到',
        }],
        threads: [{
            threadId: 't0001',
            historyContext: { overviewZh: '此前可以正常登录' },
        }],
    };
}

test('completed analysis persists unavailable sender statistics and still renders without retrying the model', async () => {
    const stats = require('../services/botNotification/senderStatistics');
    const { buildContext } = require('../services/botNotification/deliveryRenderer');
    const { renderMessageTemplate } = require('../services/botNotification/messageTemplate');
    const snapshot = stats.buildSenderSnapshot([{ id: '1', emailId: 1, accountId: 7,
        occurredAt: new Date('2026-09-04T08:00:00Z'), email: { id: 1, accountId: 7, from: 'fixture@example.invalid' } }]);
    const job = makeJob();
    job.batch = { ...job.batch, eventCount: 1, senderStatsJson: { ...snapshot, userCount: 99 } };
    const deps = makeProcessDeps(job);
    deps.models.BotNotificationDelivery = { findAll: async () => [] };
    let modelCalls = 0;
    let rendered;
    await worker.processOneAnalysisJob({ ...deps, claimJob: async () => job,
        buildInput: async () => ({ ...analysisInput(), senderMembership: [{ emailId: 1, opaqueId: 'm0001' }] }),
        getAiConfig: async () => ({}), runUnit: async () => {
            modelCalls += 1;
            return { status: 'complete', result: { sourceEmailCount: 1, analyzedEmailCount: 1,
                analysisConclusion: '全部同类', dominantIssue: 'Login', dominantCount: 1,
                dominantShare: '100%', issueBreakdown: 'Login 1', analysisCoverage: '1/1',
                clusters: [{ clusterLabel: 'Login', count: 1, opaqueIds: ['m0001'] }] } };
        },
        renderAnalysisDeliveries: async ({ job: finished }) => {
            rendered = renderMessageTemplate({ kind: 'analysis', template: DEFAULT_ANALYSIS_MESSAGE_TEMPLATE + '\n{{userSummary}}', context: buildContext(finished) });
            return { rendered: 1 };
        },
    });
    assert.equal(modelCalls, 1);
    assert.equal(deps.current.status, 'succeeded');
    assert.equal(deps.current.resultJson.userStatistics.reason, 'integrity_error');
    assert.match(rendered, /用户统计暂不可用/);
});

function makeClaimCandidate(overrides = {}) {
    const job = {
        ...makeJob({
            status: 'queued',
            leaseToken: null,
            nextRunAt: null,
            createdAt: new Date('2026-09-04T07:00:00.000Z'),
            batch: {
                id: 8,
                status: 'sealed',
                get: () => ({ id: 8, status: 'sealed' }),
            },
        }),
        updates: [],
        async update(values) {
            this.updates.push(values);
            Object.assign(this, values);
        },
        get() { return { ...this, updates: undefined }; },
        ...overrides,
    };
    return job;
}

function opValue(object, op) {
    const symbol = Object.getOwnPropertySymbols(object).find(candidate => candidate === op || String(candidate) === String(op));
    return symbol ? object[symbol] : undefined;
}

function makeClaimDemandFinder({ waitingOnly = [], runnable = [], independent = [] } = {}) {
    const waitingIds = new Set(waitingOnly.map(Number));
    const runnableIds = new Set(runnable.map(Number));
    const independentIds = new Set(independent.map(Number));
    return async options => {
        if (options.purpose === 'demand-owner-lock') {
            const jobId = Number(options.where.analysisJobId);
            if (!waitingIds.has(jobId) && !runnableIds.has(jobId) && !independentIds.has(jobId)) return [];
            return [{ id: jobId * 10 }];
        }
        if (options.purpose === 'demand-hydrate') {
            const ids = opValue(options.where.id, require('sequelize').Op.in) || [];
            return ids.map(id => {
                const jobId = Number(id) / 10;
                return {
                    id,
                    messageType: 'analysis',
                    status: 'waiting_analysis',
                    globalEpoch: '3',
                    robotEpoch: '3',
                    analysisEpoch: '2',
                    credentialVersion: '4',
                    robot: {
                        id: '1',
                        enabled: true,
                        aiEnabled: true,
                        activationEpoch: '3',
                        analysisEpoch: '2',
                        credentialVersion: '4',
                        deletedAt: null,
                    },
                    requiresBaseDelivery: !independentIds.has(jobId),
                    parentDelivery: independentIds.has(jobId) ? null : { status: runnableIds.has(jobId) ? 'sent' : 'queued' },
                };
            });
        }
        return [];
    };
}

test('analysis retry plan remains bounded and independent from delivery sending', () => {
    const now = new Date('2026-09-04T08:00:00.000Z');
    assert.deepEqual(worker._internal.analysisRetryPlan({
        attempts: 1,
        maxAttempts: 3,
        now,
        permanent: false,
        errorCode: 'BOT_ANALYSIS_SCHEMA_INVALID',
    }), {
        status: 'retrying_analysis',
        nextRunAt: new Date('2026-09-04T08:01:00.000Z'),
        lastErrorCode: 'BOT_ANALYSIS_SCHEMA_INVALID',
    });
    assert.equal(worker._internal.analysisRetryPlan({
        attempts: 3,
        maxAttempts: 3,
        now,
        permanent: false,
        errorCode: 'BOT_ANALYSIS_SCHEMA_INVALID',
    }).status, 'failed');
});

test('one analysis claim checkpoints one unit and records usage in the same transaction', async () => {
    const job = makeJob();
    const deps = makeProcessDeps(job);
    let runInputs;
    const result = await worker.processOneAnalysisJob({
        ...deps,
        claimJob: async () => job,
        buildInput: async () => analysisInput(),
        getAiConfig: async () => ({ providers: [] }),
        runUnit: async options => {
            runInputs = options.inputs;
            return {
                status: 'checkpoint',
                phase: 'map',
                unit: { kind: 'map', index: 0 },
                progress: {
                    phase: 'map',
                    nextMapIndex: 1,
                    mapResults: [[{
                        opaqueId: 'm0001',
                        issueLabel: '登录问题',
                        issueSummary: '验证码未收到',
                        confidence: 0.9,
                    }]],
                },
                usage: [{
                    stage: 'map',
                    chunkIndex: 0,
                    providerId: 'provider-1',
                    model: 'model-1',
                    promptTokens: 120,
                    completionTokens: 30,
                    totalTokens: 150,
                    queueWaitMs: 4,
                    modelLatencyMs: 20,
                }],
            };
        },
    });

    assert.equal(result.status, 'retrying_analysis');
    assert.match(runInputs[0].historyContext, /此前可以正常登录/);
    assert.equal(deps.tokenRows.length, 1);
    assert.equal(deps.tokenRows[0].promptTokens, 120);
    const checkpoint = deps.updates.at(-1);
    assert.equal(checkpoint.where.id, 44);
    assert.equal(checkpoint.where.status, 'analyzing');
    assert.equal(checkpoint.where.leaseToken, 'lease-44');
    assert.equal(checkpoint.values.status, 'retrying_analysis');
    assert.equal(checkpoint.values.progressJson.nextMapIndex, 1);
    assert.equal(checkpoint.values.analysisAttempts, 0);
});

test('changed analysis input fails without calling the model or retaining progress', async () => {
    const job = makeJob({ inputHash: 'b'.repeat(64), progressJson: { phase: 'map', nextMapIndex: 1 } });
    const deps = makeProcessDeps(job);
    let modelCalls = 0;
    const result = await worker.processOneAnalysisJob({
        ...deps,
        claimJob: async () => job,
        buildInput: async () => analysisInput('c'.repeat(64)),
        runUnit: async () => { modelCalls += 1; },
    });

    assert.equal(result.status, 'failed');
    assert.equal(result.errorCode, 'ANALYSIS_INPUT_CHANGED');
    assert.equal(modelCalls, 0);
    assert.equal(deps.updates.at(-1).values.progressJson, null);
    assert.equal(deps.updates.at(-1).values.status, 'failed');
});

test('gateway busy defers analysis without incrementing its failure counter', async () => {
    const job = makeJob({ analysisAttempts: 2 });
    const deps = makeProcessDeps(job);
    const error = new Error('busy');
    error.code = 'AI_PROVIDER_BUSY';
    error.deferred = true;

    const result = await worker.processOneAnalysisJob({
        ...deps,
        claimJob: async () => job,
        buildInput: async () => analysisInput(),
        getAiConfig: async () => ({ providers: [] }),
        runUnit: async () => { throw error; },
    });

    assert.equal(result.status, 'deferred');
    const deferred = deps.updates.at(-1).values;
    assert.equal(deferred.status, 'retrying_analysis');
    assert.equal(Object.hasOwn(deferred, 'analysisAttempts'), false);
});

test('schema failures exhaust the current-unit budget without creating a message', async () => {
    const job = makeJob({ analysisAttempts: 2, maxAnalysisAttempts: 3 });
    const deps = makeProcessDeps(job);
    const error = new Error('invalid partition');
    error.code = 'BOT_ANALYSIS_ID_PARTITION_INVALID';
    error.schemaError = true;

    const result = await worker.processOneAnalysisJob({
        ...deps,
        claimJob: async () => job,
        buildInput: async () => analysisInput(),
        getAiConfig: async () => ({ providers: [] }),
        runUnit: async () => { throw error; },
    });

    assert.equal(result.status, 'failed');
    const failed = deps.updates.at(-1).values;
    assert.equal(failed.analysisAttempts, 3);
    assert.equal(failed.progressJson, null);
    assert.equal(Object.hasOwn(failed, 'messageText'), false);
});

for (const fallbackState of ['empty', 'busy', 'valid']) {
    test(`empty primary and ${fallbackState} fallback preserve usage and fenced job state`, async () => {
        const { AnalysisProviderAdapter } = require('../services/botNotification/analysisProviderAdapter');
        const job = makeJob({ analysisAttempts: 2, primaryProviderId: 'primary', primaryModel: 'model',
            fallbackProviderId: 'fallback', fallbackModel: 'model' });
        const deps = makeProcessDeps(job);
        const providers = ['primary', 'fallback'].map(id => ({ id, name: id, apiKey: 'fixture', isActive: true, models: ['model'] }));
        const adapter = new AnalysisProviderAdapter({
            endpointFor: provider => `https://provider.invalid/${provider.id}`,
            assertSafeHttpUrl: async () => {},
            fetchImpl: async url => ({ ok: true, json: async () => ({
                choices: [{ message: { content: url.endsWith('/fallback') && fallbackState === 'valid'
                    ? JSON.stringify({ items: [{ opaqueId: 'm0001', issueLabel: 'Login', issueSummary: 'Login issue', confidence: 0.9 }] })
                    : '' } }],
                usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
            }) }),
        });
        const result = await worker.processOneAnalysisJob({
            ...deps, claimJob: async () => job, buildInput: async () => analysisInput(),
            getAiConfig: async () => ({ providers }), adapter,
            scheduler: { runFeature: async (_feature, options) => {
                const candidate = options.candidates[0];
                if (candidate.provider.id === 'fallback' && fallbackState === 'busy') {
                    throw Object.assign(new Error('busy'), { code: 'AI_PROVIDER_BUSY', deferred: true });
                }
                return options.run({ ...candidate, queueWaitMs: 1 });
            } },
        });
        const checkpoint = deps.updates.at(-1);
        const expectedCalls = fallbackState === 'busy' ? 1 : 2;
        assert.equal(deps.tokenRows.length, expectedCalls);
        assert.equal(checkpoint.values.usageJson.calls.length, expectedCalls);
        assert.equal(deps.tokenRows.reduce((sum, row) => sum + row.totalTokens, 0), expectedCalls * 30);
        assert.ok(deps.tokenTransactions.every(transaction => transaction === checkpoint.transaction));
        assert.equal(checkpoint.where.leaseToken, 'lease-44');
        assert.equal(checkpoint.where.status, 'analyzing');
        assert.equal(checkpoint.values.providerUsed, fallbackState === 'busy' ? 'primary' : 'fallback');
        assert.equal(checkpoint.values.modelUsed, 'model');
        assert.equal(Object.hasOwn(checkpoint.values, 'messageText'), false);
        if (fallbackState === 'empty') {
            assert.equal(result.status, 'failed');
            assert.equal(checkpoint.values.analysisAttempts, 3);
            assert.equal(checkpoint.values.lastErrorCode, 'BOT_ANALYSIS_PROVIDER_EMPTY_RESPONSE');
            assert.equal(checkpoint.values.progressJson, null);
        } else if (fallbackState === 'busy') {
            assert.equal(result.status, 'deferred');
            assert.equal(Object.hasOwn(checkpoint.values, 'analysisAttempts'), false);
        } else {
            assert.equal(result.status, 'retrying_analysis');
            assert.equal(checkpoint.values.analysisAttempts, 0);
            assert.equal(checkpoint.values.progressJson.nextMapIndex, 1);
        }
    });
}

test('schema or ID failure records response usage with the fenced retry checkpoint in one transaction', async () => {
    const job = makeJob({ analysisAttempts: 0, maxAnalysisAttempts: 1 });
    const deps = makeProcessDeps(job);
    const error = new Error('invalid partition');
    error.code = 'BOT_ANALYSIS_ID_PARTITION_INVALID';
    error.schemaError = true;
    error.usageEntries = [{
        feature: 'bot_notification_analysis',
        stage: 'map',
        chunkIndex: 0,
        providerId: 'provider-1',
        model: 'model-1',
        promptTokens: 12,
        completionTokens: 5,
        totalTokens: 17,
        queueWaitMs: 2,
        modelLatencyMs: 30,
    }];

    const result = await worker.processOneAnalysisJob({
        ...deps,
        claimJob: async () => job,
        buildInput: async () => analysisInput(),
        runUnit: async () => { throw error; },
    });

    assert.equal(result.status, 'failed');
    assert.equal(deps.tokenRows.length, 1);
    assert.equal(deps.tokenRows[0].totalTokens, 17);
    const checkpoint = deps.updates.at(-1);
    assert.equal(checkpoint.values.status, 'failed');
    assert.equal(checkpoint.values.progressJson, null);
    assert.equal(checkpoint.values.usageJson.calls[0].totalTokens, 17);
    assert.equal(deps.tokenTransactions.at(-1), checkpoint.transaction);
});

test('usage write failure leaves the current analysis unit without a success checkpoint', async () => {
    const job = makeJob();
    const deps = makeProcessDeps(job);
    deps.models.TokenUsageLog.create = async () => { throw new Error('database down'); };
    const error = new Error('invalid partition');
    error.code = 'BOT_ANALYSIS_ID_PARTITION_INVALID';
    error.schemaError = true;
    error.usageEntries = [{
        stage: 'map',
        chunkIndex: 0,
        providerId: 'provider-1',
        model: 'model-1',
        promptTokens: 1,
        completionTokens: 1,
        totalTokens: 2,
    }];

    await assert.rejects(() => worker.processOneAnalysisJob({
        ...deps,
        claimJob: async () => job,
        buildInput: async () => analysisInput(),
        runUnit: async () => { throw error; },
    }), failure => failure.code === 'BOT_ANALYSIS_USAGE_RECORD_FAILED');
    assert.equal(deps.updates.some(update => ['retrying_analysis', 'failed'].includes(update.values.status)), false);
});

test('analysis claim is skip-locked and requires a runnable v2 delivery demand', async () => {
    let findOptions;
    let demandOwnerOptions;
    let demandHydrateOptions;
    let claimedValues;
    const batch = {
        id: 8,
        status: 'sealed',
        get: () => ({ id: 8, status: 'sealed' }),
    };
    const job = {
        ...makeJob({ status: 'queued', leaseToken: null, batch }),
        async update(values) {
            claimedValues = values;
            Object.assign(this, values);
        },
        get() { return { ...this }; },
    };
    const models = {
        BotNotificationConfig: {
            findByPk: async () => ({ enabled: true, aiAnalysisEnabled: true, activationEpoch: '3' }),
        },
        BotNotificationBatch: { name: 'BotNotificationBatch' },
        BotNotificationAnalysisJob: {
            findAll: async options => {
                findOptions = options;
                return [job];
            },
        },
        BotNotificationDelivery: {
            findAll: async options => {
                if (options.purpose === 'demand-owner-lock') {
                    demandOwnerOptions = options;
                    return [{ id: 20 }];
                }
                demandHydrateOptions = options;
                return [{
                    id: 20,
                    messageType: 'analysis',
                    status: 'waiting_analysis',
                    globalEpoch: '3',
                    robotEpoch: '3',
                    analysisEpoch: '2',
                    credentialVersion: '4',
                    robot: {
                        id: '1',
                        enabled: true,
                        aiEnabled: true,
                        activationEpoch: '3',
                        analysisEpoch: '2',
                        credentialVersion: '4',
                        deletedAt: null,
                    },
                    parentDelivery: { status: 'sent' },
                }];
            },
        },
        BotNotificationRobot: { name: 'BotNotificationRobot' },
    };

    const claimed = await worker.claimNextAnalysisJob({
        models,
        sequelize: { transaction: async callback => callback({ id: 'tx' }) },
        now: () => new Date('2026-09-04T08:00:00.000Z'),
        workerId: 'worker-a',
    });

    assert.equal(findOptions.skipLocked, true);
    assert.equal(findOptions.lock.level, 'UPDATE');
    assert.equal(findOptions.lock.of, models.BotNotificationAnalysisJob);
    assert.equal(findOptions.include[0].required, true);
    assert.equal(findOptions.include[0].where, undefined);
    assert.equal(demandOwnerOptions.purpose, 'demand-owner-lock');
    assert.equal(demandOwnerOptions.where.analysisJobId, 44);
    assert.equal(demandOwnerOptions.include, undefined);
    assert.deepEqual(demandOwnerOptions.lock, { level: 'SHARE', of: models.BotNotificationDelivery });
    assert.equal(demandHydrateOptions.purpose, 'demand-hydrate');
    assert.equal(claimedValues.status, 'analyzing');
    assert.equal(claimedValues.lockedBy, 'worker-a');
    assert.equal(Object.hasOwn(claimedValues, 'analysisAttempts'), false);
    assert.equal(claimed.batch.status, 'sealed');
});

test('analysis claim defers waiting-only demand and keeps scanning for a runnable job', async () => {
    const now = new Date('2026-09-04T08:00:00.000Z');
    const waiting = makeClaimCandidate({ id: 41, batchId: 9 });
    const noDemand = makeClaimCandidate({ id: 42, batchId: 10 });
    const runnable = makeClaimCandidate({ id: 43, batchId: 11, batch: { id: 11, status: 'sealed', get: () => ({ id: 11, status: 'sealed' }) } });
    const findAllCalls = [];
    const models = {
        BotNotificationConfig: {
            findByPk: async () => ({ enabled: true, aiAnalysisEnabled: true, activationEpoch: '3' }),
        },
        BotNotificationBatch: { name: 'BotNotificationBatch' },
        BotNotificationAnalysisJob: {
            findOne: async () => waiting,
            findAll: async options => {
                findAllCalls.push(options);
                return [waiting, noDemand, runnable].filter(job => !job.nextRunAt || job.nextRunAt <= now);
            },
        },
        BotNotificationDelivery: {
            findAll: makeClaimDemandFinder({ waitingOnly: [41], runnable: [43] }),
        },
        BotNotificationRobot: { name: 'BotNotificationRobot' },
    };

    const claimed = await worker.claimNextAnalysisJob({
        models,
        sequelize: { transaction: async callback => callback({ id: 'tx', LOCK: { UPDATE: 'UPDATE', SHARE: 'SHARE' } }) },
        now: () => now,
        workerId: 'worker-b',
    });

    assert.equal(claimed.id, 43);
    assert.equal(waiting.status, 'queued');
    assert.equal(waiting.analysisAttempts, 0);
    assert.equal(waiting.nextRunAt.toISOString(), '2026-09-04T08:00:30.000Z');
    assert.equal(waiting.lastErrorCode, 'BOT_NOTIFICATION_ANALYSIS_WAITING_FOR_BASE');
    assert.equal(noDemand.status, 'cancelled');
    assert.equal(noDemand.lastErrorCode, 'BOT_NOTIFICATION_ANALYSIS_NO_DEMAND');
    assert.equal(runnable.status, 'analyzing');
    assert.equal(runnable.lockedBy, 'worker-b');
    assert.equal(findAllCalls[0].limit, 100);
    assert.equal(findAllCalls[0].skipLocked, true);
    assert.equal(findAllCalls[0].lock.of, models.BotNotificationAnalysisJob);
    assert.match(JSON.stringify(findAllCalls[0].order), /NULL|COALESCE|IS NOT NULL/i);
});

test('analysis claim paginates past one hundred waiting-only jobs to reach a runnable tail', async () => {
    const now = new Date('2026-09-04T08:00:00.000Z');
    const waitingJobs = Array.from({ length: 100 }, (_, index) => makeClaimCandidate({ id: index + 1, batchId: index + 1 }));
    const runnable = makeClaimCandidate({ id: 101, batchId: 101, batch: { id: 101, status: 'sealed', get: () => ({ id: 101, status: 'sealed' }) } });
    const allJobs = [...waitingJobs, runnable];
    const findAllCalls = [];
    const models = {
        BotNotificationConfig: {
            findByPk: async () => ({ enabled: true, aiAnalysisEnabled: true, activationEpoch: '3' }),
        },
        BotNotificationBatch: { name: 'BotNotificationBatch' },
        BotNotificationAnalysisJob: {
            findOne: async () => waitingJobs[0],
            findAll: async options => {
                findAllCalls.push(options);
                return allJobs
                    .filter(job => job.status === 'queued')
                    .filter(job => !job.nextRunAt || job.nextRunAt <= now)
                    .slice(0, options.limit);
            },
        },
        BotNotificationDelivery: {
            findAll: makeClaimDemandFinder({ waitingOnly: waitingJobs.map(job => job.id), runnable: [101] }),
        },
        BotNotificationRobot: { name: 'BotNotificationRobot' },
    };

    const claimed = await worker.claimNextAnalysisJob({
        models,
        sequelize: { transaction: async callback => callback({ id: 'tx', LOCK: { UPDATE: 'UPDATE', SHARE: 'SHARE' } }) },
        now: () => now,
        workerId: 'worker-c',
    });

    assert.equal(claimed.id, 101);
    assert.equal(runnable.status, 'analyzing');
    assert.ok(findAllCalls.length >= 2);
    assert.ok(findAllCalls.every(call => call.limit <= 100));
    assert.equal(waitingJobs.filter(job => job.nextRunAt?.toISOString() === '2026-09-04T08:00:30.000Z').length, 100);
    assert.equal(waitingJobs.some(job => job.analysisAttempts !== 0), false);
});

test('heartbeat detects a cancellation request and aborts the active unit', async () => {
    const job = makeJob();
    const models = {
        BotNotificationAnalysisJob: {
            update: async () => [0],
            findOne: async () => ({ cancelRequestedAt: new Date('2026-09-04T08:00:01.000Z') }),
        },
    };
    const sequelize = { transaction: async callback => callback({ id: 'heartbeat-tx' }) };

    await assert.rejects(() => worker._internal.withHeartbeat({
        job,
        expectedStatus: 'analyzing',
        models,
        sequelize,
        heartbeatMs: 1,
        now: () => new Date('2026-09-04T08:00:01.000Z'),
    }, signal => new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('heartbeat did not abort provider')), 100);
        signal.addEventListener('abort', () => {
            clearTimeout(timeout);
            reject(new Error('provider aborted'));
        }, { once: true });
    })), error => error.code === 'BOT_NOTIFICATION_ANALYSIS_CANCELLED');
});

test('reconciliation recovers expired leases and cancels jobs with no v2 delivery demand', async () => {
    const recovered = {
        ...makeJob({
            id: 1,
            status: 'analyzing',
            leaseToken: 'expired',
            leaseExpiresAt: new Date('2026-09-04T07:59:00.000Z'),
        }),
        async update(values) { Object.assign(this, values); },
    };
    const cancelled = {
        ...makeJob({
            id: 2,
            status: 'queued',
            leaseToken: null,
            batch: { status: 'sealed' },
        }),
        async update(values) { Object.assign(this, values); },
    };
    const models = {
        BotNotificationConfig: {
            findByPk: async () => ({ enabled: true, aiAnalysisEnabled: true, activationEpoch: '3' }),
        },
        BotNotificationBatch: { name: 'BotNotificationBatch' },
        BotNotificationAnalysisJob: { findAll: async () => [recovered, cancelled] },
        BotNotificationRobot: { name: 'BotNotificationRobot' },
        BotNotificationDelivery: {
            findAll: async options => {
                if (options.purpose === 'demand-owner-lock') {
                    return Number(options.where.analysisJobId) === 1 ? [{ id: 30 }] : [];
                }
                return [{
                    id: 30,
                    messageType: 'analysis',
                    status: 'waiting_analysis',
                    globalEpoch: '3',
                    robotEpoch: '3',
                    analysisEpoch: '2',
                    credentialVersion: '4',
                    robot: {
                        id: '1',
                        enabled: true,
                        aiEnabled: true,
                        activationEpoch: '3',
                        analysisEpoch: '2',
                        credentialVersion: '4',
                        deletedAt: null,
                    },
                    parentDelivery: { status: 'sent' },
                }];
            },
        },
    };

    const result = await worker.reconcileJobs({
        models,
        sequelize: { transaction: async callback => callback({ id: 'tx' }) },
        now: () => new Date('2026-09-04T08:00:00.000Z'),
    });

    assert.deepEqual(result, { checked: 2, cancelled: 1, recovered: 1 });
    assert.equal(recovered.status, 'retrying_analysis');
    assert.equal(recovered.nextRunAt.toISOString(), '2026-09-04T08:00:00.000Z');
    assert.equal(recovered.analysisAttempts, 0);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.progressJson, null);
});

test('reconciliation advances by the original keyset page boundary instead of mutated timestamps', async () => {
    worker._internal.resetReconcileCursor();
    const findCalls = [];
    const firstPageUpdatedAt = new Date('2026-09-04T07:00:00.000Z');
    const mutatedAt = new Date('2026-09-04T08:00:00.000Z');
    const rows = Array.from({ length: 100 }, (_, index) => ({
        ...makeJob({
            id: index + 1,
            status: 'analyzing',
            leaseToken: 'expired',
            leaseExpiresAt: new Date('2026-09-04T06:59:00.000Z'),
            updatedAt: firstPageUpdatedAt,
        }),
        async update(values) { Object.assign(this, values, { updatedAt: mutatedAt }); },
    }));
    const models = {
        BotNotificationConfig: {
            findByPk: async () => ({ enabled: true, aiAnalysisEnabled: true, activationEpoch: '3' }),
        },
        BotNotificationBatch: { name: 'BotNotificationBatch' },
        BotNotificationAnalysisJob: {
            findAll: async options => {
                findCalls.push(options.where);
                return findCalls.length === 1 ? rows : [];
            },
        },
        BotNotificationRobot: { name: 'BotNotificationRobot' },
        BotNotificationDelivery: {
            findAll: async () => [{
                id: 40,
                messageType: 'analysis',
                status: 'waiting_analysis',
                globalEpoch: '3',
                robotEpoch: '3',
                analysisEpoch: '2',
                credentialVersion: '4',
                robot: {
                    id: '1',
                    enabled: true,
                    aiEnabled: true,
                    activationEpoch: '3',
                    analysisEpoch: '2',
                    credentialVersion: '4',
                    deletedAt: null,
                },
                parentDelivery: { status: 'sent' },
            }],
        },
    };

    await worker.reconcileJobs({
        models,
        sequelize: { transaction: async callback => callback({ id: 'tx' }) },
        now: () => mutatedAt,
    });
    await worker.reconcileJobs({
        models,
        sequelize: { transaction: async callback => callback({ id: 'tx' }) },
        now: () => mutatedAt,
    });

    const cursorWhere = findCalls[1];
    const cursorOr = cursorWhere[Object.getOwnPropertySymbols(cursorWhere).find(symbol => String(symbol) === 'Symbol(or)')];
    assert.equal(cursorOr[0].updatedAt[Object.getOwnPropertySymbols(cursorOr[0].updatedAt)[0]].toISOString(), firstPageUpdatedAt.toISOString());
    assert.equal(cursorOr[1].id[Object.getOwnPropertySymbols(cursorOr[1].id)[0]], 100);
});

test('analysis tick uses the notification lock pool for the singleton worker mutex', async () => {
    let lockPoolUsed;
    const lockPool = { name: 'notification-lock-pool' };
    const businessPool = { name: 'business-query-pool' };

    const result = await worker.tick({
        models: { notificationLockSequelize: lockPool },
        sequelize: businessPool,
        lockHelper: async sequelize => {
            lockPoolUsed = sequelize;
            return { acquired: true, release: async () => {} };
        },
        reconcileJobs: async () => ({ checked: 0 }),
        reconcileAnalysisDeliveries: async () => ({ checked: 0, rendered: 0, cancelled: 0 }),
        drainJobs: async () => [],
    });

    assert.equal(result.status, 'ok');
    assert.equal(lockPoolUsed, lockPool);
});

test('analysis stop waits for the in-flight tick before resolving', async () => {
    let releaseWork;
    const inFlight = new Promise(resolve => { releaseWork = resolve; });
    const tickPromise = worker.tick({
        lockHelper: async () => ({ acquired: true, release: async () => {} }),
        reconcileJobs: async () => ({ checked: 0 }),
        reconcileAnalysisDeliveries: async () => ({ checked: 0, rendered: 0, cancelled: 0 }),
        drainJobs: async () => {
            await inFlight;
            return [{ status: 'idle' }];
        },
    });
    await new Promise(resolve => setImmediate(resolve));

    let stopped = false;
    const stopPromise = worker.stop().then(() => { stopped = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopped, false);
    releaseWork();
    await tickPromise;
    await stopPromise;
    assert.equal(stopped, true);
});

test('analysis tick reconciles succeeded shared jobs for late base deliveries without running AI again', async () => {
    const events = [];
    const result = await worker.tick({
        lockHelper: async () => ({ acquired: true, release: async () => {} }),
        reconcileJobs: async () => {
            events.push('jobs');
            return { checked: 0 };
        },
        reconcileAnalysisDeliveries: async () => {
            events.push('analysis-deliveries');
            return { checked: 1, rendered: 1, cancelled: 0 };
        },
        drainJobs: async () => {
            events.push('drain');
            return [{ status: 'idle' }];
        },
        runUnit: async () => { throw new Error('AI must not run for completed job rendering'); },
    });

    assert.equal(result.status, 'ok');
    assert.deepEqual(events, ['jobs', 'analysis-deliveries', 'drain']);
    assert.equal(result.analysisDeliveryReconciliation.rendered, 1);
});

test('analysis delivery reconciliation renders late waiting deliveries and cancels children of failed bases', async () => {
    assert.equal(typeof worker.reconcileAnalysisDeliveries, 'function');
    const renderedDelivery = {
        id: 101,
        batchId: 8,
        robotId: '2',
        messageType: 'analysis',
        status: 'waiting_analysis',
        analysisJobId: 44,
        parentDeliveryId: 100,
        globalEpoch: '3', robotEpoch: '3', analysisEpoch: '2', credentialVersion: '4',
        robot: { enabled: true, aiEnabled: true, activationEpoch: '3', analysisEpoch: '2', credentialVersion: '4' },
        batch: { account: { isActive: true } },
        templateSnapshot: DEFAULT_ANALYSIS_MESSAGE_TEMPLATE,
        updatedAt: new Date('2026-09-07T08:59:00.000Z'),
        async update(values) { Object.assign(this, values); },
    };
    const cancelledDelivery = {
        id: 103,
        batchId: 9,
        robotId: '3',
        messageType: 'analysis',
        status: 'waiting_analysis',
        analysisJobId: 45,
        parentDeliveryId: 102,
        templateSnapshot: 'will cancel',
        updatedAt: new Date('2026-09-07T08:59:01.000Z'),
        async update(values) { Object.assign(this, values); },
    };
    const independentDelivery = {
        ...renderedDelivery, id: 104, requiresBaseDelivery: false,
        parentDeliveryId: null, parentMessageType: null,
    };
    const missingParentDelivery = { ...renderedDelivery, id: 105, requiresBaseDelivery: true, parentDeliveryId: null };
    const parentRows = new Map([
        ['100', { id: 100, status: 'sent' }],
        ['102', { id: 102, status: 'unknown' }],
    ]);
    const jobs = new Map([
        ['44', {
            id: 44,
            batchId: 8,
            status: 'succeeded',
            resultJson: {
                sourceEmailCount: 2,
                analyzedEmailCount: 2,
                lowConfidenceCount: 1,
                analysisCoverage: '2/2',
                analysisConclusion: '高度集中',
                dominantIssue: '登录问题',
                dominantCount: 2,
                dominantShare: '100%',
                issueBreakdown: '登录问题 2',
                categories: [],
                anomalies: [],
            },
            batch: {
                id: 8,
                businessLine: 'GAMMA',
                eventCount: 2,
                windowStartedAt: new Date('2026-09-07T08:00:00.000Z'),
                windowClosedAt: new Date('2026-09-07T09:00:00.000Z'),
            },
        }],
        ['45', { id: 45, batchId: 9, status: 'succeeded', resultJson: {}, batch: { id: 9 } }],
    ]);
    const models = {
        BotNotificationConfig: { findByPk: async () => ({ enabled: true, activationEpoch: '3' }) },
        BotNotificationDelivery: {
            findAll: async options => {
                if (options.purpose === 'demand-owner-lock') return options.where.analysisJobId === 44 ? [renderedDelivery, independentDelivery, missingParentDelivery] : [cancelledDelivery];
                if (options.purpose === 'demand-hydrate') return [{ ...renderedDelivery, parentDelivery: parentRows.get('100') }, independentDelivery, missingParentDelivery, cancelledDelivery];
                if (options.purpose === 'analysis-delivery-candidate-scan') return [renderedDelivery, cancelledDelivery, independentDelivery, missingParentDelivery];
                if (options.purpose === 'analysis-delivery-lock') return [parentRows.get('100'), renderedDelivery, parentRows.get('102'), cancelledDelivery, independentDelivery, missingParentDelivery];
                return [];
            },
            findByPk: async id => parentRows.get(String(id)) || null,
        },
        BotNotificationAnalysisJob: {
            findAll: async () => [...jobs.values()],
        },
        BotNotificationBatch: { name: 'BotNotificationBatch' },
    };

    const result = await worker.reconcileAnalysisDeliveries({
        models,
        sequelize: { transaction: async callback => callback({ id: 'tx', LOCK: { UPDATE: 'UPDATE', SHARE: 'SHARE' } }) },
        now: () => new Date('2026-09-07T09:01:00.000Z'),
    });

    assert.equal(result.rendered, 2);
    assert.equal(result.cancelled, 2);
    assert.equal(independentDelivery.status, 'queued');
    assert.equal(missingParentDelivery.status, 'cancelled');
    assert.equal(renderedDelivery.status, 'queued');
    assert.match(renderedDelivery.messageText, /分析范围：2\/2封/);
    assert.equal(cancelledDelivery.status, 'cancelled');
    assert.equal(cancelledDelivery.lastErrorCode, 'BOT_NOTIFICATION_PARENT_DELIVERY_NOT_SENT');
});

test('analysis worker claims an independent consumer without waiting for any base', async () => {
    const job = makeClaimCandidate();
    const claimed = await worker.claimNextAnalysisJob({
        models: {
            BotNotificationConfig: { findByPk: async () => ({ enabled: true, activationEpoch: '3' }) },
            BotNotificationAnalysisJob: { findAll: async () => [job] },
            BotNotificationBatch: {},
            BotNotificationDelivery: { findAll: makeClaimDemandFinder({ independent: [44] }) },
        },
        sequelize: { transaction: async callback => callback({}) },
        now: () => new Date('2026-09-07T09:00:00Z'),
    });
    assert.equal(claimed.id, 44);
    assert.equal(job.status, 'analyzing');
    assert.equal(job.analysisAttempts, 0);
});
