'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPipeline } = require('../services/replySuggestions/pipeline');
const { classify } = require('../services/replySuggestions/classify');
const { createProviderGenerator } = require('../services/knowledgeQa/qaService');

const email = { id: 1, accountId: 2, subject: 'Help', body: 'How do I create a project?', from: 'customer@example.com', receivedAt: '2026-10-20T00:00:00.000Z' };
const classification = { category: '使用', risk: 'low', confidence: .9 };
const knowledgeDraft = {
    caseType: 'knowledge',
    questionResolutions: [{ id: 'q1', question: '如何创建项目', status: 'answered', refIds: [1], answerZh: '请打开创建页面。' }],
    replyZh: '请打开创建页面。',
    mustCheck: [],
    conditionalReplies: [],
    basis: ['知识库: 手册'],
    notes: '',
};
function fixture({ draft = knowledgeDraft, value = classification, issues = '说明 ```json\n{"issues":["如何创建项目"]}\n```', noMatch = false, dispute = null, inspectDispute,
    summary = { overviewZh: '客户询问如何创建项目' }, cases = [{ emailId: 99, similarity: .5 }], split = false, similarCasesEnabled } = {}) {
    const calls = [], mainCalls = [], lightCalls = [], polishes = [], searches = [], caseInputs = [];
    const draftText = `说明\n\`\`\`json\n${JSON.stringify(draft)}\n\`\`\``;
    const classificationText = `说明\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
    const allResults = [issues, draftText, classificationText];
    const mainResults = [draftText];
    const lightResults = [issues, classificationText];
    const pipeline = createPipeline({ catalog: { get: async () => '' }, similarCasesEnabled, models: { sequelize: { query: async () => [] },
        KnowledgeMailboxSource: { findOne: async () => ({ enabled: true, knowledgeBaseIds: ['kb'] }) },
        EmailCategory: { findAll: async () => [{ name: '使用' }] }, DisputeQueryLog: { findOne: async options => { inspectDispute?.(options); return dispute; } } },
        getThreadSummary: async (id, options) => { assert.equal(id, 1); assert.equal(options.cacheOnly, true); assert.equal(options.asOf, email.receivedAt); return summary; },
        findCases: async input => { caseInputs.push(input); return cases; },
        searchClient: { search: async ({ query }) => { searches.push(query); return noMatch ? [] : [{ id: 'x', content: '打开创作页 ![](resource://abcdefghijklmnopqrstuv)', title: '手册', knowledgeBaseId: 'kb', score: .9 }]; } },
        generate: async input => { calls.push(input); mainCalls.push(input); return { text: (split ? mainResults : allResults).shift() }; },
        ...(split ? { generateLight: async input => { calls.push(input); lightCalls.push(input); return { text: lightResults.shift() }; } } : {}),
        polishForEmail: async input => { polishes.push(input); return { polished: 'Open the create page.\n\nSupport' }; },
    });
    return { pipeline, calls, mainCalls, lightCalls, polishes, searches, caseInputs };
}
test('pipeline v2 stores the Chinese case detail, never polishes and drops the answer-every-question instruction', async () => {
    const f = fixture({ similarCasesEnabled: true });
    const result = await f.pipeline.run({ email, relatedEmails: [email, { ...email, id: 3, body: 'Also export?' }], priorReplies: [{ body: 'Earlier steps' }] });
    assert.equal(result.customerDraft, null);
    assert.equal(result.chineseAnswer, '请打开创建页面。');
    assert.deepEqual(result.caseDetail, {
        version: 2,
        caseType: 'knowledge',
        replyZh: '请打开创建页面。',
        mustCheck: [],
        conditionalReplies: [],
        basis: ['知识库: 手册'],
        notes: '',
        caseIds: [99],
        questionResolutions: [{ id: 'q1', question: '如何创建项目', status: 'answered', refIds: [1] }],
    });
    // The card, the insert action and the shadow judge read `caseDetail.replyZh`, so it must carry the draft.
    assert.equal(result.caseDetail.replyZh, result.chineseAnswer);
    assert.equal(result.caseDetail.replyZh, knowledgeDraft.replyZh);
    assert.equal(result.coverage, 'full');
    assert.equal(result.intent, 'needs_reply');
    assert.equal(f.polishes.length, 0);
    assert.equal(f.calls.length, 3);
    const prompts = f.calls.map(call => call.messages.map(message => message.content).join('\n')).join('\n');
    assert.doesNotMatch(prompts, /请逐一回答所有问题/);
    assert.match(f.calls[1].messages[1].content, /Also export/);
    assert.match(f.calls[1].messages[1].content, /Earlier steps/);
    assert.match(f.calls[1].messages[1].content, /背景（优先参考上轮我方回复/);
    assert.deepEqual(result.references[0].images.length, 1);
    assert.deepEqual(f.caseInputs[0].excludeEmailIds, [1, 3]);
    assert.equal(f.caseInputs[0].beforeDate, email.receivedAt);
    assert.equal(f.caseInputs[0].replyBefore, email.receivedAt);
    assert.equal(f.caseInputs[0].limit, 5);
});
test('retrieval searches per-question Chinese queries without dumping raw foreign email text', async () => {
    const f = fixture({
        issues: JSON.stringify({
            conversationStage: 'new',
            questions: [
                { id: 'q1', question: '如何创建项目', needsAccountCheck: false, searchQueries: ['如何创建项目', '工作台创建'] },
            ],
        }),
    });
    await f.pipeline.run({ email });
    assert.deepEqual(f.searches, ['如何创建项目', '工作台创建']);
});
test('zero KB references never yields full coverage and mixed output combines public reply with branches', async () => {
    const zeroRef = await fixture({
        noMatch: true,
        draft: {
            caseType: 'knowledge',
            questionResolutions: [{ id: 'q1', status: 'answered', refIds: [1], answerZh: '编造的政策回答' }],
            mustCheck: [],
            conditionalReplies: [],
            notes: '',
        },
    }).pipeline.run({ email });
    assert.equal(zeroRef.coverage, 'none');
    assert.equal(zeroRef.caseDetail.replyZh, '');
    assert.deepEqual(zeroRef.caseDetail.missingKnowledgeQuestions, ['如何创建项目']);

    const mixed = await fixture({
        issues: JSON.stringify({
            conversationStage: 'new',
            questions: [
                { id: 'q1', question: '怎么关闭自动续费', needsAccountCheck: false, searchQueries: ['关闭自动续费'] },
                { id: 'q2', question: '退款到账了吗', needsAccountCheck: true, searchQueries: ['退款处理流程'] },
                { id: 'q3', question: '支持 JSON 吗', needsAccountCheck: false, searchQueries: ['JSON 导出'] },
            ],
        }),
        draft: {
            caseType: 'mixed',
            questionResolutions: [
                { id: 'q1', question: '怎么关闭自动续费', status: 'answered', refIds: [1], answerZh: '可在网页端账户设置关闭自动续费。' },
                { id: 'q2', question: '退款到账了吗', status: 'needs_account_check', refIds: [] },
                { id: 'q3', question: '支持 JSON 吗', status: 'missing_knowledge', refIds: [] },
            ],
            replyZh: '可在网页端账户设置关闭自动续费。另外您的退款已到账。',
            mustCheck: ['退款状态'],
            conditionalReplies: [{ if: '仍在处理', replyZh: '退款正在处理中。', mode: 'append' }],
            basis: ['知识库: 手册'],
            notes: '',
        },
    }).pipeline.run({ email });
    assert.equal(mixed.coverage, 'partial');
    assert.equal(mixed.caseDetail.caseType, 'mixed');
    assert.equal(mixed.caseDetail.replyZh, '可在网页端账户设置关闭自动续费。');
    assert.doesNotMatch(mixed.caseDetail.replyZh, /退款已到账/);
    assert.deepEqual(mixed.caseDetail.missingKnowledgeQuestions, ['支持 JSON 吗']);
    assert.match(mixed.chineseAnswer, /可在网页端账户设置关闭自动续费/);
    assert.match(mixed.chineseAnswer, /退款正在处理中/);

    const defaultOff = fixture();
    const defaultOffResult = await defaultOff.pipeline.run({ email });
    assert.equal(defaultOff.caseInputs.length, 0);
    assert.deepEqual(defaultOffResult.caseDetail.caseIds, []);
    assert.doesNotMatch(defaultOff.calls[1].messages[1].content, /相似案例：/);

    const stringFalse = fixture({ similarCasesEnabled: 'false' });
    await stringFalse.pipeline.run({ email });
    assert.equal(stringFalse.caseInputs.length, 0);
});
test('coverage and intent map from caseType: knowledge full, account partial, no_reply none', async () => {
    const knowledge = await fixture().pipeline.run({ email });
    assert.equal(knowledge.coverage, 'full');
    assert.equal(knowledge.intent, 'needs_reply');

    const account = await fixture({ draft: { caseType: 'account', replyZh: '', mustCheck: ['是否已订阅及套餐'],
        conditionalReplies: [{ if: '已订阅且在 7 天内', replyZh: '可以在账户中心申请退款。' }], basis: [], notes: '先核对账户' } }).pipeline.run({ email });
    assert.equal(account.coverage, 'partial');
    assert.equal(account.intent, 'needs_reply');
    assert.equal(account.chineseAnswer, '【如果已订阅且在 7 天内】可以在账户中心申请退款。');
    assert.deepEqual(account.caseDetail.mustCheck, ['是否已订阅及套餐']);
    assert.equal(account.caseDetail.replyZh, '');

    const noReply = await fixture({
        issues: JSON.stringify({ stage: 'thanks_only', questions: [] }),
        draft: { caseType: 'no_reply', mustCheck: [], conditionalReplies: [], notes: '客户只是感谢' },
    }).pipeline.run({ email });
    assert.equal(noReply.coverage, 'none');
    assert.equal(noReply.intent, 'no_reply_needed');
    assert.equal(noReply.chineseAnswer, '');
    assert.equal(noReply.caseDetail.notes, '客户只是感谢');

    // Non-empty question list forbids model from dropping customer questions as no_reply.
    const blockedNoReply = await fixture({
        draft: { caseType: 'no_reply', notes: '误判感谢' },
    }).pipeline.run({ email });
    assert.equal(blockedNoReply.intent, 'needs_reply');
    assert.notEqual(blockedNoReply.caseDetail.caseType, 'no_reply');

    const empty = await fixture({ draft: { caseType: 'knowledge', replyZh: '', mustCheck: [], conditionalReplies: [], basis: [], notes: '' }, noMatch: true }).pipeline.run({ email });
    assert.equal(empty.coverage, 'none');
    assert.equal(empty.intent, 'needs_reply');
    assert.equal(empty.customerDraft, null);
    assert.equal(fixture().polishes.length, 0);
});
test('invalid classification JSON fails visibly while unusable issue output falls back to subject and body gist', async () => {
    await assert.rejects(fixture({ value: { ...classification, confidence: 2 } }).pipeline.run({ email }), /分类结果无效/);
    const fallback = await fixture({ issues: 'bad output' }).pipeline.run({ email });
    assert.deepEqual(fallback.issues, ['Help：How do I create a project?']);
});

test('checkpoint invalidates when kbVersion, summary or similarCasesEnabled changes', async () => {
    let kbVer = 'kb:doc1@v1';
    let checkpoint;
    const mk = (extra = {}) => createPipeline({
        catalog: { get: async () => '', getVersion: async () => kbVer },
        similarCasesEnabled: extra.similarCasesEnabled ?? false,
        models: {
            sequelize: { query: async () => [] },
            KnowledgeMailboxSource: { findOne: async () => ({ enabled: true, knowledgeBaseIds: ['kb'] }) },
            EmailCategory: { findAll: async () => [{ name: '使用' }] },
            DisputeQueryLog: { findOne: async () => null },
        },
        getThreadSummary: async () => extra.summary ?? { overviewZh: 'v1' },
        findCases: async () => [],
        searchClient: { search: async () => [{ id: 'x', content: '打开创作页', title: '手册', knowledgeBaseId: 'kb', score: 0.9 }] },
        generate: async ({ stage }) => {
            extra.stages?.push(stage);
            if (stage === 'issues') return { text: '{"issues":["如何创建项目"]}' };
            if (stage === 'draft') return { text: JSON.stringify(knowledgeDraft) };
            return { text: JSON.stringify(classification) };
        },
    });
    const s1 = [];
    await mk({ stages: s1 }).run({ email, saveCheckpoint: async cp => { checkpoint = cp; } });
    assert.deepEqual(s1, ['issues', 'draft', 'classify']);

    // Same kbVersion + summary -> resumes draft without calling issues/draft again.
    const s2 = [];
    await mk({ stages: s2 }).run({ email, checkpoint });
    assert.deepEqual(s2, ['classify']);

    // Updated KB version -> invalidates checkpoint and regenerates draft.
    kbVer = 'kb:doc1@v2';
    const s3 = [];
    await mk({ stages: s3 }).run({ email, checkpoint });
    assert.deepEqual(s3, ['issues', 'draft', 'classify']);

    // Updated summary -> invalidates checkpoint.
    kbVer = 'kb:doc1@v1';
    const s4 = [];
    await mk({ stages: s4, summary: { overviewZh: 'v2' } }).run({ email, checkpoint });
    assert.deepEqual(s4, ['issues', 'draft', 'classify']);

    // Toggling similarCasesEnabled -> invalidates checkpoint.
    const s5 = [];
    await mk({ stages: s5, similarCasesEnabled: true }).run({ email, checkpoint });
    assert.deepEqual(s5, ['issues', 'draft', 'classify']);
});
test('risk overrides include financial/legal keywords, disputes and previous AI reply', async () => {
    for (const context of ['refund', 'chargeback', 'payment failed', 'complaint', 'legal', '退款', '支付失败', '法律']) {
        const result = await classify({ generate: async () => ({ text: JSON.stringify(classification) }), email, context, references: [{}], categories: ['使用'] });
        assert.equal(result.riskLevel, 'high', context);
    }
    assert.equal((await fixture({ dispute: { id: 3 } }).pipeline.run({ email })).riskLevel, 'high');
    assert.equal((await fixture().pipeline.run({ email: { ...email, body: 'refund' } })).riskLevel, 'high');
    assert.equal((await fixture().pipeline.run({ email, previousAutoReply: true })).riskLevel, 'medium');
});
test('sender dispute lookup uses normalized address for history on other emails', async () => {
    const { Op } = require('sequelize');
    const f = fixture({ dispute: { id: 23 }, inspectDispute: options => {
        assert.equal(options.where[Op.or][1].attribute.fn, 'lower');
        assert.equal(options.where[Op.or][1].logic, 'customer@test.local');
    } });
    assert.equal((await f.pipeline.run({ email: { ...email, from: 'Customer <CUSTOMER@test.local>' } })).riskLevel, 'high');
});
test('all suggestion provider calls select knowledge assignment, background feature and usage', async () => {
    const calls = [];
    const generate = createProviderGenerator({ getAiConfig: () => ({}), feature: 'reply_suggestion',
        scheduler: { resolveConfiguredFeatureCandidates: (config, feature, options) => { assert.equal(feature, 'knowledge'); assert.deepEqual(options.fallbackFeatureKeys, ['polish']); return [{}]; },
            runFeature: async (feature, options) => { calls.push([feature, options.disabledMode]); return { text: 'ok' }; } } });
    await generate({ messages: [], emailId: 1 }); assert.deepEqual(calls, [['reply_suggestion', 'defer']]);
});

test('light assignment uses its own slot when set and the main suggestion slot when empty', () => {
    const { LIGHT_ASSIGNMENT } = require('../services/replySuggestions/config');
    const { resolveConfiguredFeatureCandidates } = require('../services/workloadScheduler');
    const providers = [
        { id: 'main', name: 'Main', apiKey: 'k', models: ['main-model'], isActive: true },
        { id: 'fallback', name: 'Fallback', apiKey: 'k', models: ['fb-model'], isActive: true },
        { id: 'light', name: 'Light', apiKey: 'k', models: ['light-model'], isActive: true },
    ];
    const main = { providerId: 'main', model: 'main-model', fallbackProviderId: 'fallback', fallbackModel: 'fb-model' };
    const blank = resolveConfiguredFeatureCandidates({ providers, featureAssignment: { replySuggestion: main } },
        LIGHT_ASSIGNMENT.key, LIGHT_ASSIGNMENT);
    assert.equal(blank[0].provider.id, 'main');
    assert.equal(blank[0].model, 'main-model');

    const set = resolveConfiguredFeatureCandidates({ providers, featureAssignment: {
        replySuggestion: main,
        replySuggestionLight: { providerId: 'light', model: 'light-model' },
    } }, LIGHT_ASSIGNMENT.key, LIGHT_ASSIGNMENT);
    assert.equal(set[0].provider.id, 'light');
    assert.equal(set[0].model, 'light-model');
});

test('issue extraction and classification use the light generator while the draft uses the main generator', async () => {
    const f = fixture({ split: true });
    await f.pipeline.run({ email });
    assert.equal(f.mainCalls.length, 1);
    assert.equal(f.lightCalls.length, 2);
    assert.match(f.mainCalls[0].messages[0].content, /回复助手/);
    assert.match(f.lightCalls[0].messages[0].content, /拆分客户必须得到回答的具体问题/);
    assert.match(f.lightCalls[1].messages[0].content, /判断客户邮件的问题分类和风险/);
});

test('injecting only generate keeps the light steps on the same fake generator', async () => {
    const f = fixture();
    await f.pipeline.run({ email });
    assert.equal(f.mainCalls.length, 3);
    assert.equal(f.lightCalls.length, 0);
});

test('cache-only thread summary miss returns null without provider generation', async () => {
    const { getThreadSummary } = require('../services/threadSummary');
    const result = await getThreadSummary(41, { cacheOnly: true,
        threadLoader: async () => ({ seed: { id: 41 }, emails: [{ ...email, id: 41, direction: 'incoming', receivedAt: '2026-10-14' }] }),
        cacheModel: { findOne: async () => null, upsert: async () => assert.fail('must not write') },
        generateSummary: async () => assert.fail('must not call provider') });
    assert.equal(result, null);
});

test('classification shows category display names to the model but only accepts the code name', async () => {
    let prompt = '';
    const generate = async ({ messages }) => { prompt = messages[0].content; return { text: JSON.stringify({ category: 'copyright_commercial', risk: 'low', confidence: 0.9 }) }; };
    const result = await classify({ generate, email: { id: 1 }, context: '能商用吗', answer: 'a', references: [{}],
        categories: [{ name: 'copyright_commercial', displayName: '（版权）商业授权' }, { name: 'account_refund', displayName: '（账户）退款问题' }] });
    assert.match(prompt, /copyright_commercial（（版权）商业授权）/);
    assert.equal(result.predictedCategory, 'copyright_commercial');
    const bad = async () => ({ text: JSON.stringify({ category: '（版权）商业授权', risk: 'low', confidence: 0.9 }) });
    await assert.rejects(classify({ generate: bad, email: { id: 1 }, context: 'x', answer: 'a', references: [{}], categories: [{ name: 'copyright_commercial', displayName: '（版权）商业授权' }] }));
});

test('the AI 建议回复 slot has no fallback and reports when it is not configured', () => {
    const { modelConfigured, AI_ASSIGNMENT } = require('../services/replySuggestions/config');
    assert.deepEqual(AI_ASSIGNMENT.fallbackFeatureKeys, []);
    assert.equal(AI_ASSIGNMENT.allowActiveFallback, false);
    assert.equal(modelConfigured({ providers: [{ id: 'p' }], featureAssignment: { knowledge: { providerId: 'p' } } }), false);
    assert.equal(modelConfigured({ providers: [{ id: 'p' }], featureAssignment: { replySuggestion: { providerId: 'p', model: 'm' } } }), true);
    assert.equal(modelConfigured({ providers: [], featureAssignment: { replySuggestion: { providerId: 'gone' } } }), false);
});

test('retry discards stale input, keeps risk text outside the model budget and excludes the current message from history', async () => {
    const current = {...email,body:'Unique current question'};
    const older = {...email,id:7,body:'x'.repeat(8000)+' refund'};
    const first=fixture(); let checkpoint;
    const result=await first.pipeline.run({email:current, relatedEmails:[current,older],saveCheckpoint:async value=>{checkpoint=value;}});
    assert.equal(first.calls[2].messages[1].content.split(current.body).length,2);
    assert.equal(result.riskLevel,'high');
    assert.ok(!JSON.stringify(checkpoint).includes(older.body));
    const changed=fixture();
    await changed.pipeline.run({email:{...current,body:'replaced'},relatedEmails:[older],checkpoint});
    assert.deepEqual(changed.calls.map(call=>call.stage),['issues','draft','classify']);
});
