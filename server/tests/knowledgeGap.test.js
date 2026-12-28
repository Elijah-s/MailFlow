'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Op } = require('sequelize');
const { createSignalCollector, lowScoreThreshold, WINDOW_MS } = require('../services/knowledgeGap/signals');
const { createGroupingService, createGroupingGenerator, parseAssignments } = require('../services/knowledgeGap/grouping');
const { createKnowledgeGapService, scheduleKnowledgeGaps, gapEnabled } = require('../services/knowledgeGap');
const { createFeedbackService } = require('../services/knowledgeQa/feedbackService');

const NOW = new Date('2026-10-14T00:00:00Z');
const ago = days => new Date(NOW.getTime() - days * 86400000);
const root = { id: 1, authorization: { state: 'ready', isRoot: true, effectivePermissionKeys: [] } };
const agent = { id: 2, authorization: { state: 'ready', isRoot: false, effectivePermissionKeys: ['knowledge:chat:use', 'email:view'] } };

function matches(row, where = {}) {
    return Reflect.ownKeys(where).every(key => {
        const condition = where[key];
        if (key === Op.or) return condition.some(part => matches(row, part));
        if (condition && typeof condition === 'object' && !(condition instanceof Date)) {
            return Reflect.ownKeys(condition).every(operator => {
                const value = condition[operator];
                if (operator === Op.in) return value.map(String).includes(String(row[key]));
                if (operator === Op.gte) return row[key] >= value;
                if (operator === Op.gt) return row[key] > value;
                if (operator === Op.ne) return row[key] !== value;
                throw new Error('Unsupported fixture operator');
            });
        }
        return condition === null ? row[key] == null : String(row[key]) === String(condition);
    });
}

// PostgreSQL rejects a non-numeric string in `id IN (…)` on a BIGINT column; the fixture must too.
function assertIntegerIds(where = {}) {
    for (const key of Reflect.ownKeys(where)) {
        const condition = where[key];
        if (key === Op.or) { condition.forEach(assertIntegerIds); continue; }
        if (!condition || typeof condition !== 'object' || condition instanceof Date) continue;
        const values = condition[Op.in];
        if (key !== 'id' || !values) continue;
        for (const value of values) {
            if (!/^\d+$/.test(String(value))) throw new Error(`invalid input syntax for type bigint: "${value}"`);
        }
    }
}

function table(initial = [], defaults = {}, options = {}) {
    const rows = [];
    const make = data => {
        const row = { id: String(rows.length + 1), createdAt: NOW, updatedAt: NOW, ...defaults, ...data };
        row.update = async values => Object.assign(row, values, { updatedAt: NOW });
        rows.push(row);
        return row;
    };
    initial.forEach(make);
    const model = {
        rows, create: async data => make(data),
        findAll: async ({ where, order, limit } = {}) => {
            if (options.strictIds) assertIntegerIds(where);
            const found = rows.filter(row => matches(row, where));
            if (order) found.sort((a, b) => {
                for (const [key, direction] of order) {
                    const comparison = a[key] > b[key] ? 1 : a[key] < b[key] ? -1 : 0;
                    if (comparison) return direction === 'DESC' ? -comparison : comparison;
                }
                return 0;
            });
            return found.slice(0, limit);
        },
        findByPk: async id => rows.find(row => String(row.id) === String(id)) || null,
        findOne: async options => (await model.findAll(options))[0] || null,
        count: async options => (await model.findAll(options)).length,
        findOrCreate: async ({ where, defaults: values }) => {
            const existing = await model.findOne({ where });
            return existing ? [existing, false] : [make(values), true];
        },
    };
    return model;
}

function fixtures() {
    const models = {
        sequelize: { transaction: async run => run({}), query: async () => [] },
        KnowledgeGapTopic: table([], { status: 'open', signalCount: 0, sampleQuestions: [], resolvedAt: null }),
        KnowledgeGapSignal: table([], { topicId: null }),
        KnowledgeQaMessage: table([], {}, { strictIds: true }), KnowledgeDocumentRevision: table(),
        ReplySuggestion: table([], {}, { strictIds: true }),
        KnowledgeMailboxSource: table([{ accountId: 7, enabled: true, knowledgeBaseIds: ['kb-a', 'kb-b'] }]),
        MailAccount: table([{ id: 7, removedAt: null }]),
        Email: table([{ id: 11, accountId: 7, MailAccount: { id: 7, removedAt: null } }]),
    };
    return models;
}

