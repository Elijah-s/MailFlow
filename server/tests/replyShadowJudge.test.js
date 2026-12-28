'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Op } = require('sequelize');
const { createShadowJudge, INTERVAL_MS, JUDGE_SYSTEM_PROMPT } = require('../services/replySuggestions/shadowJudge');
const { createPipeline } = require('../services/replySuggestions/pipeline');

const NOW = new Date('2026-10-22T12:00:00.000Z');
// Build the row from real pipeline output so the judge is tested against the shape the worker stores.
async function pipelineCaseDetail() {
    const pipeline = createPipeline({
        catalog: { get: async () => '' },
        models: {
            sequelize: { query: async () => [] },
            KnowledgeMailboxSource: { findOne: async () => ({ enabled: true, knowledgeBaseIds: ['kb'] }) },
            EmailCategory: { findAll: async () => [{ name: '使用' }] },
            DisputeQueryLog: { findOne: async () => null },
        },
        getThreadSummary: async () => null,
        findCases: async () => [],
        searchClient: { search: async () => [{ id: 'x', content: '打开创作页面即可。', title: '09-操作手册.md', knowledgeBaseId: 'kb', score: .9 }] },
        generate: async () => ({ text: JSON.stringify({
            caseType: 'knowledge',
            questionResolutions: [{ id: 'q1', status: 'answered', refIds: [1], answerZh: '请打开创作页面。' }],
        }) }),
        generateLight: async ({ stage }) => ({ text: stage === 'issues'
            ? JSON.stringify({ stage: 'new', questions: [{ k: '如何创建项目', q: '如何创建项目' }] })
            : JSON.stringify({ category: '使用', risk: 'low', confidence: .9 }) }),
    });
    const result = await pipeline.run({ email: { id: 10, accountId: 3, subject: 'Help', body: 'How do I create a project?',
        from: 'customer@example.com', receivedAt: '2026-10-20T00:00:00.000Z' } });
    return result.caseDetail;
}

function row(id, emailId, overrides = {}) {
    return { id, emailId, status: 'ready', outcomeAt: NOW, shadowJudgement: null,
        caseDetail: { version: 2, caseType: 'knowledge', mustCheck: [], conditionalReplies: [], basis: [], notes: '', replyZh: '请打开创作页面。' },
        references: [{ n: 1, title: '手册', excerpt: '打开创作页面即可。' }], ...overrides };
}
function setup(rows, { replies = {}, failEmailId = null } = {}) {
    const queries = [], updates = [], calls = [], errors = [];
    const models = {
        ReplySuggestion: {
            findAll: async options => { queries.push(options); return rows; },
            update: async (values, options) => { updates.push({ values, options }); return [1]; },
        },
        Email: {
            findAll: async ({ where }) => replies[where.replyTo] || [],
            findByPk: async id => ({ id, body: `Customer message ${id}` }),
        },
    };
    const generate = async ({ messages, emailId }) => {
        calls.push({ messages, emailId });
        if (failEmailId === emailId) throw new Error('provider failed');
        if (messages[0].content.includes('专业翻译')) return { text: `中文回复 ${emailId}` };
        return { text: JSON.stringify({ sameHandling: 'yes', inventedFacts: false, overAnswer: false, usableWithSmallEdits: true, reason: '同一处理' }) };
    };
    return { models, generate, queries, updates, calls, errors,
        judge: createShadowJudge({ models, generate, now: () => NOW, enabled: () => true, logger: { error: (...args) => errors.push(args) } }) };
}

test('shadow judge picks only ready v2 rows with an outcome, no judgement and a sent agent reply', async () => {
    const f = setup([row('1', 10), row('2', 11)], { replies: { 10: [{ id: 100, replyTo: 10, direction: 'outgoing', body: 'Open the create page.', sentAt: NOW }] } });
    await f.judge.runOnce();
    const where = f.queries[0].where;
    assert.equal(where.status, 'ready');
    assert.equal(where.outcomeAt[Op.ne], null);
    assert.equal(where.shadowJudgement[Op.is], null);
    assert.deepEqual(where.caseDetail[Op.contains], { version: 2 });
    assert.ok(where.createdAt[Op.gte] instanceof Date);
    assert.equal(f.queries[0].limit, 20);
    assert.equal(f.calls.length, 2);
    assert.equal(f.updates.length, 1);
    assert.equal(f.updates[0].options.where.id, '1');
    assert.equal(f.updates[0].values.shadowJudgement.sameHandling, 'yes');
    assert.equal(f.updates[0].values.shadowJudgement.usableWithSmallEdits, true);
    assert.equal(f.updates[0].values.shadowJudgement.inventedFacts, false);
    assert.equal(f.updates[0].values.shadowJudgement.judgedAt, NOW);
});

