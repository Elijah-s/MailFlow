'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fixtures, NOW } = require('./helpers/replySuggestions');
const { pendingValues } = require('../services/replySuggestions/repeatedContact');
const { createWorker, dayStart } = require('../services/replySuggestions/worker');
const { createPipeline } = require('../services/replySuggestions/pipeline');
const { createEnqueue } = require('../services/replySuggestions/enqueue');
const { isEnabled } = require('../services/replySuggestions/config');
const { createSignalCollector } = require('../services/knowledgeGap/signals');
const emailSender = require('../services/emailSender');
const replyService = require('../services/replyService');
const outboundSendService = require('../services/outboundSendService');

const RESULT = { issues: ['如何登录'], references: [{ n: 1, id: 'a', title: '登录手册', score: 0.9, knowledgeBaseId: 'kb-a' }],
    chineseAnswer: '处理建议：登录[1]\n参考话术：请登录。', customerDraft: 'Please sign in.\nSupport',
    coverage: 'full', riskLevel: 'low', predictedCategory: 'account', confidence: 0.9, customerLanguage: 'en', intent: 'needs_reply' };

function noSend(t) {
    const reply = t.mock.method(emailSender, 'sendReply', () => { throw new Error('Sending is forbidden'); });
    const forward = t.mock.method(emailSender, 'sendForward', () => { throw new Error('Sending is forbidden'); });
    const persist = t.mock.method(replyService, 'sendReplyAndPersist', () => { throw new Error('Sending is forbidden'); });
    const outbound = t.mock.method(outboundSendService, 'executeOutboundSend', () => { throw new Error('Sending is forbidden'); });
    t.after(() => { for (const spy of [reply, forward, persist, outbound]) assert.equal(spy.mock.callCount(), 0); });
}

async function dueRow(models, email) {
    const values = pendingValues(email, NOW);
    return models.ReplySuggestion.create({ ...values, notBefore: new Date(NOW.getTime() - 1000) });
}

async function setup(values = {}) {
    const models = fixtures();
    const email = await models.Email.create({ id: 11, receivedAt: new Date(NOW.getTime() - 11 * 60 * 1000), ...values });
    const row = await dueRow(models, email);
    return { models, email, row };
}

function workerFor(models, overrides = {}) {
    return createWorker({ models, enabled: () => true, now: () => NOW, logger: { error() {} }, pipeline: async () => RESULT, ...overrides });
}

test('global switch defaults off and only explicitly enables knowledge plus suggestions', () => {
    assert.equal(isEnabled({}), false);
    assert.equal(isEnabled({ AI_REPLY_SUGGESTIONS_ENABLED: 'true' }), false);
    assert.equal(isEnabled({ KNOWLEDGE_ENABLED: 'true', AI_REPLY_SUGGESTIONS_ENABLED: 'true' }), true);
    assert.equal(dayStart(new Date('2026-10-14T17:00:00Z')).toISOString(), '2026-10-14T16:00:00.000Z');
});

for (const [reason, emailValues, configure] of [
    ['spam', { folder: 'Spam' }], ['spam', { spamAnalysisResult: { isLegitimate: false } }],
    ['automated_sender', { from: 'Robot <no-reply@example.test>' }],
    ['automated_sender', { from: 'mailer-daemon@example.test' }], ['automated_sender', { from: 'bounce@example.test' }],
    ['empty', { subject: '', body: '', htmlBody: '<p> </p>' }],
    ['disabled', {}, models => { models.ReplySuggestionSettings.rows[0].suggestionsEnabled = false; }],
    ['disabled', {}, models => { models.MailAccount.rows[0].removedAt = NOW; }],
    ['disabled', {}, models => { models.MailAccount.rows[0].isActive = false; }],
    ['handled', { handlingStatus: 'replied_closed' }],
]) {
    test(`worker skips ${reason} (${JSON.stringify(emailValues)}) without AI or send`, async t => {
        noSend(t);
        const { models, row } = await setup(emailValues);
        configure?.(models);
        let calls = 0;
        await workerFor(models, { pipeline: async () => { calls++; return RESULT; } }).runOnce();
        assert.equal(calls, 0);
        assert.equal(row.status, 'skipped');
        assert.equal(row.skipReason, reason);
    });
}