test('collector is idempotent, preserves event dates and uses best-reference KB and historical scores', async () => {
    const models = fixtures();
    await models.KnowledgeQaMessage.create({ id: '10', accountId: 7, status: 'completed', mode: 'question', question: '如何开票',
        noMatch: true, feedback: 'down', createdAt: ago(2), updatedAt: ago(1) });
    await models.KnowledgeQaMessage.create({ id: '11', accountId: 7, status: 'completed', mode: 'analyze', question: '邮件分析',
        issues: ['如何取消订阅', '取消后权益'], references: [{ score: 0.1, knowledgeBaseId: 'kb-a' }, { score: 0.2, knowledgeBaseId: 'kb-b' }], createdAt: ago(3) });
    await models.KnowledgeQaMessage.create({ id: '12', accountId: 7, status: 'completed', mode: 'analyze', noMatch: true, issues: [], question: '不要使用邮件主题' });
    await models.KnowledgeQaMessage.create({ id: '13', accountId: 7, status: 'failed', mode: 'question', question: '失败回答', noMatch: true });
    await models.KnowledgeQaMessage.create({ id: '14', accountId: 7, status: 'completed', mode: 'question', question: '过期问题', noMatch: true, createdAt: ago(31) });
    await models.KnowledgeQaMessage.create({ id: '15', accountId: 8, status: 'completed', mode: 'question', question: '未绑定', noMatch: true });
    const collect = createSignalCollector({ models });
    assert.equal(await collect({ now: NOW }), 4);
    assert.equal(await collect({ now: NOW }), 0);
    assert.deepEqual(models.KnowledgeGapSignal.rows.map(row => [row.source, row.sourceId, row.knowledgeBaseId, row.question, row.createdAt]), [
        ['no_match', '10', 'kb-a', '如何开票', ago(2)], ['feedback', '10', 'kb-a', '如何开票', ago(1)],
        ['low_score', '11:1', 'kb-b', '如何取消订阅', ago(3)],
        ['low_score', '11:2', 'kb-b', '取消后权益', ago(3)],
    ]);
});

test('collector threshold is configurable and removed/disabled accounts do not generate signals', async () => {
    assert.equal(lowScoreThreshold('0.5'), 0.5);
    for (const invalid of ['no', '', '-1', '1.1']) assert.throws(() => lowScoreThreshold(invalid), /GAP_LOW_SCORE/);
    const models = fixtures();
    await models.KnowledgeQaMessage.create({ accountId: 7, status: 'completed', mode: 'question', question: '问题', references: [{ score: 0.4 }] });
    const collect = createSignalCollector({ models, threshold: 0.5 });
    await models.MailAccount.rows[0].update({ removedAt: NOW });
    assert.equal(await collect({ now: NOW }), 0);
    await models.MailAccount.rows[0].update({ removedAt: null });
    await models.KnowledgeMailboxSource.rows[0].update({ enabled: false });
    assert.equal(await collect({ now: NOW }), 0);
    await models.KnowledgeMailboxSource.rows[0].update({ enabled: true });
    assert.equal(await collect({ now: NOW }), 1);
});

test('only coverage=none suggestions produce gap signals; partial account suggestions are ignored', async () => {
    const models = fixtures();
    await models.ReplySuggestion.create({ accountId: 7, status: 'ready', coverage: 'partial', intent: 'needs_reply',
        issues: ['退款流程'], references: [{ score: 0.9, knowledgeBaseId: 'kb-a' }], createdAt: ago(1) });
    await models.ReplySuggestion.create({ accountId: 7, status: 'ready', coverage: 'none', intent: 'needs_reply',
        issues: ['发票开具'], references: [{ score: 0.9, knowledgeBaseId: 'kb-a' }], createdAt: ago(1) });
    const collect = createSignalCollector({ models });
    assert.equal(await collect({ now: NOW }), 1);
    assert.deepEqual(models.KnowledgeGapSignal.rows.map(row => [row.source, row.sourceId, row.question]),
        [['suggestion', '2:1', '发票开具']]);
});