test('a v2 knowledge row built by the pipeline hands its Chinese draft to the judge', async () => {
    const caseDetail = await pipelineCaseDetail();
    assert.equal(caseDetail.replyZh, '请打开创作页面。');
    const f = setup([row('1', 10, { caseDetail })],
        { replies: { 10: [{ id: 100, replyTo: 10, direction: 'outgoing', body: 'Open the create page.', sentAt: NOW }] } });
    await f.judge.runOnce();
    const judge = f.calls.find(call => call.messages[0].content.includes('客服质量评估员'));
    assert.match(judge.messages[1].content, /待评估草稿（知识类）：\n请打开创作页面。/);
    assert.doesNotMatch(judge.messages[1].content, /（空）/);
    assert.equal(f.updates.length, 1);
});
test('one row failing does not stop later rows', async () => {
    const f = setup([row('1', 10), row('2', 11)], { failEmailId: 10,
        replies: { 10: [{ id: 100, replyTo: 10, direction: 'outgoing', body: 'First', sentAt: NOW }],
            11: [{ id: 101, replyTo: 11, direction: 'outgoing', body: 'Second', sentAt: NOW }] } });
    await f.judge.runOnce();
    assert.equal(f.updates.length, 1);
    assert.equal(f.updates[0].options.where.id, '2');
    assert.equal(f.errors.length, 1);
});
test('the judge prompt states the invented-fact rule and the account branch rule', async () => {
    const f = setup([row('1', 10)], { replies: { 10: [{ id: 100, replyTo: 10, direction: 'outgoing', body: 'Try the menu', sentAt: NOW }] } });
    await f.judge.runOnce();
    const judgeCall = f.calls.find(call => call.messages[0].content.includes('客服质量评估员'));
    assert.equal(judgeCall.messages[0].content, JUDGE_SYSTEM_PROMPT);
    assert.match(JUDGE_SYSTEM_PROMPT, /与知识库摘录或客服手册的说法相矛盾/);
    assert.match(JUDGE_SYSTEM_PROMPT, /未经核实的账户、付款、订阅或订单状态/);
    assert.match(JUDGE_SYSTEM_PROMPT, /客服没有提到但手册里正确的信息不算编造/);
    assert.match(JUDGE_SYSTEM_PROMPT, /“需核实”清单本身不算过度回答，也不算编造/);
    assert.match(judgeCall.messages[1].content, /知识库摘录：\n\[1\] 手册/);
});
test('translation uses the light generator and judgement uses the main generator', async () => {
    const models = {
        ReplySuggestion: { findAll: async () => [row('1', 10)], update: async () => [1] },
        Email: {
            findAll: async () => [{ id: 100, replyTo: 10, direction: 'outgoing', body: 'Open the create page.', sentAt: NOW }],
            findByPk: async id => ({ id, body: `Customer message ${id}` }),
        },
    };
    const calls = [];
    const main = async ({ messages }) => {
        calls.push(['main', messages[0].content]);
        return { text: JSON.stringify({ sameHandling: 'yes', inventedFacts: false, overAnswer: false, usableWithSmallEdits: true, reason: '同一处理' }) };
    };
    const light = async ({ messages }) => {
        calls.push(['light', messages[0].content]);
        return { text: '中文回复' };
    };
    const judge = createShadowJudge({ models, generate: main, generateLight: light, now: () => NOW,
        enabled: () => true, logger: { error() {} } });
    await judge.runOnce();
    assert.deepEqual(calls.map(([kind]) => kind), ['light', 'main']);
    assert.match(calls[0][1], /专业翻译/);
    assert.equal(calls[1][1], JUDGE_SYSTEM_PROMPT);
});
test('shadow judge polls every 30 minutes and stops cleanly', async () => {
    let callback, cleared = false;
    const judge = createShadowJudge({ models: { ReplySuggestion: { findAll: async () => [] }, Email: {} },
        generate: async () => ({ text: '{}' }), enabled: () => true, logger: { error() {} },
        setIntervalFn: (run, interval) => { callback = run; assert.equal(interval, INTERVAL_MS); return { unref() {} }; },
        clearIntervalFn: () => { cleared = true; } });
    assert.equal(INTERVAL_MS, 1800000);
    judge.start();
    await judge.runOnce();
    await judge.stop();
    assert.equal(typeof callback, 'function');
    assert.equal(cleared, true);
});