test('real worker and real pipeline use fake AI/retrieval to persist a cited draft and never send', async t => {
    noSend(t);
    const { models, row } = await setup();
    let aiCalls = 0;
    const pipeline = createPipeline({ models, catalog: { get: async () => '' }, getThreadSummary: async () => null,
        searchClient: { search: async () => [{ id: 'a', title: '登录手册', content: '请登录账户。', score: 0.9, knowledgeBaseId: 'kb-a' }] },
        generate: async ({ messages }) => {
            aiCalls++;
            const prompt = messages[0].content;
            if (prompt.includes('判断客户邮件')) return { text: JSON.stringify({ intent: 'needs_reply', category: 'account', risk: 'low', coverage: 'full', confidence: 0.9, language: 'en' }) };
            if (prompt.includes('客户必须得到回答的具体问题')) return { text: '```json\n{"conversationStage":"new","questions":[{"id":"q1","question":"如何登录","needsAccountCheck":false,"searchQueries":["如何登录"]}]}\n```' };
            return { text: '```json\n{"caseType":"knowledge","questionResolutions":[{"id":"q1","question":"如何登录","status":"answered","refIds":[1],"answerZh":"请登录账户。"}],"replyZh":"请登录账户。","basis":["知识库: 登录手册"]}\n```' };
        } });
    await workerFor(models, { pipeline: pipeline.run }).runOnce();
    assert.equal(aiCalls, 3);
    assert.equal(row.status, 'ready');
    assert.equal(row.customerDraft, null);
    assert.equal(row.chineseAnswer, '请登录账户。');
    assert.equal(row.caseDetail.version, 2);
    assert.equal(row.caseDetail.caseType, 'knowledge');
    assert.equal(row.intent, 'needs_reply');
    assert.equal(row.coverage, 'full');
    assert.equal(row.references[0].knowledgeBaseId, 'kb-a');
    assert.equal(row.attempts, 1);
    assert.equal(row.startedAt, NOW);
});

test('cap admits only actual work, counts prior executed merged rows, and pending rows do not consume all slots', async t => {
    noSend(t);
    const { models, row } = await setup();
    models.ReplySuggestionSettings.rows[0].dailyCap = 2;
    await models.ReplySuggestion.create({ accountId: 7, emailId: 1, customerKey: 'old@test', status: 'merged', startedAt: NOW });
    const other = await models.Email.create({ id: 12, from: 'other@test', receivedAt: new Date(NOW.getTime() - 11 * 60 * 1000) });
    const otherRow = await dueRow(models, other);
    let calls = 0;
    await workerFor(models, { pipeline: async () => { calls++; return RESULT; } }).runOnce();
    assert.equal(calls, 1);
    assert.equal(row.status, 'ready');
    assert.equal(otherRow.skipReason, 'cap');
});

test('retryable failures get exactly two retries; terminal failure and deferred work never send', async t => {
    noSend(t);
    const { models, row } = await setup();
    let time = NOW;
    let calls = 0;
    const worker = workerFor(models, { now: () => time, pipeline: async () => {
        calls++;
        throw Object.assign(new Error('upstream timeout'), { retryable: true });
    } });
    for (let index = 0; index < 3; index++) { await worker.runOnce(); time = new Date(time.getTime() + 60000); }
    await worker.runOnce();
    assert.equal(calls, 3);
    assert.equal(row.status, 'failed');
    assert.equal(row.attempts, 3);
    assert.match(row.error, /建议生成失败/);
    const another = await setup();
    await workerFor(another.models, { pipeline: async () => { throw Object.assign(new Error('busy'), { deferred: true }); } }).runOnce();
    assert.equal(another.row.status, 'pending');
    assert.equal(another.row.attempts, 0);
});

test('a retry crosses midnight using its original reserved budget and does not rewrite startedAt', async t => {
    noSend(t);
    const { models, row } = await setup();
    row.attempts = 1;
    row.startedAt = new Date(NOW - 86400000);
    models.ReplySuggestionSettings.rows[0].dailyCap = 0;
    await workerFor(models).runOnce();
    assert.equal(row.status, 'ready');
    assert.equal(row.startedAt.getTime(), NOW.getTime() - 86400000);
});