test('mixed/partial suggestions emit gap signals only for explicit missingKnowledgeQuestions, never account checks', async () => {
    const models = fixtures();
    await models.ReplySuggestion.create({
        accountId: 7, status: 'ready', coverage: 'partial', intent: 'needs_reply',
        issues: ['退款到账了吗', '支持 JSON 导出吗'],
        caseDetail: {
            version: 2,
            caseType: 'mixed',
            questionResolutions: [
                { question: '退款到账了吗', status: 'needs_account_check', refIds: [] },
                { question: '支持 JSON 导出吗', status: 'missing_knowledge', refIds: [] },
            ],
            missingKnowledgeQuestions: ['支持 JSON 导出吗'],
        },
        references: [{ score: 0.8, knowledgeBaseId: 'kb-a' }],
        createdAt: ago(1),
    });
    await models.ReplySuggestion.create({
        accountId: 7, status: 'ready', coverage: 'none', intent: 'needs_reply',
        issues: ['查一下我订单状态'],
        caseDetail: {
            version: 2,
            caseType: 'account',
            questionResolutions: [{ question: '查一下我订单状态', status: 'needs_account_check', refIds: [] }],
        },
        references: [],
        createdAt: ago(1),
    });
    // Degraded v2 suggestion (empty resolutions / analysisIncomplete) must NEVER fall back to reporting raw issues as KB gaps.
    await models.ReplySuggestion.create({
        accountId: 7, status: 'ready', coverage: 'none', intent: 'needs_reply',
        issues: ['Help：Raw English fallback snippet'],
        caseDetail: {
            version: 2,
            caseType: 'knowledge',
            analysisIncomplete: true,
        },
        references: [],
        createdAt: ago(1),
    });
    const collect = createSignalCollector({ models });
    assert.equal(await collect({ now: NOW }), 1);
    assert.deepEqual(models.KnowledgeGapSignal.rows.map(row => [row.source, row.sourceId, row.question, row.knowledgeBaseId]),
        [['suggestion', '1:1', '支持 JSON 导出吗', 'kb-a']]);
});

test('grouping JSON accepts fences and prose but rejects invalid, incomplete, duplicate and foreign assignments', () => {
    const signals = [{ id: '1' }, { id: '2' }];
    const topics = [{ id: '3' }];
    const valid = { assignments: [{ signalId: '1', topicId: '3' }, { signalId: '2', newTopic: { title: '发票', suggestedFileName: '01-发票.md' } }] };
    for (const text of [JSON.stringify(valid), '```json\n' + JSON.stringify(valid) + '\n```', '整理如下：\n' + JSON.stringify(valid) + '\n完成']) {
        assert.equal(parseAssignments(text, signals, topics, ['01-发票.md']).length, 2);
    }
    for (const value of [{ assignments: [] }, { assignments: [{ signalId: '1', topicId: '3' }, { signalId: '1', topicId: '3' }] },
        { assignments: [{ signalId: '1', topicId: '999' }, valid.assignments[1]] },
        { assignments: [{ signalId: '1', topicId: '3' }, { signalId: '2', newTopic: { title: '发票', suggestedFileName: 'invented.md' } }] }]) {
        assert.throws(() => parseAssignments(JSON.stringify(value), signals, topics, ['01-发票.md']), /AI 整理结果/);
    }
    assert.throws(() => parseAssignments('```json\n{broken}\n```', signals, topics), /有效 JSON/);
});

