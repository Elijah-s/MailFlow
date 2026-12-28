'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSuggestionService } = require('../services/replySuggestions/service');
const { createPipeline } = require('../services/replySuggestions/pipeline');
const user = { id: 2, authorization: { state: 'ready', isRoot: true, effectivePermissionKeys: ['knowledge:chat:use', 'email:view'] } };
// `caseDetail` comes from real pipeline output, the shape the worker stores.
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
        searchClient: { search: async () => [{ id: 'x', content: '打开创作页面即可。', title: '09-ALPHA-创作.md', knowledgeBaseId: 'kb', score: .9 }] },
        generate: async () => ({ text: JSON.stringify({
            caseType: 'knowledge',
            questionResolutions: [{ id: 'q1', status: 'answered', refIds: [1], answerZh: '请打开创作页面。' }],
        }) }),
        generateLight: async ({ stage }) => ({ text: stage === 'issues'
            ? JSON.stringify({ stage: 'new', questions: [{ k: '如何创建项目', q: '如何创建项目' }] })
            : JSON.stringify({ category: '使用', risk: 'low', confidence: .9 }) }),
    });
    const result = await pipeline.run({ email: { id: 5, accountId: 3, subject: 'Help', body: 'How do I create a project?',
        from: 'customer@example.com', receivedAt: '2026-10-20T00:00:00.000Z' } });
    return result.caseDetail;
}
function fixture() {
    const rows = [{ id: 1, emailId: 5, accountId: 3, status: 'ready', intent: 'needs_reply', customerDraft: 'Hello', outcomeAt: null }], settings = [];
    const models = { ReplySuggestion: { findByPk: async id => rows.find(row => row.id === Number(id)), findOne: async () => rows[0],
        update: async (values, { where }) => { const row = rows.find(row => row.id === where.id && row.status === where.status && row.outcomeAt === null); if (!row) return [0]; Object.assign(row, values); return [1]; },
        findAll: async () => rows },
        Email: { findByPk: async () => ({ id: 5, accountId: 3, MailAccount: { id: 3, removedAt: null } }) },
        MailAccount: { findByPk: async () => ({ id: 3, removedAt: null }), findAll: async () => [{ id: 3, email: 'support@test.local' }] },
        ReplySuggestionSettings: { findAll: async () => settings, upsert: async values => settings.push(values) }, TokenUsageLog: { findAll: async () => [{ emailId: 5, totalTokens: 10 }] } };
    return { rows, models, service: createSuggestionService({ models, enabled: () => true, enqueueForEmail: async () => ({ id: 7, status: 'pending' }) }) };
}
test('suggestion actions persist insertion/rejection, reject absent draft and regenerate failed row', async () => {
    const f = fixture(); assert.equal((await f.service.action({ id: 1, user, action: 'insert' })).insertedBy, 2);
    assert.equal((await f.service.action({ id: 1, user, action: 'reject', reason: '不准确' })).outcome, 'rejected');
    await assert.rejects(f.service.action({ id: 1, user, action: 'insert' }), /不可操作/);
    f.rows[0].status = 'failed'; assert.equal((await f.service.action({ id: 1, user, action: 'regenerate' })).id, '7');
    f.rows[0].status = 'ready'; f.rows[0].outcomeAt = null; f.rows[0].customerDraft = null;
    await assert.rejects(f.service.action({ id: 1, user, action: 'insert' }), /没有可插入/);
});
test('v2 insert accepts a branch index, persists it and rejects an out-of-range or missing index', async () => {
    const f = fixture();
    const v2 = { id: 2, emailId: 5, accountId: 3, status: 'ready', intent: 'needs_reply', customerDraft: null, outcomeAt: null,
        caseDetail: { version: 2, caseType: 'account', mustCheck: ['是否已订阅及套餐'],
            conditionalReplies: [{ if: '已订阅', replyZh: '可以退款。' }, { if: '信息不完整', replyZh: '请提供账户邮箱。' }],
            basis: [], notes: '', caseIds: [] } };
    f.rows.push(v2);
    const inserted = await f.service.action({ id: 2, user, action: 'insert', branchIndex: 1 });
    assert.equal(inserted.caseDetail.insertedBranch, 1);
    assert.equal(inserted.insertedBy, 2);
    await assert.rejects(f.service.action({ id: 2, user, action: 'insert', branchIndex: 2 }), /插入的情况无效/);
    await assert.rejects(f.service.action({ id: 2, user, action: 'insert', branchIndex: -1 }), /插入的情况无效/);
    await assert.rejects(f.service.action({ id: 2, user, action: 'insert' }), /请选择要插入的情况/);
    const knowledge = { ...v2, id: 3, caseDetail: { version: 2, caseType: 'knowledge', replyZh: '请打开创作页面。', conditionalReplies: [], mustCheck: [], basis: [], notes: '', caseIds: [] } };
    f.rows.push(knowledge);
    assert.equal((await f.service.action({ id: 3, user, action: 'insert' })).insertedBy, 2);

    // Mixed row: inserting branch 0 then switching to public-only clears insertedBranch to null.
    const mixed = { ...v2, id: 9, caseDetail: { version: 2, caseType: 'mixed', replyZh: '公共回复。', mustCheck: ['退款状态'],
        conditionalReplies: [{ if: '处理中', replyZh: '正在处理。', mode: 'append' }], basis: [], notes: '', caseIds: [] } };
    f.rows.push(mixed);
    const branchInsert = await f.service.action({ id: 9, user, action: 'insert', branchIndex: 0 });
    assert.equal(branchInsert.caseDetail.insertedBranch, 0);
    const publicInsert = await f.service.action({ id: 9, user, action: 'insert' });
    assert.equal(publicInsert.caseDetail.insertedBranch, null);
});
test('a knowledge row in pipeline output shape can be inserted', async () => {
    const f = fixture();
    const caseDetail = await pipelineCaseDetail();
    assert.equal(caseDetail.caseType, 'knowledge');
    assert.equal(caseDetail.replyZh, '请打开创作页面。');
    f.rows.push({ id: 4, emailId: 5, accountId: 3, status: 'ready', intent: 'needs_reply', customerDraft: null, outcomeAt: null, caseDetail });
    const inserted = await f.service.action({ id: 4, user, action: 'insert' });
    assert.equal(inserted.insertedBy, 2);
    assert.equal(inserted.caseDetail.replyZh, '请打开创作页面。');
});
test('overview reports v2 used outcomes and per-category shadow agreement', async () => {
    const f = fixture();
    Object.assign(f.rows[0], { coverage: 'partial', outcome: 'used', predictedCategory: '使用', finalCategory: '使用',
        shadowJudgement: { sameHandling: 'yes', inventedFacts: false, usableWithSmallEdits: true } });
    f.rows.push({ ...f.rows[0], id: 8, emailId: 8, outcome: 'not_used',
        shadowJudgement: { sameHandling: 'partial', inventedFacts: true, usableWithSmallEdits: false } });
    const group = (await f.service.overview(7)).groups.find(item => item.category === '使用');
    assert.equal(group.outcomes.used, 1);
    assert.equal(group.outcomes.not_used, 1);
    assert.deepEqual(group.agreement, { judged: 2, sameHandlingYes: 1, sameHandlingYesPartial: 2, usable: 1, invented: 1 });
});
test('settings default to disabled/200 and validate updates', async () => {
    const f = fixture(); assert.deepEqual((await f.service.settings()).mailboxes[0], { accountId: 3, name: 'support@test.local', suggestionsEnabled: false, dailyCap: 200 });
    await assert.rejects(f.service.updateSettings({ accountId: 3, suggestionsEnabled: true, dailyCap: 0, user }), /配置内容无效/);
    await f.service.updateSettings({ accountId: 3, suggestionsEnabled: true, dailyCap: 200, user });
    assert.equal((await f.service.settings()).mailboxes[0].suggestionsEnabled, true);
});
test('overview excludes merged, superseded and duplicates; no_reply stays outside adoption', async () => {
    const f = fixture(); Object.assign(f.rows[0], { coverage: 'full', outcome: 'unchanged', predictedCategory: '使用', finalCategory: '使用' });
    for (const status of ['merged', 'superseded', 'skipped']) f.rows.push({ ...f.rows[0], id: f.rows.length + 1, status });
    f.rows.push({ ...f.rows[0], id: 9, emailId: 9, intent: 'no_reply_needed', outcome: null });
    const result = await f.service.overview(7); assert.equal(result.groups[0].suggestions, 2); assert.equal(result.groups[0].adoptionEligible, 1);
    assert.equal(result.groups[0].outcomes.unchanged, 1); assert.equal(result.groups[0].categoryMatched, 1); assert.equal(result.groups[0].totalTokens, 10);
    await assert.rejects(f.service.overview(8));
});
test('card rejects removed account and non-root users even with knowledge:chat:use', async () => {
    const f = fixture();
    await assert.rejects(f.service.latest({ emailId: 5, user: { ...user, authorization: { ...user.authorization, isRoot: false } } }), /权限不足/);
    await assert.rejects(f.service.latest({ emailId: 5, user: { ...user, authorization: { ...user.authorization, state: 'denied' } } }), /权限不足/);
    f.models.Email.findByPk = async () => ({ id: 5, MailAccount: { id: 3, removedAt: new Date() } });
    await assert.rejects(f.service.latest({ emailId: 5, user }), error => error.code === 'ACCOUNT_REMOVED');
});
test('merged and duplicate cards follow the final customer reply target through a chain', async () => {
    const f = fixture(); Object.assign(f.rows[0], { status: 'merged', mergedIntoId: 2, customerKey: 'a@test.local' });
    f.rows.push({ id: 2, emailId: 6, accountId: 3, customerKey: 'a@test.local', status: 'merged', mergedIntoId: 3 });
    f.rows.push({ id: 3, emailId: 7, accountId: 3, customerKey: 'a@test.local', status: 'ready' });
    assert.equal((await f.service.latest({ emailId: 5, user })).mergedIntoEmailId, 7);
    f.rows[0].status = 'skipped'; f.rows[0].skipReason = 'duplicate';
    assert.equal((await f.service.latest({ emailId: 5, user })).mergedIntoEmailId, 7);
    f.rows[2].mergedIntoId = 1;
    await assert.rejects(f.service.latest({ emailId: 5, user }), /关联异常/);
});

test('incomplete and ready DTOs hide internal generation state',async()=>{
    const f=fixture();
    for (const status of ['pending','running','failed','ready']) {
        Object.assign(f.rows[0],{status,executionGeneration:2,generationCheckpoint:{draft:'unpublished'},caseDetail:{replyZh:'private'}});
        const dto=await f.service.latest({emailId:5,user});
        assert.equal('generationCheckpoint' in dto,false);
        assert.equal('executionGeneration' in dto,false);
        if(status!=='ready')assert.doesNotMatch(JSON.stringify(dto),/private|unpublished/);
    }
});

test('shared pending suggestion shape suppresses unpublished text',async()=>{
    const sample=require('../../client/src/testFixtures/contracts/reply-suggestions.json');
    const f=fixture();Object.assign(f.rows[0],{id:34,emailId:3,status:'pending',generationCheckpoint:{private:'hidden'}});
    const dto=await f.service.latest({emailId:3,user});
    for(const [k,v] of Object.entries(sample))assert.deepEqual(dto[k],v,k);
    assert.equal('generationCheckpoint' in dto,false);
});