test('follow-up arrivals merge into one pending row and wait for the settle window before one AI call', async t => {
    noSend(t);
    const { models, row } = await setup();
    const email2 = await models.Email.create({ id: 12, body: 'How to change password?', receivedAt: new Date(NOW - 160000) });
    const row2 = await dueRow(models, email2);
    const email3 = await models.Email.create({ id: 13, body: email2.body, receivedAt: new Date(NOW - 150000) });
    const row3 = await dueRow(models, email3);
    const inputs = [];
    await workerFor(models, { pipeline: async input => { inputs.push(input); return RESULT; } }).runOnce();
    assert.equal(inputs.length, 0);
    assert.equal(row.status, 'merged');
    assert.equal(row2.status, 'pending');
    assert.equal(row2.notBefore.getTime(), email2.receivedAt.getTime() + 10 * 60 * 1000);
    assert.equal(row3.skipReason, 'duplicate');
    assert.equal(row3.mergedIntoId, row2.id);

    const settled = new Date(NOW.getTime() + 10 * 60 * 1000);
    await workerFor(models, { now: () => settled, pipeline: async input => { inputs.push(input); return RESULT; } }).runOnce();
    assert.equal(inputs.length, 1);
    assert.deepEqual(inputs[0].relatedEmails.map(email => email.id), [11, 12]);
    assert.equal(row2.status, 'ready');
});

test('newer mail during AI execution merges the running row; provider completion cannot revive it', async t => {
    noSend(t);
    const { models, row } = await setup();
    await workerFor(models, { pipeline: async () => {
        const newer = await models.Email.create({ id: 12, body: 'A new question', receivedAt: NOW });
        await createEnqueue({ models, enabled: () => true, now: () => NOW })(newer);
        return RESULT;
    } }).runOnce();
    assert.equal(row.status, 'merged');
    assert.equal(row.customerDraft, undefined);
    assert.equal(models.ReplySuggestion.rows[1].status, 'pending');
});

test('manual generation for an email outside the seven-day window runs on that email alone', async t => {
    noSend(t);
    const models = fixtures();
    const email = await models.Email.create({ id: 11, receivedAt: new Date(NOW - 8 * 86400000) });
    await models.Email.create({ id: 12, body: 'A new question', receivedAt: new Date(NOW - 60000) });
    const enqueue = createEnqueue({ models, enabled: () => true, now: () => NOW, onEnqueued() {} });
    const row = await enqueue(email, { manual: true });
    const inputs = [];
    const worker = workerFor(models, { pipeline: async input => { inputs.push(input); return RESULT; } });
    await worker.runOnce();
    await worker.runOnce();
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0].email.id, email.id);
    assert.deepEqual(inputs[0].relatedEmails.map(item => item.id), [email.id]);
    assert.equal(row.status, 'ready');
    assert.equal(row.attempts, 1);
    assert.deepEqual(row.relatedEmailIds, [email.id]);
    assert.equal(models.ReplySuggestion.rows.length, 1);
});

test('a running suggestion finishes independently after its email leaves the seven-day window', async t => {
    noSend(t);
    const { models, email, row } = await setup({ receivedAt: new Date(NOW - 7 * 86400000 + 1000) });
    const claimedBatches = [];
    const olderEmail = await models.Email.create({ id: 10, body: 'An older question', receivedAt: new Date(NOW - 7 * 86400000 + 500) });
    const olderRow = await dueRow(models, olderEmail);
    let time = NOW;
    const worker = workerFor(models, { now: () => time, pipeline: async input => {
        claimedBatches.push(input.relatedEmails.map(item => item.id));
        time = new Date(NOW.getTime() + 2000);
        await models.Email.create({ id: 12, body: 'A new question', receivedAt: time });
        return RESULT;
    } });
    await worker.runOnce();
    assert.deepEqual(claimedBatches, [[10, email.id]]);
    assert.equal(olderRow.status, 'merged');
    assert.equal(olderRow.mergedIntoId, row.id);
    assert.equal(row.status, 'ready');
    assert.deepEqual(row.relatedEmailIds, [10, email.id]);
    assert.equal(models.ReplySuggestion.rows.length, 2);
});