test('one run merges questions, counts signals within 30 days, caps samples at five, then expires stale counts', async () => {
    const models = fixtures();
    for (let i = 0; i < 7; i += 1) await models.KnowledgeGapSignal.create({ knowledgeBaseId: 'kb-a', question: `问题${i}`, sourceId: String(i), createdAt: ago(1) });
    const generate = async ({ signals }) => signals.map(row => ({ signalId: row.id, newTopic: { title: '发票', suggestedFileName: null } }));
    const service = createGroupingService({ models, generate });
    assert.deepEqual(await service.group({ now: NOW }), { processed: 7, failedBatches: 0 });
    assert.equal(models.KnowledgeGapTopic.rows.length, 1);
    assert.equal(models.KnowledgeGapTopic.rows[0].signalCount, 7);
    assert.equal(models.KnowledgeGapTopic.rows[0].sampleQuestions.length, 5);
    assert.equal((await service.group({ now: NOW })).processed, 0);
    assert.equal(models.KnowledgeGapTopic.rows[0].signalCount, 7);
    await service.group({ now: new Date(NOW.getTime() + WINDOW_MS) });
    assert.equal(models.KnowledgeGapTopic.rows[0].signalCount, 0);
    assert.deepEqual(models.KnowledgeGapTopic.rows[0].sampleQuestions, []);
});

test('grouping takes at most 200 signals total across KBs and excludes expired signals', async () => {
    const models = fixtures();
    await models.KnowledgeGapSignal.create({ knowledgeBaseId: 'kb-a', question: 'old', sourceId: 'old', createdAt: ago(31) });
    for (let i = 0; i < 205; i += 1) await models.KnowledgeGapSignal.create({ knowledgeBaseId: i % 2 ? 'kb-a' : 'kb-b', question: `问题${i}`, sourceId: String(i), createdAt: ago(1) });
    let modelCount = 0;
    let calls = 0;
    const service = createGroupingService({ models, generate: async ({ signals, topics }) => {
        modelCount += signals.length;
        calls += 1;
        // Later batches reuse the topic the first batch of the same knowledge base created.
        const existing = topics[0];
        return signals.map(row => (existing ? { signalId: row.id, topicId: existing.id }
            : { signalId: row.id, newTopic: { title: '同名不同知识库', suggestedFileName: null } }));
    } });
    assert.equal((await service.group({ now: NOW })).processed, 200);
    assert.equal(modelCount, 200);
    assert.equal(calls, 6);
    assert.equal(models.KnowledgeGapTopic.rows.length, 2);
    assert.equal(models.KnowledgeGapSignal.rows.filter(row => row.topicId === null).length, 6);
});

test('grouping resolves candidate files from numeric QA-message and suggestion source ids', async () => {
    const models = fixtures();
    await models.KnowledgeQaMessage.create({ id: '123', references: [{ knowledgeBaseId: 'kb-a', title: '01-手册.md' }] });
    await models.ReplySuggestion.create({ id: '45', references: [{ knowledgeBaseId: 'kb-a', title: '02-案例.md' }] });
    await models.KnowledgeGapSignal.create({ knowledgeBaseId: 'kb-a', source: 'low_score', sourceId: '123:1', question: '如何开票', createdAt: ago(1) });
    await models.KnowledgeGapSignal.create({ knowledgeBaseId: 'kb-a', source: 'suggestion', sourceId: '45:1', question: '如何退款', createdAt: ago(1) });
    await models.KnowledgeGapSignal.create({ knowledgeBaseId: 'kb-a', source: 'suggestion', sourceId: 'gone:2', question: '过期来源', createdAt: ago(1) });
    const seen = [];
    const service = createGroupingService({ models, generate: async ({ signals, candidateFiles }) => {
        seen.push(candidateFiles);
        return signals.map(row => ({ signalId: row.id, newTopic: { title: '主题', suggestedFileName: null } }));
    } });
    assert.deepEqual(await service.group({ now: NOW }), { processed: 3, failedBatches: 0 });
    assert.deepEqual(seen, [['01-手册.md', '02-案例.md']]);
    assert.equal(models.KnowledgeGapSignal.rows.filter(row => row.topicId !== null).length, 3);
});

test('a failed batch is skipped and counted while the other batches persist', async () => {
    const models = fixtures();
    for (let i = 0; i < 85; i += 1) await models.KnowledgeGapSignal.create({ knowledgeBaseId: 'kb-a', question: `问题${i}`, sourceId: String(i), createdAt: ago(1) });
    const errors = [];
    let calls = 0;
    const service = createGroupingService({ models, logger: { error: (...args) => errors.push(args) }, generate: async ({ signals }) => {
        calls += 1;
        if (calls === 2) throw new Error('AI 整理结果未覆盖全部信号，请重新整理');
        return signals.map(row => ({ signalId: row.id, newTopic: { title: `主题${calls}`, suggestedFileName: null } }));
    } });
    assert.deepEqual(await service.group({ now: NOW }), { processed: 45, failedBatches: 1 });
    assert.equal(models.KnowledgeGapSignal.rows.filter(row => row.topicId === null).length, 40);
    assert.equal(errors.length, 1);
    assert.equal(errors[0][1], 'AI 整理结果未覆盖全部信号，请重新整理');
});

test('a deferred provider stops the run at the first failed batch', async () => {
    const models = fixtures();
    for (let i = 0; i < 45; i += 1) await models.KnowledgeGapSignal.create({ knowledgeBaseId: 'kb-a', question: `问题${i}`, sourceId: String(i), createdAt: ago(1) });
    const deferred = Object.assign(new Error('busy'), { deferred: true });
    let calls = 0;
    const service = createGroupingService({ models, logger: { error() {} }, generate: async () => { calls += 1; throw deferred; } });
    await assert.rejects(service.group({ now: NOW }), error => error === deferred);
    assert.equal(calls, 1);
    assert.equal(models.KnowledgeGapSignal.rows.every(row => row.topicId === null), true);
});

test('resolved topic reopens only for signals newer than its stable resolution timestamp', async () => {
    const models = fixtures();
    const topic = await models.KnowledgeGapTopic.create({ knowledgeBaseId: 'kb-a', title: '发票', status: 'resolved', resolvedAt: ago(2), lastSeenAt: ago(3) });
    await models.KnowledgeGapSignal.create({ knowledgeBaseId: 'kb-a', question: '较早事件延后收集', createdAt: ago(3), sourceId: '1' });
    const service = createGroupingService({ models, generate: async ({ signals }) => signals.map(row => ({ signalId: row.id, topicId: topic.id })) });
    await service.group({ now: NOW });
    assert.equal(topic.status, 'resolved');
    assert.deepEqual(topic.resolvedAt, ago(2));
    await models.KnowledgeGapSignal.create({ knowledgeBaseId: 'kb-a', question: '新问题', createdAt: ago(1), sourceId: '2' });
    await service.group({ now: NOW });
    assert.equal(topic.status, 'open');
    assert.equal(topic.signalCount, 2);
});

test('topics ignored during provider work are not changed and signals remain unassigned', async () => {
    const models = fixtures();
    const topic = await models.KnowledgeGapTopic.create({ knowledgeBaseId: 'kb-a', title: '发票' });
    const signal = await models.KnowledgeGapSignal.create({ knowledgeBaseId: 'kb-a', question: '问题', sourceId: '1' });
    const service = createGroupingService({ models, generate: async () => { await topic.update({ status: 'ignored' }); return [{ signalId: signal.id, topicId: topic.id }]; } });
    assert.equal((await service.group({ now: NOW })).processed, 0);
    assert.equal(signal.topicId, null);
    assert.equal(topic.status, 'ignored');
});

test('provider is scheduled as background deferred knowledge workload with usage recording', async () => {
    let invocation;
    const usages = [];
    const generate = createGroupingGenerator({ getAiConfig: () => ({}), scheduler: {
        resolveConfiguredFeatureCandidates: (_, key, options) => { assert.equal(key, 'knowledge'); assert.deepEqual(options.fallbackFeatureKeys, ['polish']); return [{ provider: { id: 'p' }, model: 'm' }]; },
        runFeature: async (feature, options) => { invocation = [feature, options]; return options.run({ provider: { id: 'p' }, model: 'm' }); },
    }, providerCall: async () => ({ text: '{"assignments":[{"signalId":"1","newTopic":{"title":"发票"}}]}', usage: { prompt_tokens: 10, completion_tokens: 5 } }),
    recordUsage: async usage => usages.push(usage) });
    assert.equal((await generate({ signals: [{ id: '1', question: '发票' }], topics: [], candidateFiles: [] })).length, 1);
    assert.equal(invocation[0], 'knowledge_gap');
    assert.equal(invocation[1].disabledMode, 'defer');
    assert.equal(usages[0].totalTokens, 15);
    const runtime = require('../services/workloadScheduler').getFeatureRuntime('knowledge_gap');
    assert.equal(runtime.lane, 'background_automatic');
    assert.equal(runtime.deferred, true);
    assert.equal(runtime.waitBudgetMs, 0);
});