test('finish keeps a merged email that leaves the seven-day window while the target stays in it', async t => {
    noSend(t);
    const { models, row: row11 } = await setup();
    const olderEmail = await models.Email.create({ id: 10, body: 'An older question', receivedAt: new Date(NOW - 7 * 86400000 + 500) });
    const row10 = await dueRow(models, olderEmail);
    let time = NOW;
    const worker = workerFor(models, { now: () => time });
    const work = await worker.claim(row11);
    assert.ok(work);
    assert.equal(row10.status, 'merged');
    assert.equal(row10.mergedIntoId, row11.id);
    assert.deepEqual(row11.relatedEmailIds, [10, 11]);

    time = new Date(NOW.getTime() + 1000);
    await worker.finish(work, RESULT);
    assert.equal(row11.status, 'ready');
    assert.deepEqual(row11.relatedEmailIds, [10, 11]);
    assert.equal(row10.status, 'merged');
});

test('same-customer concurrent worker claim skips running work and fences a replaced attempt', async t => {
    noSend(t);
    const { models, row } = await setup();
    const worker = workerFor(models);
    const [first, second] = await Promise.all([worker.claim(row), worker.claim(row)]);
    assert.ok(first);
    assert.equal(second, null);
    row.attempts++;
    await worker.finish(first, RESULT);
    assert.equal(row.status, 'running');
    assert.equal(row.customerDraft, undefined);
});

test('removal or disable during AI discards provider output and no draft is persisted', async t => {
    noSend(t);
    for (const change of [models => { models.MailAccount.rows[0].removedAt = NOW; },
        models => { models.ReplySuggestionSettings.rows[0].suggestionsEnabled = false; }]) {
        const { models, row } = await setup();
        await workerFor(models, { pipeline: async () => { change(models); return RESULT; } }).runOnce();
        assert.equal(row.status, 'skipped');
        assert.equal(row.skipReason, 'disabled');
        assert.equal(row.customerDraft, undefined);
    }
});

test('restart recovery claims stale running work and worker lifecycle polls every 15s and waits on stop', async t => {
    noSend(t);
    const { models, row } = await setup();
    row.status = 'running'; row.updatedAt = new Date(NOW - 11 * 60000); row.attempts = 1; row.startedAt = NOW;
    let callback;
    let cleared = false;
    const worker = workerFor(models, { setIntervalFn: (run, interval) => {
        callback = run; assert.equal(interval, 15000); return { unref() {} };
    }, clearIntervalFn: () => { cleared = true; } });
    worker.start();
    await worker.runOnce();
    await worker.stop();
    assert.equal(typeof callback, 'function');
    assert.equal(cleared, true);
    assert.equal(row.status, 'ready');
    assert.equal(row.attempts, 2);
});

test('no-coverage suggestions add idempotent extracted-issue gap signals; merged/duplicate/no-reply rows do not', async t => {
    noSend(t);
    const { models, row } = await setup();
    await workerFor(models, { pipeline: async () => ({ ...RESULT, coverage: 'none', customerDraft: null, references: [] }) }).runOnce();
    for (const values of [{ status: 'merged' }, { status: 'skipped', skipReason: 'duplicate' }, { intent: 'no_reply_needed' }]) {
        await models.ReplySuggestion.create({ accountId: 7, status: 'ready', coverage: 'none', intent: 'needs_reply', issues: ['excluded'], ...values });
    }
    const collect = createSignalCollector({ models });
    assert.equal(await collect({ now: NOW }), 1);
    assert.equal(await collect({ now: NOW }), 0);
    assert.equal(models.KnowledgeGapSignal.rows[0].source, 'suggestion');
    assert.equal(models.KnowledgeGapSignal.rows[0].sourceId, `${row.id}:1`);
    assert.equal(models.KnowledgeGapSignal.rows[0].question, '如何登录');
});

test('partial account suggestions no longer generate gap signals; old joined QA signals do not double-count', async () => {
    const models = fixtures();
    await models.ReplySuggestion.create({ id: '20', accountId: 7, status: 'ready', coverage: 'partial', intent: 'needs_reply',
        issues: ['登录问题', '发票问题'], references: [] });
    await models.KnowledgeQaMessage.create({ id: '30', accountId: 7, status: 'completed', mode: 'analyze', noMatch: true,
        issues: ['旧登录问题', '旧发票问题'] });
    await models.KnowledgeGapSignal.create({ source: 'no_match', sourceId: '30', question: '旧登录问题\n旧发票问题', topicId: '5' });
    const collect = createSignalCollector({ models });
    // v2 marks every account case `partial` by definition, so that suggestion is not a gap.
    assert.equal(await collect({ now: NOW }), 0);
    assert.equal(await collect({ now: NOW }), 0);
    assert.deepEqual(models.KnowledgeGapSignal.rows.map(row => row.sourceId), ['30']);
    assert.equal(models.KnowledgeGapSignal.rows[0].topicId, '5');
});