test('manual job deduplicates in flight and exposes deferred/failure', async () => {
    const models = fixtures();
    const errors = [];
    let release;
    const service = createKnowledgeGapService({ models, enabled: () => true, now: () => NOW,
        collector: async () => {}, grouper: { group: () => new Promise((_, reject) => { release = reject; }) }, logger: { error: (...args) => errors.push(args) } });
    assert.deepEqual(service.start(), { status: 'running' });
    assert.deepEqual(service.start(), { status: 'already_running' });
    await new Promise(resolve => setImmediate(resolve));
    release(Object.assign(new Error('capacity'), { deferred: true }));
    await service.waitForRun();
    assert.equal((await service.list()).grouping.status, 'deferred');
    assert.equal(errors.length, 1);
    service.start();
    await new Promise(resolve => setImmediate(resolve));
    release(new Error('broken'));
    await service.waitForRun();
    assert.equal((await service.list()).grouping.status, 'failed');
});

test('provider deferral preserves pending work while expiring existing topic counts', async () => {
    const models = fixtures();
    const topic = await models.KnowledgeGapTopic.create({ knowledgeBaseId: 'kb-a', title: '历史问题', signalCount: 1 });
    await models.KnowledgeGapSignal.create({ knowledgeBaseId: 'kb-a', topicId: topic.id, question: '历史问题', sourceId: 'old', createdAt: ago(31) });
    const signal = await models.KnowledgeGapSignal.create({ knowledgeBaseId: 'kb-a', question: '待处理问题', sourceId: 'new', createdAt: ago(1) });
    const deferred = Object.assign(new Error('busy'), { deferred: true });
    const service = createGroupingService({ models, generate: async () => { throw deferred; } });
    await assert.rejects(service.group({ now: NOW }), error => error === deferred);
    assert.equal(signal.topicId, null);
    assert.equal(topic.signalCount, 0);
});

test('two grouping runs observing the same batch cannot assign its signals twice', async () => {
    const models = fixtures();
    let transactionTail = Promise.resolve();
    models.sequelize.transaction = run => {
        const work = transactionTail.then(() => run({}));
        transactionTail = work;
        return work;
    };
    await models.KnowledgeGapSignal.create({ knowledgeBaseId: 'kb-a', question: '问题', sourceId: '1' });
    let release;
    const bothLoaded = new Promise(resolve => { release = resolve; });
    let calls = 0;
    const generate = async ({ signals }) => {
        calls += 1;
        if (calls === 2) release();
        await bothLoaded;
        return signals.map(row => ({ signalId: row.id, newTopic: { title: '问题主题', suggestedFileName: null } }));
    };
    const service = createGroupingService({ models, generate });
    const results = await Promise.all([service.group({ now: NOW }), service.group({ now: NOW })]);
    assert.equal(results.reduce((sum, result) => sum + result.processed, 0), 1);
    assert.equal(models.KnowledgeGapTopic.rows.length, 1);
    assert.equal(models.KnowledgeGapTopic.rows[0].signalCount, 1);
});

test('published revision linking validates KB/state, preserves timestamp and leaves newer signals open', async () => {
    const models = fixtures();
    const topic = await models.KnowledgeGapTopic.create({ knowledgeBaseId: 'kb-a', title: '发票' });
    const revision = await models.KnowledgeDocumentRevision.create({ knowledgeBaseId: 'kb-a', status: 'draft', publishedAt: null });
    const service = createKnowledgeGapService({ models, now: () => NOW });
    await assert.rejects(service.change(topic.id, 'link-revision', 1, revision.id), { statusCode: 409 });
    await revision.update({ status: 'published', publishedAt: ago(2), knowledgeBaseId: 'kb-b' });
    await assert.rejects(service.change(topic.id, 'link-revision', 1, revision.id), { statusCode: 409 });
    await revision.update({ knowledgeBaseId: 'kb-a' });
    const linked = await service.change(topic.id, 'link-revision', 1, revision.id);
    assert.equal(linked.status, 'resolved');
    assert.equal(linked.resolvedRevisionId, String(revision.id));
    assert.deepEqual(linked.resolvedAt, ago(2));
    await models.KnowledgeGapSignal.create({ knowledgeBaseId: 'kb-a', topicId: topic.id, question: '新问题', createdAt: ago(1) });
    assert.equal((await service.change(topic.id, 'link-revision', 1, revision.id)).status, 'open');
    const resolved = await service.change(topic.id, 'resolve', 1);
    assert.deepEqual(resolved.resolvedAt, NOW);
    assert.equal(resolved.resolvedRevisionId, null);
    assert.equal((await service.change(topic.id, 'ignore', 1)).status, 'ignored');
    assert.equal((await service.change(topic.id, 'reopen', 1)).status, 'open');
    await assert.rejects(service.change('bad', 'resolve', 1), { statusCode: 400 });
    await assert.rejects(service.list({ status: 'bad' }), { statusCode: 400 });
});

test('schedule observes both flags and explicitly runs at 03:00 Shanghai', () => {
    assert.equal(gapEnabled({ KNOWLEDGE_ENABLED: 'true' }), true);
    assert.equal(gapEnabled({ KNOWLEDGE_ENABLED: 'false' }), false);
    assert.equal(gapEnabled({ KNOWLEDGE_ENABLED: 'true', KNOWLEDGE_GAP_ENABLED: 'false' }), false);
    let scheduled;
    let started = 0;
    const task = {};
    const cron = { schedule: (...args) => { scheduled = args; return task; } };
    assert.equal(scheduleKnowledgeGaps({ cron, env: { KNOWLEDGE_ENABLED: 'true' }, getService: () => ({ start: () => { started += 1; } }) }), task);
    assert.equal(scheduled[0], '0 3 * * *');
    assert.deepEqual(scheduled[2], { timezone: 'Asia/Shanghai' });
    scheduled[1]();
    assert.equal(started, 1);
    assert.equal(scheduleKnowledgeGaps({ cron, env: {} }), null);
});

test('feedback requires chat and email view permission, operational mail and a completed answer', async () => {
    const models = fixtures();
    const message = await models.KnowledgeQaMessage.create({ emailId: 11, status: 'completed' });
    const save = createFeedbackService({ models });
    const chatOnly = { ...agent, authorization: { ...agent.authorization, effectivePermissionKeys: ['knowledge:chat:use'] } };
    await assert.rejects(save({ id: message.id, user: chatOnly, value: 'down' }), { statusCode: 403 });
    const emailOnly = { ...agent, authorization: { ...agent.authorization, effectivePermissionKeys: ['email:view'] } };
    await assert.rejects(save({ id: message.id, user: emailOnly, value: 'down' }), { statusCode: 403 });
    assert.deepEqual(await save({ id: message.id, user: agent, value: 'down', reason: ' 手册没有 ' }),
        { id: message.id, feedback: 'down', feedbackReason: '手册没有', feedbackBy: agent.id });
    assert.equal((await save({ id: message.id, user: root, value: 'up' })).feedbackReason, null);
    await assert.rejects(save({ id: message.id, user: agent, value: 'bad' }), { statusCode: 400 });
    await assert.rejects(save({ id: message.id, user: agent, value: 'down', reason: 'x'.repeat(33) }), { statusCode: 400 });
    await assert.rejects(save({ id: '1x', user: agent, value: 'down' }), { statusCode: 400 });
    await assert.rejects(save({ id: '999', user: agent, value: 'down' }), { statusCode: 404 });
    await message.update({ status: 'failed' });
    await assert.rejects(save({ id: message.id, user: agent, value: 'down' }), { statusCode: 409 });
    await message.update({ status: 'completed' });
    models.Email.rows[0].MailAccount.removedAt = NOW;
    await assert.rejects(save({ id: message.id, user: agent, value: 'down' }), { status: 409, code: 'ACCOUNT_REMOVED' });
});