test('IMAP schedules suggestion enqueue without blocking sync and logs async failure', async t => {
    noSend(t);
    const imapSync = require('../services/imapSync');
    const scheduled = [];
    const errors = [];
    t.mock.method(console, 'error', (...args) => errors.push(args));
    let calls = 0;
    const deps = {
        scheduler: action => scheduled.push(action),
        getTranslationPreloader: () => ({ processSingleEmail() {} }),
        getThreadSummaryPreloader: () => ({ enqueueSingleEmail() {} }),
        getDisputeService: () => ({ queueDisputeCheck() {} }),
        suggestionsEnabled: () => true,
        getReplySuggestions: () => ({ enqueueForEmail: async () => { calls++; throw new Error('enqueue unavailable'); } }),
    };
    assert.equal(imapSync._internal.processIncomingEmailAutomations({ id: 11, direction: 'incoming' }, 'customer@test', deps), undefined);
    assert.equal(calls, 0);
    for (const action of scheduled) action();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 1);
    assert.equal(errors.length, 1);
    assert.match(errors[0][0], /Reply suggestion enqueue error/);
});

test('stale third attempt becomes failed instead of starting an unbounded fourth attempt', async t => {
    noSend(t);
    const { models, row } = await setup();
    row.status = 'running'; row.updatedAt = new Date(NOW - 11 * 60000); row.attempts = 3;
    let calls = 0;
    await workerFor(models, { pipeline: async () => { calls++; return RESULT; } }).runOnce();
    assert.equal(row.status, 'failed');
    assert.equal(row.attempts, 3);
    assert.equal(calls, 0);
});

test('IMAP skips dispute queueing for an unconfigured mailbox and still runs suggestions', () => {
    const imapSync = require('../services/imapSync');
    const queued = [];
    const account = { id: 6, externalCode: 'BETA' };
    const deps = {
        scheduler: () => {},
        getTranslationPreloader: () => ({ processSingleEmail() {} }),
        getThreadSummaryPreloader: () => ({ enqueueSingleEmail() {} }),
        account,
        getDisputeService: () => ({
            getDisputeConfigStatus: () => ({ configured: false }),
            queueDisputeCheck: (...args) => queued.push(args),
        }),
        suggestionsEnabled: () => false,
    };
    imapSync._internal.processIncomingEmailAutomations({ id: 11, direction: 'incoming' }, 'customer@test', deps);
    assert.deepEqual(queued, []);
});

test('IMAP keeps queueing dispute checks for a configured mailbox', () => {
    const imapSync = require('../services/imapSync');
    const queued = [];
    const account = { id: 1, externalCode: 'ALPHA' };
    const deps = {
        scheduler: () => {},
        getTranslationPreloader: () => ({ processSingleEmail() {} }),
        getThreadSummaryPreloader: () => ({ enqueueSingleEmail() {} }),
        account,
        getDisputeService: () => ({
            getDisputeConfigStatus: () => ({ configured: true }),
            queueDisputeCheck: (...args) => queued.push(args),
        }),
        suggestionsEnabled: () => false,
    };
    imapSync._internal.processIncomingEmailAutomations({ id: 12, direction: 'incoming' }, 'customer@test', deps);
    assert.deepEqual(queued, [[12, 'customer@test', { account }]]);
});

test('worker logs one safe category line and keeps the user-facing error text', async t => {
    noSend(t);
    const { models, row } = await setup();
    row.caseDetail = { version: 2 };
    const logs = [];
    const worker = workerFor(models, {
        logger: { error: (...args) => logs.push(args) },
        pipeline: async () => { throw Object.assign(new Error('private upstream detail'), { code: 'ETIMEDOUT' }); },
    });
    await worker.runOnce();

    assert.equal(row.status, 'pending');
    assert.equal(row.attempts, 1);
    assert.match(row.error, /生成暂时失败/);
    assert.equal(row.caseDetail.failureKind, 'timeout');
    assert.equal(logs.length, 1);
    assert.equal(logs[0].length, 1);
    assert.match(logs[0][0], new RegExp(`^\\[ReplySuggestions\\] row=${row.id} failed kind=timeout status=- attempt=1 retry=true$`));
});

test('worker logs a terminal upstream status without changing the Chinese error text', async t => {
    noSend(t);
    const { models, row } = await setup();
    const logs = [];
    const worker = workerFor(models, {
        logger: { error: (...args) => logs.push(args) },
        pipeline: async () => { throw Object.assign(new Error('private upstream detail'), { status: 400 }); },
    });
    await worker.runOnce();

    assert.equal(row.status, 'failed');
    assert.match(row.error, /建议生成失败/);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].length, 1);
    assert.match(logs[0][0], new RegExp(`^\\[ReplySuggestions\\] row=${row.id} failed kind=upstream_4xx status=400 attempt=1 retry=false$`));
});

test('two classification failures across worker restarts reuse one validated draft and never send',async t=>{
    noSend(t);
    const {models,row,email}=await setup();
    const stages=[];
    let time=NOW;
    let retrieved=0;
    const pipeline=createPipeline({models, catalog:{get:async()=>''},getThreadSummary:async()=>null,findCases:async()=>[],
        searchClient:{search:async()=>{ retrieved++; return []; }},
        generate:async ({stage,messages})=>{
            stages.push(stage);
            if(stage==='issues')return {text:'{"issues":["登录"]}'};
            if(stage==='draft')return {text:'{"caseType":"knowledge","replyZh":"请登录。"}'};
            const {context}=JSON.parse(messages[1].content);
            assert.equal(context.split(email.body).length,2);
            if(stages.length<5)throw Object.assign(new Error('busy'),{retryable:true});
            return {text:'{"category":"account","risk":"low","confidence":0.8}'};
        }});
    for(let pass=0;pass<3;pass++) {
        await workerFor(models,{pipeline:pipeline.run,now:()=>time}).runOnce();
        if(pass<2) {
            assert.equal(row.status,'pending');assert.ok(row.generationCheckpoint);
            assert.equal(row.chineseAnswer,undefined);
        }
        time=new Date(+time+60000);
    }
    assert.deepEqual(stages,['issues','draft','classify','classify','classify']);
    assert.equal(retrieved,1); assert.equal(row.executionGeneration,3);
    assert.equal(row.status,'ready'); assert.equal(row.generationCheckpoint,null);
});

test('worker accepts subject-only email without skipping as empty', async t => {
    noSend(t);
    const { models, row } = await setup({ subject: 'Can I use exported projects commercially?', body: '', htmlBody: '' });
    let ran = 0;
    await workerFor(models, { pipeline: async () => { ran++; return RESULT; } }).runOnce();
    assert.equal(ran, 1);
    assert.equal(row.status, 'ready');
});

test('manual trigger stays locked to its target email across retry and stale recovery even when a newer same-thread email exists', async t => {
    noSend(t);
    const models = fixtures();
    const email1 = await models.Email.create({ id: 101, subject: 'Help', body: 'First message', receivedAt: new Date(NOW - 180000) });
    await models.Email.create({ id: 102, subject: 'Help', body: 'Second message', receivedAt: new Date(NOW - 60000) });
    const row1 = await models.ReplySuggestion.create(pendingValues(email1, NOW, { immediate: true }));
    let time = NOW;
    const targets = [];
    const worker = workerFor(models, {
        now: () => time,
        pipeline: async ({ email }) => {
            targets.push(email.id);
            if (targets.length === 1) throw Object.assign(new Error('temporary outage'), { retryable: true });
            return RESULT;
        },
    });
    await worker.runOnce();
    assert.equal(row1.status, 'pending');
    assert.equal(row1.caseDetail.manual, true);
    time = new Date(time.getTime() + 60000);
    await worker.runOnce();
    assert.deepEqual(targets, [101, 101]);
    assert.equal(row1.status, 'ready');
    assert.equal(models.ReplySuggestion.rows.length, 1);
});
