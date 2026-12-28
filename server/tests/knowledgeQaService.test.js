const test = require('node:test');
const assert = require('node:assert/strict');

const { createQaService, createProviderGenerator } = require('../services/knowledgeQa/qaService');
const { createSignalCollector } = require('../services/knowledgeGap/signals');
const { fixtures, NOW } = require('./helpers/replySuggestions');

function fakeModels({ source = { enabled: true, knowledgeBaseIds: ['kb-1'] }, history = [] } = {}) {
    const rows = [...history];
    return {
        rows,
        KnowledgeMailboxSource: { findOne: async () => source },
        KnowledgeQaMessage: {
            create: async values => { const row = { id: rows.length + 1, ...values }; rows.push(row); return row; },
            destroy: async ({ where }) => { const keep = rows.filter(row => row.emailId !== where.emailId); const n = rows.length - keep.length; rows.splice(0, rows.length, ...keep); return n; },
            findAll: async ({ where, limit }) => rows
                .filter(row => row.emailId === where.emailId && (!where.status || row.status === where.status) && (where.noMatch === undefined || row.noMatch === where.noMatch))
                .slice(-limit).reverse(),
        },
    };
}

const email = { id: 7, accountId: 3, subject: '退款问题', body: 'I want a refund for my order.' };
const chunk = (id, score, content = `内容 ${id}`, knowledgeBaseId = 'kb-1') => ({ id, knowledgeId: 'k', knowledgeBaseId, title: `标题 ${id}`, content, score });

function setup({ models = fakeModels(), search, generate, getThreadSummary, catalog = { get: async () => '' } } = {}) {
    const events = [];
    const searchCalls = [];
    const generateCalls = [];
    const service = createQaService({
        models,
        catalog,
        searchClient: { search: async args => { searchCalls.push(args); return search(args); } },
        generate: async args => { generateCalls.push(args); return generate(args); },
        getThreadSummary: getThreadSummary || (async () => ({ overviewZh: '客户要求退款', keyFacts: ['订单已支付'], pendingItems: ['确认退款政策'] })),
    });
    return { service, models, events, searchCalls, generateCalls, send: (event, data) => events.push([event, data]) };
}

test('analyze extracts issues, merges chunks by id, streams a numbered answer and persists', async () => {
    const t = setup({
        search: async ({ query }) => query === '退款政策' ? [chunk('a', 0.5), chunk('b', 0.9)] : [chunk('a', 0.8)],
        generate: async ({ onDelta }) => {
            if (!onDelta) return { text: '```json\n{"issues":["退款政策","到账时间"]}\n```' };
            onDelta('建议 [1]'); onDelta('。');
            return { text: '建议 [1]。' };
        },
    });
    await t.service.ask({ email, user: { id: 5 }, mode: 'analyze', question: undefined, signal: new AbortController().signal, send: t.send });

    assert.deepEqual(t.events.map(([name]) => name), ['status', 'issues', 'status', 'references', 'status', 'delta', 'delta', 'done']);
    assert.deepEqual(t.events[0], ['status', { stage: 'summarizing' }]);
    assert.deepEqual(t.events[1][1], { issues: ['退款政策', '到账时间'] });
    const references = t.events[3][1];
    assert.deepEqual(references.map(r => [r.n, r.id, r.score]), [[1, 'b', 0.9], [2, 'a', 0.8]]);
    assert.equal(t.searchCalls.length, 2);
    assert.deepEqual(t.searchCalls[0].knowledgeBaseIds, ['kb-1']);
    const prompt = t.generateCalls[1].messages[1].content;
    assert.match(prompt, /客户要求退款/);
    assert.match(prompt, /\[1\] 标题 b/);
    const saved = t.models.rows[0];
    assert.equal(saved.question, '邮件分析');
    assert.equal(saved.status, 'completed');
    assert.equal(saved.answer, '建议 [1]。');
    assert.equal(saved.topScore, 0.9);
    assert.equal(saved.userId, 5);
    assert.deepEqual(saved.issues, ['退款政策', '到账时间']);
    assert.deepEqual(t.events.at(-1), ['done', { messageId: saved.id, noMatch: false }]);
});

test('analyze falls back to the email text when the summary fails', async () => {
    const t = setup({
        getThreadSummary: async () => { throw new Error('summary down'); },
        search: async () => [chunk('a', 0.7)],
        generate: async ({ onDelta }) => onDelta ? { text: '答' } : { text: '{"issues":["退款"]}' },
    });
    await t.service.ask({ email, user: { id: 1 }, mode: 'analyze', signal: new AbortController().signal, send: t.send });
    assert.match(t.generateCalls[0].messages[1].content, /I want a refund/);
    assert.equal(t.events.at(-1)[0], 'done');
});

test('question mode searches the question itself and includes the last 3 completed exchanges', async () => {
    const history = [1, 2, 3, 4].map(i => ({ id: i, emailId: 7, status: 'completed', noMatch: false, question: `问${i}`, answer: `答${i}` }));
    const t = setup({
        models: fakeModels({ history }),
        search: async () => [chunk('a', 0.7)],
        generate: async () => ({ text: '回答' }),
    });
    await t.service.ask({ email, user: { id: 1 }, mode: 'question', question: '  怎么退款  ', signal: new AbortController().signal, send: t.send });
    // Standalone short Chinese question takes fast path: 0 extra rewrite LLM calls and does not concatenate unrelated prior topic.
    assert.deepEqual(t.searchCalls.map(call => call.query), ['怎么退款']);
    assert.equal(t.generateCalls.length, 1);
    const prompt = t.generateCalls[0].messages[1].content;
    assert.doesNotMatch(prompt, /问1/);
    for (const i of [2, 3, 4]) assert.match(prompt, new RegExp(`问${i}[\\s\\S]*答${i}`));
    assert.match(prompt, /^坐席的问题：怎么退款/);
    assert.match(prompt, /当前邮件（仅当问题与这封邮件有关时参考）：\n主题：退款问题\nI want a refund/);
    assert.ok(prompt.indexOf('坐席的问题') < prompt.indexOf('手册摘录') && prompt.indexOf('手册摘录') < prompt.indexOf('当前邮件'));
    const systemPrompt = t.generateCalls[0].messages[0].content;
    assert.match(systemPrompt, /只要坐席问的是客户处理场景/);
    assert.match(systemPrompt, /两个标题必须严格使用独占一行的“处理建议”和“参考话术”/);
    assert.match(systemPrompt, /不要输出“参考话术”段落/);
    assert.match(systemPrompt, /绝不把“手册中没有相关说明”“需人工核实”等内部解释填进“参考话术”段/);
    assert.match(systemPrompt, /问题与当前邮件无关时，不要强行提及或套用当前邮件的个人细节/);
    assert.equal(t.models.rows.at(-1).question, '怎么退款');
});

test('no matching chunk records noMatch and makes no generation call', async () => {
    const t = setup({ search: async () => [], generate: async () => { throw new Error('must not generate'); } });
    await t.service.ask({ email, user: { id: 1 }, mode: 'question', question: '无关问题', signal: new AbortController().signal, send: t.send });
    assert.equal(t.generateCalls.length, 0);
    assert.equal(t.models.rows[0].noMatch, true);
    assert.equal(t.models.rows[0].topScore, null);
    assert.equal(t.models.rows[0].status, 'completed');
    assert.equal(t.events.at(-1)[1].noMatch, true);
});

test('missing or disabled mailbox source is a 409 and invalid questions are 400', async () => {
    for (const source of [null, { enabled: false, knowledgeBaseIds: ['kb'] }, { enabled: true, knowledgeBaseIds: [] }]) {
        const t = setup({ models: fakeModels({ source }), search: async () => [], generate: async () => ({ text: '' }) });
        await assert.rejects(t.service.ask({ email, user: {}, mode: 'question', question: 'q', signal: new AbortController().signal, send: t.send }),
            { statusCode: 409, message: '这个邮箱还没有配置知识库' });
    }
    const t = setup({ search: async () => [], generate: async () => ({ text: '' }) });
    for (const question of ['', '   ', 'x'.repeat(501)]) {
        await assert.rejects(t.service.ask({ email, user: {}, mode: 'question', question, signal: new AbortController().signal, send: t.send }), { statusCode: 400 });
    }
});

test('generation failure is persisted as failed and reported with a plain Chinese sentence', async () => {
    const t = setup({ search: async () => [chunk('a', 0.7)], generate: async () => { throw new Error('provider exploded 500'); } });
    await t.service.ask({ email, user: { id: 1 }, mode: 'question', question: 'q', signal: new AbortController().signal, send: t.send });
    const row = t.models.rows[0];
    assert.equal(row.status, 'failed');
    assert.equal(row.errorMessage, '生成回答失败，请稍后重试');
    assert.deepEqual(t.events.at(-1), ['error', { message: '生成回答失败，请稍后重试' }]);
    assert.equal(JSON.stringify(t.events).includes('exploded'), false);
});

test('knowledge service outage keeps its own message and is stored as failed', async () => {
    const models = fixtures();
    const t = setup({ models, search: async () => { const e = new Error('知识库服务暂时不可用'); e.statusCode = 503; throw e; } });
    await t.service.ask({ email: { ...email, accountId: 7 }, user: { id: 1 }, mode: 'question', question: 'q', signal: new AbortController().signal, send: t.send });
    assert.deepEqual(t.events.at(-1), ['error', { message: '知识库服务暂时不可用' }]);
    assert.equal(models.KnowledgeQaMessage.rows[0].status, 'failed');
    assert.equal(models.KnowledgeQaMessage.rows[0].noMatch, false);
    assert.equal(t.events.some(([name]) => name === 'done'), false);
    assert.equal(t.generateCalls.length, 0);
    assert.equal(await createSignalCollector({ models })({ now: NOW }), 0);
    assert.deepEqual(models.KnowledgeGapSignal.rows, []);
});

test('aborted requests persist nothing', async () => {
    const controller = new AbortController();
    const t = setup({ search: async () => { controller.abort(); throw new Error('aborted'); }, generate: async () => ({ text: '' }) });
    await t.service.ask({ email, user: { id: 1 }, mode: 'question', question: 'q', signal: controller.signal, send: t.send });
    assert.equal(t.models.rows.length, 0);
    assert.equal(t.events.some(([name]) => name === 'error'), false);
});

test('provider generator resolves the knowledge assignment and falls back to polish', async () => {
    const calls = [];
    const scheduler = {
        resolveConfiguredFeatureCandidates: (config, key, options) => { calls.push({ key, options }); return []; },
    };
    const generate = createProviderGenerator({ getAiConfig: () => ({}), scheduler });
    await assert.rejects(() => generate({ messages: [] }), /未配置 AI 服务商/);
    assert.deepEqual(calls, [{ key: 'knowledge', options: { fallbackFeatureKeys: ['polish'] } }]);
});

test('knowledge assignment overrides polish, blank knowledge uses polish', () => {
    const { resolveConfiguredFeatureCandidates } = require('../services/workloadScheduler');
    const providers = [
        { id: 'p1', name: 'P1', baseUrl: 'http://p1', apiKey: 'k', models: ['m1'], isActive: true },
        { id: 'p2', name: 'P2', baseUrl: 'http://p2', apiKey: 'k', models: ['m2'], isActive: true },
    ];
    const polish = { providerId: 'p1', model: 'm1' };
    const options = { fallbackFeatureKeys: ['polish'] };
    const blank = resolveConfiguredFeatureCandidates({ providers, featureAssignment: { polish, knowledge: { providerId: '', model: '' } } }, 'knowledge', options);
    assert.equal(blank[0].provider.id, 'p1');
    const set = resolveConfiguredFeatureCandidates({ providers, featureAssignment: { polish, knowledge: { providerId: 'p2', model: 'm2' } } }, 'knowledge', options);
    assert.equal(set[0].provider.id, 'p2');
    assert.equal(set[0].model, 'm2');
});

test('clearMessages removes only the given email history and returns the count', async () => {
    const models = fakeModels({ history: [{ id: 1, emailId: 7, status: 'completed' }, { id: 2, emailId: 7, status: 'completed' }, { id: 3, emailId: 9, status: 'completed' }] });
    const { service } = setup({ models });
    assert.equal(await service.clearMessages(7), 2);
    assert.deepEqual(models.rows.map(row => row.id), [3]);
});

test('references carry unique capped image refs and excerpts without image markdown', async () => {
    const ref = n => `resource://${String(n).repeat(22)}`;
    const content = `步骤一 ![](${ref(1)}) 说明\n\n![图](${ref(1)}) ![](${ref(2)}) ![](${ref(3)}) ![](${ref(4)}) ![](${ref(5)}) 结束`;
    const t = setup({
        search: async () => [{ ...chunk('a', 0.9, content), knowledgeBaseId: 'kb-1' }, chunk('b', 0.5, '无图内容')],
        generate: async ({ onDelta }) => onDelta ? { text: '好 [1]' } : { text: '{"issues":["操作步骤"]}' },
    });
    await t.service.ask({ email, user: { id: 5 }, mode: 'analyze', signal: new AbortController().signal, send: t.send });
    const [first, second] = t.events.find(([name]) => name === 'references')[1];
    assert.deepEqual(first.images, [1, 2, 3, 4].map(n => ({ kb: 'kb-1', ref: ref(n) })));
    assert.equal(first.excerpt, '步骤一 说明 结束');
    assert.equal(first.knowledgeBaseId, 'kb-1');
    assert.equal('images' in second, false);
    assert.deepEqual(t.models.rows[0].references[0].images.length, 4);
});

test('plain references retain the knowledge base and answer history returns saved feedback', async () => {
    const t = setup({ search: async () => [{ ...chunk('a', 0.4), knowledgeBaseId: 'kb-1' }], generate: async () => ({ text: '答' }) });
    await t.service.ask({ email, user: { id: 5 }, mode: 'question', question: '问题', send: t.send });
    Object.assign(t.models.rows[0], { feedback: 'down', feedbackReason: '信息过时', feedbackBy: 6 });
    const [message] = await t.service.listMessages(email.id);
    assert.equal(message.references[0].knowledgeBaseId, 'kb-1');
    assert.equal(message.topScore, 0.4);
    assert.equal(message.feedback, 'down');
    assert.equal(message.feedbackReason, '信息过时');
    assert.equal(message.feedbackBy, 6);
});

test('a long standalone question is searched alone, without the previous question', async () => {
    const history = [{ id: 1, emailId: 7, status: 'completed', noMatch: false, question: '怎么退款', answer: '答' }];
    const t = setup({ models: fakeModels({ history }), search: async () => [chunk('a', 0.7)], generate: async () => ({ text: '回答' }) });
    await t.service.ask({ email, user: { id: 1 }, mode: 'question', question: 'BetaApp 的年订阅可以下载商业授权证书吗', signal: new AbortController().signal, send: t.send });
    assert.deepEqual(t.searchCalls.map(call => call.query), ['BetaApp 的年订阅可以下载商业授权证书吗']);
});

test('analyze shows the knowledge base outline to the question extractor', async () => {
    const outlineCalls = [];
    const t = setup({
        catalog: { get: async (ids) => { outlineCalls.push(ids); return '12-ALPHA-高级编辑说明：如何使用编辑器修改项目的某一部分'; } },
        search: async () => [chunk('a', 0.7)],
        generate: async ({ onDelta }) => onDelta ? { text: '答' } : { text: '{"issues":["如何使用编辑器修改项目的某一部分"]}' },
    });
    await t.service.ask({ email, user: { id: 5 }, mode: 'analyze', signal: new AbortController().signal, send: t.send });
    assert.deepEqual(outlineCalls, [['kb-1']]);
    assert.match(t.generateCalls[0].messages[1].content, /知识库目录[\s\S]*编辑器修改项目的某一部分[\s\S]*邮件主题：退款问题/);
});

test('each question keeps its best hits when another question has many stronger ones', async () => {
    const strong = Array.from({ length: 10 }, (_, i) => chunk(`r${i}`, 0.9 - i * 0.01));
    const t = setup({
        search: async ({ query }) => query === '申请退款' ? strong : [chunk('pdf', 0.35), chunk('pdf2', 0.28)],
        generate: async ({ onDelta }) => onDelta ? { text: '答' } : { text: '{"issues":["申请退款","下载格式"]}' },
    });
    await t.service.ask({ email, user: { id: 5 }, mode: 'analyze', signal: new AbortController().signal, send: t.send });
    const ids = t.events.find(([name]) => name === 'references')[1].map(r => r.id);
    assert.equal(ids.length, 8);
    assert.ok(ids.includes('pdf'));
    assert.equal(ids[0], 'r0');
});

test('analyze puts the customer\'s own words before the thread summary and states the step-order rules', async () => {
    const quotedEmail = { ...email, body: 'If a refund is impossible I will take the bonus. So access is 18 months?\n\nOn Tue, Support wrote:\n> old reply' };
    const t = setup({
        search: async () => [chunk('a', 0.8)],
        generate: async ({ onDelta }) => (onDelta ? { text: '建议 [1]' } : { text: '{"issues":["挽留福利"]}' }),
    });
    await t.service.ask({ email: quotedEmail, user: { id: 5 }, mode: 'analyze', signal: new AbortController().signal, send: t.send });

    const [system, user] = t.generateCalls[1].messages;
    assert.match(system.content, /两段标题必须严格使用独占一行的“处理建议”和“参考话术”/);
    assert.match(system.content, /不要输出“参考话术”段落/);
    assert.match(system.content, /绝不把“手册中没有相关说明”“需人工核实后再回复”等内部解释写进“参考话术”段/);
    assert.match(system.content, /只有客户在原文中明确拒绝了上一步的方案，才进入下一步/);
    assert.match(system.content, /逐一回应其中提出的每个具体问题/);
    const originalAt = user.content.indexOf('客户这封邮件的原文');
    const summaryAt = user.content.indexOf('往来概述（背景）');
    assert.ok(originalAt >= 0 && summaryAt > originalAt);
    assert.match(user.content, /So access is 18 months\?/);
    assert.doesNotMatch(user.content, /old reply/);
    assert.match(user.content, /客户要求退款/);
});

test('analyzeEmailQuestions separates questions from search queries and retrieveByQuestions prioritizes manuals per question', async () => {
    const searched = [];
    const t = setup({
        catalog: {
            get: async () => '09-版权：商业授权\n12-下载：PDF格式',
            expandChunks: async chunks => chunks.map(c => ({ ...c, expanded: !String(c.title).startsWith('官网-'), isOfficialSite: String(c.title).startsWith('官网-') })),
        },
        search: async ({ query }) => {
            searched.push(query);
            if (query === 'PDF 下载') {
                return [
                    { id: 'web-pdf', title: '官网-PDF介绍', content: '官网宣传', score: 0.78, knowledgeBaseId: 'kb-1' },
                    { id: 'man-pdf', title: '12-下载手册', content: '点击三个点下载 PDF', score: 0.74, knowledgeBaseId: 'kb-1' },
                ];
            }
            if (query === '商业授权') {
                return [
                    { id: 'man-lic', title: '09-版权手册', content: '订阅期内生成的作品可商用', score: 0.85, knowledgeBaseId: 'kb-1' },
                    { id: 'noise', title: '99-无关文档', content: '杂音', score: 0.12, knowledgeBaseId: 'kb-1' },
                ];
            }
            return [];
        },
        generate: async () => ({
            text: JSON.stringify({
                conversationStage: 'new',
                questions: [
                    { id: 'q1', question: '订阅到期后还能商用吗', needsAccountCheck: false, searchQueries: ['商业授权'] },
                    { id: 'q2', question: '如何下载 PDF 文件', needsAccountCheck: false, searchQueries: ['PDF 下载'] },
                ],
            }),
        }),
    });

    const analyzed = await t.service.analyzeEmailQuestions({ email, context: 'Can I use commercially and download PDF?', knowledgeBaseIds: ['kb-1'] });
    assert.equal(analyzed.conversationStage, 'new');
    assert.equal(analyzed.questions.length, 2);
    const { chunks, references } = await t.service.retrieveByQuestions({ questions: analyzed.questions, knowledgeBaseIds: ['kb-1'], maxReferences: 4 });
    assert.deepEqual(searched, ['商业授权', 'PDF 下载']);
    assert.ok(chunks.some(c => c.id === 'man-lic'));
    assert.ok(chunks.some(c => c.id === 'man-pdf'));
    assert.ok(!chunks.some(c => c.id === 'noise'));
    assert.ok(references.findIndex(r => r.id === 'man-pdf') < references.findIndex(r => r.id === 'web-pdf'));
});

test('retrieveByQuestions tracks partial failure, enforces total evidence budget, drops 0.01 noise and keeps server-assigned unique question IDs', async () => {
    const refImg = 'resource://bbbbbbbbbbbbbbbbbbbbbb';
    const t = setup({
        catalog: {
            get: async () => '',
            expandChunks: async chunks => chunks.map(c => ({ ...c, expanded: false, extraImages: c.id === 'ok1' ? [refImg] : [] })),
        },
        search: async ({ query }) => {
            if (query === '问题二查询') throw Object.assign(new Error('503'), { statusCode: 503 });
            if (query === '问题一查询') {
                return [
                    { id: 'ok1', title: '官网-超长说明', content: 'A'.repeat(9200), score: 0.85, knowledgeBaseId: 'kb-1' },
                    { id: 'junk', title: '01-手册', content: '无关内容', score: 0.01, knowledgeBaseId: 'kb-1' },
                ];
            }
            return [{ id: 'ok3', title: '官网-超长说明2', content: 'B'.repeat(9200), score: 0.80, knowledgeBaseId: 'kb-1' }];
        },
        generate: async () => ({
            text: JSON.stringify({
                conversationStage: 'new',
                questions: [
                    { id: 'q1', question: '问题一', searchQueries: ['问题一查询'] },
                    { id: 'q1', question: '问题二', searchQueries: ['问题二查询'] },
                    { id: 'q1', question: '问题三', searchQueries: ['问题三查询'] },
                    { id: 'q1', question: '问题四', searchQueries: ['问题三查询'] },
                    { id: 'q1', question: '问题五', searchQueries: ['问题三查询'] },
                ],
            }),
        }),
    });
    const analyzed = await t.service.analyzeEmailQuestions({ email, context: 'Five questions', knowledgeBaseIds: ['kb-1'] });
    assert.deepEqual(analyzed.questions.map(q => q.id), ['q1', 'q2', 'q3', 'q4', 'q5']);

    const res = await t.service.retrieveByQuestions({ questions: analyzed.questions, knowledgeBaseIds: ['kb-1'], maxReferences: 8, maxEvidenceChars: 4000 });
    assert.deepEqual(res.failedQuestionIds, ['q2']);
    assert.ok(!res.chunks.some(c => c.id === 'junk'));
    const totalChars = res.chunks.reduce((sum, c) => sum + c.content.length, 0);
    assert.ok(totalChars <= 4000);
    assert.deepEqual(res.references.find(r => r.id === 'ok1').images, [{ kb: 'kb-1', ref: refImg }]);
});

test('P0.1 analyzeEmailQuestions handles compact schema, compacts long queries, recovers broken JSON, and never searches raw English paragraphs', async () => {
    const searched = [];
    const catalogOutline = '09-版权：取消订阅后商业授权；企业授权证书\n01-订阅：取消订阅；关闭自动续费';

    // 1) Compact schema + long narrative compaction preserving both qualifier and target.
    const t1 = setup({
        catalog: { get: async () => catalogOutline },
        search: async ({ query }) => { searched.push(query); return []; },
        generate: async () => ({
            text: JSON.stringify({
                stage: 'new',
                questions: [
                    { k: '客户想知道取消订阅后此前生成的作品能否继续用于商业用途', q: '取消订阅后之前生成的作品能否商用？' },
                    { k: 'Can I cancel my subscription?', q: '如何取消订阅？', account: true },
                ],
            }),
        }),
    });
    const res1 = await t1.service.analyzeEmailQuestions({ email, context: 'Test', knowledgeBaseIds: ['kb-1'] });
    assert.equal(res1.conversationStage, 'new');
    assert.equal(res1.analysisIncomplete, false);
    assert.equal(res1.questions[0].id, 'q1');
    assert.equal(res1.questions[1].needsAccountCheck, true);
    assert.ok(res1.questions[0].searchQueries.every(q => q.length <= 28));
    assert.ok(res1.questions[0].searchQueries.some(q => q.includes('取消订阅') && (q.includes('商业') || q.includes('授权'))));
    assert.deepEqual(res1.questions[1].searchQueries, ['取消订阅']);

    // 2) Truncated/broken JSON recovers complete question object and marks analysisIncomplete=true.
    const t2 = setup({
        catalog: { get: async () => catalogOutline },
        search: async () => [],
        generate: async () => ({
            text: '{"stage":"thanks_only","questions":[{"k":"关闭自动续费","q":"网页端怎么关闭自动续费？"},{"k":"截断',
        }),
    });
    const res2 = await t2.service.analyzeEmailQuestions({ email, context: 'Truncated', knowledgeBaseIds: ['kb-1'] });
    assert.equal(res2.analysisIncomplete, true);
    assert.notEqual(res2.conversationStage, 'thanks_only');
    assert.equal(res2.questions.length, 1);
    assert.deepEqual(res2.questions[0].searchQueries, ['关闭自动续费']);

    // 3) Total JSON failure maps English email via bilingual terms (never searches raw English paragraph);
    // unknown English prose without extractable terms records retrieval failure instead of raw prose search.
    const englishCancel = { id: 9, accountId: 3, subject: 'Help', body: 'Hello team, I want to cancel my subscription and ask about commercial license.' };
    const t3 = setup({
        catalog: { get: async () => catalogOutline },
        search: async ({ query }) => { searched.push(query); return []; },
        generate: async () => ({ text: 'not json at all' }),
    });
    const res3 = await t3.service.analyzeEmailQuestions({ email: englishCancel, context: englishCancel.body, knowledgeBaseIds: ['kb-1'] });
    assert.equal(res3.analysisIncomplete, true);
    assert.deepEqual(res3.questions[0].searchQueries, ['取消订阅', '商业授权']);
    assert.ok(res3.questions[0].searchQueries.every(q => !/Hello team/.test(q)));

    const unknownEnglish = { id: 10, accountId: 3, subject: 'Question', body: 'Greetings, something vague happened yesterday afternoon.' };
    const t4 = setup({
        catalog: { get: async () => '' },
        search: async ({ query }) => { searched.push(query); return []; },
        generate: async () => ({ text: 'broken output' }),
    });
    const res4 = await t4.service.analyzeEmailQuestions({ email: unknownEnglish, context: unknownEnglish.body, knowledgeBaseIds: ['kb-1'] });
    assert.deepEqual(res4.questions[0].searchQueries, []);
    const ret4 = await t4.service.retrieveByQuestions({ questions: res4.questions, knowledgeBaseIds: ['kb-1'] });
    assert.deepEqual(ret4.failedQuestionIds, ['q1']);

    // 4) Spaceless long Chinese query preserves salient head + object + tail terms (never blind first-18-char prefix cut).
    const t5 = setup({
        catalog: { get: async () => '' },
        search: async () => [],
        generate: async () => ({
            text: JSON.stringify({
                stage: 'new',
                questions: [
                    { k: '取消订阅后已购买年度套餐的企业授权证书和长期使用范围分别是什么', q: '取消订阅后企业授权证书和使用范围是什么？' },
                    { k: '工作台高级编辑', q: '怎么用工作台高级编辑功能？' },
                ],
            }),
        }),
    });
    const res5 = await t5.service.analyzeEmailQuestions({ email, context: 'Spaceless long Chinese', knowledgeBaseIds: ['kb-1'] });
    assert.equal(res5.questions[0].searchQueries.length, 1);
    const compacted = res5.questions[0].searchQueries[0];
    assert.ok(compacted.length <= 28, `expected <= 28 chars, got ${compacted.length}: ${compacted}`);
    assert.match(compacted, /取消订阅/);
    assert.match(compacted, /使用范围|企业授权/);
    assert.deepEqual(res5.questions[1].searchQueries, ['工作台高级编辑']);
});

test('P0.1 retrieveByQuestions protects 6th question tail clauses from silent budget truncation and prioritizes original chunk images', async () => {
    const origImg = 'resource://aaaaaaaaaaaaaaaaaaaaaa';
    const extra1 = 'resource://1111111111111111111111';
    const extra2 = 'resource://2222222222222222222222';
    const extra3 = 'resource://3333333333333333333333';
    const extra4 = 'resource://4444444444444444444444';

    const questions = Array.from({ length: 6 }, (_, i) => ({
        id: `q${i + 1}`,
        question: `问题${i + 1}`,
        searchQueries: [`查询${i + 1}`],
    }));

    const t = setup({
        catalog: {
            get: async () => '',
            expandChunks: async chunks => chunks.map(c => {
                if (c.id === 'c1') {
                    return {
                        ...c,
                        expanded: true,
                        content: `![](${extra1}) ![](${extra2}) ![](${extra3}) ![](${extra4}) ${'甲'.repeat(1900)}`,
                        extraImages: [origImg],
                        rawFallbackChunks: [{ ...c, expanded: false, content: `短原片1 ![](${origImg})`, extraImages: [origImg] }],
                    };
                }
                if (c.id === 'c6') {
                    return {
                        ...c,
                        expanded: true,
                        content: `${'己'.repeat(1980)}重要例外：不可退款。`,
                        rawFallbackChunks: [{ ...c, expanded: false, content: '第六问原始命中：重要例外：不可退款。', extraImages: [] }],
                    };
                }
                return {
                    ...c,
                    expanded: true,
                    content: '乙'.repeat(1950),
                    rawFallbackChunks: [{ ...c, expanded: false, content: `短原片-${c.id}`, extraImages: [] }],
                };
            }),
        },
        search: async ({ query }) => {
            const idx = Number(query.replace('查询', ''));
            return [{
                id: `c${idx}`,
                knowledgeId: `doc-${idx}`,
                knowledgeBaseId: 'kb-1',
                title: `手册${idx}.md`,
                content: idx === 1 ? `原始1 ![](${origImg})` : `原始${idx}`,
                score: 0.9 - idx * 0.02,
            }];
        },
    });

    // Budget 10,000 across 6×~2000-char expanded chunks: must fall back cleanly to rawFallbackChunks instead of chopping "不可退款"!
    const res = await t.service.retrieveByQuestions({ questions, knowledgeBaseIds: ['kb-1'], maxReferences: 12, maxEvidenceChars: 10000 });
    assert.equal(res.failedQuestionIds.length, 0);
    const totalChars = res.chunks.reduce((sum, c) => sum + c.content.length, 0);
    assert.ok(totalChars <= 10000);
    const q6Chunk = res.chunks.find(c => c.matchedQuestionIds.includes('q6'));
    assert.ok(q6Chunk, 'q6 must remain covered');
    assert.match(q6Chunk.content, /不可退款/);
    // Original image ref must appear FIRST before the 4 expanded section images.
    const ref1 = res.references.find(r => r.matchedQuestionIds.includes('q1'));
    assert.equal(ref1.images[0].ref, origImg);
    assert.equal(ref1.images.length <= 4, true);
});

test('analyze pure thanks_only fast path emits exact SSE sequence with 0 searches, 0 answer calls, and 0 gap signals', async () => {
    const models = fixtures();
    const t = setup({
        models,
        search: async () => { throw new Error('must not search on thanks_only'); },
        generate: async ({ stage }) => {
            if (stage === 'issues') return { text: JSON.stringify({ stage: 'thanks_only', questions: [] }) };
            throw new Error('must not call answer generator on thanks_only');
        },
    });
    await t.service.ask({
        email: { ...email, accountId: 7, body: 'Thanks a lot, everything works now!' },
        user: { id: 2 },
        mode: 'analyze',
        signal: new AbortController().signal,
        send: t.send,
    });

    assert.equal(t.searchCalls.length, 0);
    assert.equal(t.generateCalls.length, 1);
    assert.equal(t.generateCalls[0].reasoningMode, undefined);
    assert.deepEqual(t.events, [
        ['status', { stage: 'summarizing' }],
        ['issues', { issues: [] }],
        ['references', []],
        ['done', {
            messageId: models.KnowledgeQaMessage.rows[0].id,
            noMatch: true,
            message: '这封邮件主要是致谢或确认，没有需要检索知识库的新问题',
        }],
    ]);
    assert.equal(models.KnowledgeQaMessage.rows[0].noMatch, true);
    assert.equal(models.KnowledgeQaMessage.rows[0].topScore, null);
    assert.deepEqual(models.KnowledgeQaMessage.rows[0].issues, []);
    // Must not pollute knowledge gap signals.
    assert.equal(await createSignalCollector({ models })({ now: NOW }), 0);
    assert.deepEqual(models.KnowledgeGapSignal.rows, []);
});

test('loadContext and question mode never fall back to raw quoted history when stripQuoted returns empty', async () => {
    const quotedOnlyEmail = {
        id: 19,
        accountId: 3,
        subject: 'Re: Old thread',
        body: 'On Mon, Oct 20, 2026 Support <support@example.com> wrote:\n> secret old quoted text',
    };
    const t = setup({
        getThreadSummary: async () => null,
        search: async () => [chunk('a', 0.8)],
        generate: async ({ stage }) => (stage === 'issues' ? { text: '{"stage":"new","questions":[{"k":"退款","q":"退款问题"}]}' } : { text: '答 [1]' }),
    });
    await t.service.ask({ email: quotedOnlyEmail, user: { id: 1 }, mode: 'analyze', signal: new AbortController().signal, send: t.send });
    assert.doesNotMatch(t.generateCalls[0].messages[1].content, /secret old quoted text/);

    await t.service.ask({ email: quotedOnlyEmail, user: { id: 1 }, mode: 'question', question: '怎么退款', signal: new AbortController().signal, send: t.send });
    const qPrompt = t.generateCalls.at(-1).messages[1].content;
    assert.doesNotMatch(qPrompt, /secret old quoted text/);
});

test('question mode classifies follow-ups, runs disabled-reasoning rewrite with 12s timeout, extracts analyze issues as previous topic, and degrades silently on rewrite error', async () => {
    const { classifyQuestionIntent, extractPreviousTopic } = require('../services/knowledgeQa/qaService');

    assert.deepEqual(classifyQuestionIntent('怎么退款'), { isFollowUp: false, isEmailReferential: false });
    assert.deepEqual(classifyQuestionIntent('那月订阅呢'), { isFollowUp: true, isEmailReferential: false });
    assert.deepEqual(classifyQuestionIntent('这个多久到账'), { isFollowUp: true, isEmailReferential: false });
    assert.deepEqual(classifyQuestionIntent('年订阅呢'), { isFollowUp: true, isEmailReferential: false });
    assert.deepEqual(classifyQuestionIntent('退款多久'), { isFollowUp: false, isEmailReferential: false });
    assert.deepEqual(classifyQuestionIntent('这封怎么回'), { isFollowUp: false, isEmailReferential: true });

    assert.equal(
        extractPreviousTopic([{ mode: 'analyze', question: '邮件分析', issues: ['取消订阅', '退款时效'], answer: '答' }]),
        '取消订阅、退款时效',
    );
    assert.equal(extractPreviousTopic([{ mode: 'analyze', question: '邮件分析', issues: [], answer: '答' }]), '');

    // Follow-up triggers question_rewrite with reasoningMode='disabled' & timeoutMs=12000; answer stage omits reasoningMode.
    const history = [{ id: 1, emailId: 7, mode: 'analyze', status: 'completed', noMatch: false, question: '邮件分析', issues: ['年订阅退款政策'], answer: '年订阅 7 天内可退' }];
    const t = setup({
        models: fakeModels({ history }),
        catalog: { get: async () => '01-退款：月订阅退款政策；年订阅退款政策' },
        search: async () => [chunk('a', 0.85)],
        generate: async ({ stage }) => {
            if (stage === 'question_rewrite') return { text: '{"queries":["月订阅退款政策"]}' };
            return { text: '月订阅规则 [1]' };
        },
    });
    await t.service.ask({ email, user: { id: 1 }, mode: 'question', question: '那月订阅呢', signal: new AbortController().signal, send: t.send });
    assert.equal(t.generateCalls.length, 2);
    assert.equal(t.generateCalls[0].stage, 'question_rewrite');
    assert.equal(t.generateCalls[0].reasoningMode, 'disabled');
    assert.equal(t.generateCalls[0].timeoutMs, 12_000);
    assert.match(t.generateCalls[0].messages[1].content, /上一轮主题：年订阅退款政策/);
    assert.doesNotMatch(t.generateCalls[0].messages[1].content, /上一轮主题：邮件分析/);
    assert.equal(t.generateCalls[1].stage, undefined);
    assert.equal(t.generateCalls[1].reasoningMode, undefined);
    assert.deepEqual(t.searchCalls.map(c => c.query), ['月订阅退款政策']);

    // Rewrite failure degrades silently to deterministic 28-char sanitized query.
    const tFallback = setup({
        models: fakeModels({ history }),
        search: async () => [chunk('a', 0.7)],
        generate: async ({ stage }) => {
            if (stage === 'question_rewrite') throw new Error('rewrite timeout');
            return { text: '降级回答 [1]' };
        },
    });
    await tFallback.service.ask({ email, user: { id: 1 }, mode: 'question', question: 'Отменить подписку и вернуть деньги', signal: new AbortController().signal, send: tFallback.send });
    assert.ok(tFallback.searchCalls.length >= 1);
    assert.ok(tFallback.searchCalls.every(c => c.query.length <= 28 && !/[А-Яа-яЁё]/.test(c.query)));
    assert.equal(tFallback.events.at(-1)[0], 'done');
});

test('Cyrillic foreign script detection and Russian support stem rules map all key scenarios', () => {
    const { isMostlyForeignScript, sanitizeSearchQueries } = require('../services/knowledgeQa/qaService');

    assert.equal(isMostlyForeignScript('Отменить подписку'), true);
    assert.equal(isMostlyForeignScript('Деньги списали дважды'), true);
    assert.equal(isMostlyForeignScript('Workspace 创作'), false);

    assert.deepEqual(sanitizeSearchQueries(['Пробная подписка'], ''), ['试用订阅']);
    assert.deepEqual(sanitizeSearchQueries(['Как отменить подписку?'], ''), ['取消订阅']);
    assert.deepEqual(sanitizeSearchQueries(['Отключить автопродление'], ''), ['关闭自动续费']);
    assert.deepEqual(sanitizeSearchQueries(['Деньги списали дважды'], ''), ['重复扣款']);
    assert.deepEqual(sanitizeSearchQueries(['Хочу возврат средств'], ''), ['申请退款']);
    assert.deepEqual(sanitizeSearchQueries(['Не пришли кредиты'], ''), ['积分未到账']);
    assert.deepEqual(sanitizeSearchQueries(['Коммерческая лицензия'], ''), ['商业授权']);
    assert.deepEqual(sanitizeSearchQueries(['Не могу войти в аккаунт'], ''), ['账号登录']);
    assert.deepEqual(sanitizeSearchQueries(['Удалить мой аккаунт'], ''), ['删除账号']);
    assert.deepEqual(sanitizeSearchQueries(['Зависает генерация'], ''), ['生成卡顿']);
    assert.deepEqual(sanitizeSearchQueries(['Не могу скачать файл'], ''), ['文件下载']);
    assert.deepEqual(sanitizeSearchQueries(['Нужен инвойс об оплате'], ''), ['开具发票']);
});

test('retrieveByQuestions enforces allowlist, deprecated filter, strict positive scores, manual-pool rescue, companion single-KB rules, supplemental deadline and dual budget', async () => {
    const { resolveManualPoolMinScore, meetsScoreThreshold } = require('../services/knowledgeQa/qaService');
    assert.equal(resolveManualPoolMinScore(undefined), 0.35);
    assert.equal(resolveManualPoolMinScore('0.45'), 0.45);
    assert.equal(resolveManualPoolMinScore('0.1'), 0.35);
    assert.equal(resolveManualPoolMinScore('0.99'), 0.35);
    assert.equal(resolveManualPoolMinScore('abc'), 0.35);
    assert.equal(meetsScoreThreshold(null, 0.25), false);
    assert.equal(meetsScoreThreshold(0, 0.25), false);
    assert.equal(meetsScoreThreshold(0.24, 0.25), false);
    assert.equal(meetsScoreThreshold(0.25, 0.25), true);

    // 1) Crowded official + deprecated primary hits trigger restricted manual-pool rescue + topic companion supplement (isSupplemental=true).
    const searchLog = [];
    const t = setup({
        catalog: {
            get: async () => '',
            getMetadata: async () => ({
                manualDocIdsByKb: new Map([['kb-1', ['doc-refund', 'doc-retain']]]),
                manualDocsByKb: new Map([['kb-1', [
                    { knowledgeBaseId: 'kb-1', knowledgeId: 'doc-refund', fileName: '01-退款处理流程.md', line: '01-退款处理流程：7天退款' },
                    { knowledgeBaseId: 'kb-1', knowledgeId: 'doc-retain', fileName: '02-挽留与降级方案.md', line: '02-挽留与降级方案：先挽留再降级' },
                ]]]),
                deprecatedIds: new Set(['doc-dep']),
                staleKbCount: 0,
                staleDocCount: 0,
                failedDocCount: 0,
            }),
            expandChunks: async chunks => chunks.map(c => ({ ...c, expanded: !c.isOfficialSite })),
        },
        search: async args => {
            searchLog.push(args);
            if (args.knowledgeBaseIds) {
                return [
                    { id: 'c-cross', knowledgeId: 'doc-x', knowledgeBaseId: 'kb-other', title: '跨库手册.md', content: '不应返回', score: 0.99 },
                    { id: 'c-dep', knowledgeId: 'doc-dep', knowledgeBaseId: 'kb-1', title: '01-旧政策.md', content: '已废弃', score: 0.95 },
                    { id: 'c-null', knowledgeId: 'doc-refund', knowledgeBaseId: 'kb-1', title: '01-退款处理流程.md', content: '无分数', score: null },
                    { id: 'c-off', knowledgeId: 'doc-off', knowledgeBaseId: 'kb-1', title: '官网-退款FAQ.md', content: '官网内容', score: 0.82 },
                ];
            }
            if (args.knowledgeIds?.includes('doc-refund') && args.knowledgeIds?.includes('doc-retain')) {
                // Restricted manual-pool rescue returns doc-refund
                return [{ id: 'c-man-refund', knowledgeId: 'doc-refund', knowledgeBaseId: 'kb-1', title: '01-退款处理流程.md', content: '7天内可申请全额退款。', score: 0.76 }];
            }
            // Companion search on doc-retain
            return [{ id: 'c-comp-retain', knowledgeId: 'doc-retain', knowledgeBaseId: 'kb-1', title: '02-挽留与降级方案.md', content: '先提供挽留方案，拒绝后再降级。', score: 0.71 }];
        },
    });

    const res = await t.service.retrieveByQuestions({
        questions: [{ id: 'q1', question: '我要申请退款', searchQueries: ['申请退款'] }],
        knowledgeBaseIds: ['kb-1'],
        maxReferences: 8,
    });

    assert.equal(res.diagnostics.scopeDroppedCount, 1);
    assert.equal(res.diagnostics.deprecatedDroppedCount, 1);
    assert.equal(res.diagnostics.lowScoreDroppedCount, 1);
    assert.equal(res.diagnostics.manualPoolQueryCount, 1);
    assert.equal(res.diagnostics.manualPoolHitCount, 1);
    assert.equal(res.diagnostics.companionQueryCount, 1);
    assert.equal(res.diagnostics.companionHitCount, 1);
    assert.equal(searchLog.filter(s => s.knowledgeIds).every(s => s.retry === false), true);

    const refundRef = res.references.find(r => r.id === 'c-man-refund');
    const retainRef = res.references.find(r => r.id === 'c-comp-retain');
    assert.ok(refundRef);
    assert.equal(refundRef.isSupplemental, undefined);
    assert.ok(retainRef);
    assert.equal(retainRef.isSupplemental, true);
    assert.deepEqual(retainRef.matchedQuestionIds, ['q1']);

    // 2) Multi-KB companion skips conservatively when active manual hits span multiple KBs.
    const tMulti = setup({
        catalog: {
            get: async () => '',
            getMetadata: async () => ({
                manualDocIdsByKb: new Map([['kb-a', ['da-1', 'da-ret']], ['kb-b', ['db-1', 'db-ret']]]),
                manualDocsByKb: new Map([
                    ['kb-a', [{ knowledgeBaseId: 'kb-a', knowledgeId: 'da-ret', fileName: '挽留A.md', line: '挽留A：方案' }]],
                    ['kb-b', [{ knowledgeBaseId: 'kb-b', knowledgeId: 'db-ret', fileName: '挽留B.md', line: '挽留B：方案' }]],
                ]),
                deprecatedIds: new Set(),
                staleKbCount: 0,
                staleDocCount: 0,
                failedDocCount: 0,
            }),
        },
        search: async ({ knowledgeBaseIds }) => {
            if (!knowledgeBaseIds) throw new Error('must not run companion on ambiguous multi-KB');
            return [
                { id: 'hit-a', knowledgeId: 'da-1', knowledgeBaseId: 'kb-a', title: '退款A.md', content: '规则A', score: 0.8 },
                { id: 'hit-b', knowledgeId: 'db-1', knowledgeBaseId: 'kb-b', title: '退款B.md', content: '规则B', score: 0.78 },
            ];
        },
    });
    const multiRes = await tMulti.service.retrieveByQuestions({
        questions: [{ id: 'q1', question: '申请退款', searchQueries: ['申请退款'] }],
        knowledgeBaseIds: ['kb-a', 'kb-b'],
    });
    assert.equal(multiRes.diagnostics.companionSkippedAmbiguousKbCount, 1);
    assert.equal(multiRes.diagnostics.companionQueryCount, 0);

    // 3) Supplemental timeout degrades gracefully while preserving primary evidence; external abort rethrows.
    const savedTimeout = process.env.KNOWLEDGE_SUPPLEMENTAL_TIMEOUT_MS;
    process.env.KNOWLEDGE_SUPPLEMENTAL_TIMEOUT_MS = '1000';
    try {
        const tTimeout = setup({
            catalog: {
                get: async () => '',
                getMetadata: async () => ({
                    manualDocIdsByKb: new Map([['kb-1', ['doc-refund', 'doc-retain']]]),
                    manualDocsByKb: new Map([['kb-1', [{ knowledgeBaseId: 'kb-1', knowledgeId: 'doc-retain', fileName: '挽留方案.md', line: '挽留方案' }]]]),
                    deprecatedIds: new Set(),
                    staleKbCount: 0,
                    staleDocCount: 0,
                    failedDocCount: 0,
                }),
            },
            search: async ({ knowledgeBaseIds, signal }) => {
                if (knowledgeBaseIds) {
                    return [{ id: 'p1', knowledgeId: 'doc-refund', knowledgeBaseId: 'kb-1', title: '退款手册.md', content: '主路退款规则', score: 0.85 }];
                }
                return new Promise((_, reject) => {
                    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
                });
            },
        });
        const timeoutRes = await tTimeout.service.retrieveByQuestions({
            questions: [{ id: 'q1', question: '申请退款', searchQueries: ['申请退款'] }],
            knowledgeBaseIds: ['kb-1'],
        });
        assert.equal(timeoutRes.references.length, 1);
        assert.equal(timeoutRes.references[0].id, 'p1');
        assert.equal(timeoutRes.diagnostics.supplementalTimedOutCount, 1);
    } finally {
        if (savedTimeout === undefined) delete process.env.KNOWLEDGE_SUPPLEMENTAL_TIMEOUT_MS;
        else process.env.KNOWLEDGE_SUPPLEMENTAL_TIMEOUT_MS = savedTimeout;
    }

    // 4) Dual budget: when 8 primary calls each consume 2 HTTP requests (total 16), 0 supplemental calls are issued.
    let totalCalls = 0;
    const tBudget = setup({
        catalog: {
            get: async () => '',
            getMetadata: async () => ({
                manualDocIdsByKb: new Map([['kb-1', ['doc-m1', 'doc-ret']]]),
                manualDocsByKb: new Map([['kb-1', [{ knowledgeBaseId: 'kb-1', knowledgeId: 'doc-ret', fileName: '挽留.md', line: '挽留' }]]]),
                deprecatedIds: new Set(),
                staleKbCount: 0,
                staleDocCount: 0,
                failedDocCount: 0,
            }),
        },
        search: async ({ knowledgeBaseIds, budget }) => {
            totalCalls += 1;
            // Simulate initial attempt + 1 retry per primary query (2 HTTP calls each => 8 * 2 = 16).
            assert.equal(budget.consumeHttp(), true);
            assert.equal(budget.consumeHttp(), true);
            assert.ok(knowledgeBaseIds, 'supplemental searches must not run when 16 HTTP budget is exhausted');
            return [{ id: `off-${totalCalls}`, knowledgeId: 'doc-off', knowledgeBaseId: 'kb-1', title: '官网-退款.md', content: '官网', score: 0.8 }];
        },
    });
    const eightQuestions = Array.from({ length: 8 }, (_, i) => ({
        id: `q${i + 1}`,
        question: `我要退款 ${i + 1}`,
        searchQueries: [`退款查询${i + 1}`],
    }));
    const budgetRes = await tBudget.service.retrieveByQuestions({ questions: eightQuestions, knowledgeBaseIds: ['kb-1'] });
    assert.equal(budgetRes.diagnostics.httpSearchRequests, 16);
    assert.equal(budgetRes.diagnostics.manualPoolQueryCount, 0);
    assert.equal(budgetRes.diagnostics.companionQueryCount, 0);
});

test('P1-1/P1-2/P1-3/P2: caps manualPool/companion doc IDs, supports multi-rule compound companion, intercepts stale-cached deprecated chunk headers, and formats analyze history in answer()', async () => {
    // 1) P1-1: manual-pool knowledgeIds capped at 120; companion knowledgeIds ranked & capped at 5.
    const manyManualIds = Array.from({ length: 150 }, (_, i) => `doc-m-${i + 1}`);
    const manyCompanionDocs = Array.from({ length: 8 }, (_, i) => ({
        knowledgeBaseId: 'kb-1',
        knowledgeId: `doc-m-${i + 1}`,
        fileName: i < 3 ? `0${i + 1}-挽留降级方案.md` : `0${i + 1}-常规手册.md`,
        line: `0${i + 1}-常规手册：挽留说明 ${i + 1}`,
    }));
    const recordedCalls = [];
    const tCap = setup({
        catalog: {
            get: async () => '',
            getMetadata: async () => ({
                manualDocIdsByKb: new Map([['kb-1', manyManualIds]]),
                manualDocsByKb: new Map([['kb-1', manyCompanionDocs]]),
                deprecatedIds: new Set(),
                staleKbCount: 0,
                staleDocCount: 0,
                failedDocCount: 0,
            }),
        },
        search: async args => {
            recordedCalls.push(args);
            if (args.knowledgeBaseIds) {
                return [{ id: 'off-1', knowledgeId: 'doc-off', knowledgeBaseId: 'kb-1', title: '官网-退款.md', content: '官网', score: 0.8 }];
            }
            if (args.knowledgeIds.length > 10) {
                return [{ id: 'man-1', knowledgeId: 'doc-m-99', knowledgeBaseId: 'kb-1', title: '退款手册.md', content: '退款规则', score: 0.78 }];
            }
            return [{ id: 'comp-1', knowledgeId: 'doc-m-1', knowledgeBaseId: 'kb-1', title: '01-挽留降级方案.md', content: '先挽留再降级', score: 0.75 }];
        },
    });
    await tCap.service.retrieveByQuestions({
        questions: [{ id: 'q1', question: '申请退款', searchQueries: ['申请退款'] }],
        knowledgeBaseIds: ['kb-1'],
    });
    const manualPoolCall = recordedCalls.find(c => c.knowledgeIds && c.knowledgeIds.length > 10);
    const companionCall = recordedCalls.find(c => c.knowledgeIds && c.knowledgeIds.length <= 10);
    assert.equal(manualPoolCall.knowledgeIds.length, 120);
    assert.equal(companionCall.knowledgeIds.length, 5);
    // Title-matching docs (doc-m-1..3) must be prioritized in the top 5 companion doc IDs.
    assert.deepEqual(companionCall.knowledgeIds.slice(0, 3), ['doc-m-1', 'doc-m-2', 'doc-m-3']);

    // 2) P1-2: Compound question matching two companion rules executes both within MAX_COMPANION_CALLS=2.
    const compQueries = [];
    const tMultiRule = setup({
        catalog: {
            get: async () => '',
            getMetadata: async () => ({
                manualDocIdsByKb: new Map([['kb-1', ['doc-billing', 'doc-refund', 'doc-retain']]]),
                manualDocsByKb: new Map([['kb-1', [
                    { knowledgeBaseId: 'kb-1', knowledgeId: 'doc-billing', fileName: '01-账单说明.md', line: '01-账单说明：扣款记录' },
                    { knowledgeBaseId: 'kb-1', knowledgeId: 'doc-refund', fileName: '02-退款处理流程.md', line: '02-退款处理流程：重复扣款退款' },
                    { knowledgeBaseId: 'kb-1', knowledgeId: 'doc-retain', fileName: '03-挽留方案.md', line: '03-挽留方案：取消订阅挽留' },
                ]]]),
                deprecatedIds: new Set(),
                staleKbCount: 0,
                staleDocCount: 0,
                failedDocCount: 0,
            }),
        },
        search: async args => {
            if (args.knowledgeBaseIds) {
                return [{ id: 'p-bill', knowledgeId: 'doc-billing', knowledgeBaseId: 'kb-1', title: '01-账单说明.md', content: '账单核查说明', score: 0.88 }];
            }
            compQueries.push({ query: args.query, knowledgeIds: args.knowledgeIds });
            if (args.knowledgeIds.includes('doc-refund')) {
                return [{ id: 'c-ref', knowledgeId: 'doc-refund', knowledgeBaseId: 'kb-1', title: '02-退款处理流程.md', content: '重复扣款原路退回', score: 0.77 }];
            }
            return [{ id: 'c-ret', knowledgeId: 'doc-retain', knowledgeBaseId: 'kb-1', title: '03-挽留方案.md', content: '取消订阅前先挽留', score: 0.74 }];
        },
    });
    const multiRuleRes = await tMultiRule.service.retrieveByQuestions({
        questions: [{ id: 'q1', question: '我被重复扣款了，要取消订阅', searchQueries: ['重复扣款 取消订阅'] }],
        knowledgeBaseIds: ['kb-1'],
    });
    assert.equal(compQueries.length, 2);
    assert.equal(multiRuleRes.diagnostics.companionQueryCount, 2);
    const suppRefs = multiRuleRes.references.filter(r => r.isSupplemental === true);
    assert.equal(suppRefs.length, 2);
    assert.deepEqual(suppRefs.map(r => r.id).sort(), ['c-ref', 'c-ret']);

    // 3) P1-3: Stale catalog still treats doc-1 as active (deprecatedIds empty), yet new chunk content header declares deprecated -> intercepted!
    const tStaleDep = setup({
        catalog: {
            get: async () => '',
            getMetadata: async () => ({
                manualDocIdsByKb: new Map([['kb-1', ['doc-1', 'doc-2']]]),
                manualDocsByKb: new Map([['kb-1', [
                    { knowledgeBaseId: 'kb-1', knowledgeId: 'doc-1', fileName: '01-退款规则.md', line: '01-退款规则：旧版' },
                    { knowledgeBaseId: 'kb-1', knowledgeId: 'doc-2', fileName: '02-现行退款规则.md', line: '02-现行退款规则：新版' },
                ]]]),
                deprecatedIds: new Set(),
                staleKbCount: 1,
                staleDocCount: 1,
                failedDocCount: 0,
            }),
        },
        search: async () => [
            { id: 'c-stale-dep', knowledgeId: 'doc-1', knowledgeBaseId: 'kb-1', title: '01-退款规则.md', content: '# 01-退款规则\n> 状态：已废弃（请改看 02-现行退款规则）\n\n旧版 30 天退款。', score: 0.95 },
            { id: 'c-active', knowledgeId: 'doc-2', knowledgeBaseId: 'kb-1', title: '02-现行退款规则.md', content: '现行 7 天内可申请退款。', score: 0.80 },
        ],
    });
    const staleDepRes = await tStaleDep.service.retrieveByQuestions({
        questions: [{ id: 'q1', question: '退款规则', searchQueries: ['退款规则'] }],
        knowledgeBaseIds: ['kb-1'],
    });
    assert.equal(staleDepRes.diagnostics.deprecatedDroppedCount, 1);
    assert.deepEqual(staleDepRes.references.map(r => r.id), ['c-active']);

    // 4) P2: answer() history prompt renders analyze issues as "邮件分析（...）" instead of bare "邮件分析".
    const history = [
        { id: 1, emailId: 7, mode: 'analyze', status: 'completed', noMatch: false, question: '邮件分析', issues: ['年订阅退款政策', '取消订阅'], answer: '先挽留再退款' },
    ];
    const tHist = setup({
        models: fakeModels({ history }),
        search: async () => [chunk('a', 0.85)],
        generate: async ({ stage }) => (stage === 'question_rewrite' ? { text: '{"queries":["月订阅退款"]}' } : { text: '月订阅规则 [1]' }),
    });
    await tHist.service.ask({ email, user: { id: 1 }, mode: 'question', question: '那月订阅呢', signal: new AbortController().signal, send: tHist.send });
    const answerPrompt = tHist.generateCalls.at(-1).messages[1].content;
    assert.match(answerPrompt, /问：邮件分析（年订阅退款政策；取消订阅）/);
    assert.doesNotMatch(answerPrompt, /问：邮件分析\n/);

    // 5) Multi-KB fair round-robin manual-pool allocation prevents first KB (>120 docs) from starving later KBs.
    const kb1Docs = Array.from({ length: 140 }, (_, i) => `kb1-doc-${i + 1}`);
    const kb2Docs = ['kb2-target-1', 'kb2-target-2', 'kb2-target-3'];
    let multiKbManualIds = null;
    const tFair = setup({
        catalog: {
            get: async () => '',
            getMetadata: async () => ({
                manualDocIdsByKb: new Map([['kb-1', kb1Docs], ['kb-2', kb2Docs]]),
                manualDocsByKb: new Map([['kb-1', []], ['kb-2', []]]),
                deprecatedIds: new Set(),
                staleKbCount: 0,
                staleDocCount: 0,
                failedDocCount: 0,
            }),
        },
        search: async args => {
            if (args.knowledgeBaseIds) {
                return [{ id: 'off-1', knowledgeId: 'doc-off', knowledgeBaseId: 'kb-1', title: '官网-说明.md', content: '官网', score: 0.8 }];
            }
            multiKbManualIds = args.knowledgeIds;
            return [{ id: 'hit-kb2', knowledgeId: 'kb2-target-1', knowledgeBaseId: 'kb-2', title: 'KB2手册.md', content: 'KB2规则', score: 0.82 }];
        },
    });
    const fairRes = await tFair.service.retrieveByQuestions({
        questions: [{ id: 'q1', question: '退款政策', searchQueries: ['退款政策'] }],
        knowledgeBaseIds: ['kb-1', 'kb-2'],
    });
    assert.ok(Array.isArray(multiKbManualIds));
    assert.equal(multiKbManualIds.length, 120);
    assert.equal(multiKbManualIds.includes('kb2-target-1'), true);
    assert.equal(multiKbManualIds.includes('kb2-target-2'), true);
    assert.equal(multiKbManualIds.includes('kb2-target-3'), true);
    assert.ok(fairRes.references.some(r => r.id === 'hit-kb2' && r.knowledgeBaseId === 'kb-2'));
});

test('question mode separates retrieval from cached thread summary and attaches asOf summary only during answer()', async () => {
    const receivedAt = '2026-12-20T10:00:00.000Z';
    const invoiceEmail = {
        id: 77,
        accountId: 3,
        subject: 'Invoice request',
        body: 'Please send my invoice.',
        receivedAt,
    };
    const summaryCalls = [];
    const t = setup({
        getThreadSummary: async (emailId, options) => {
            summaryCalls.push({ emailId, options });
            return {
                overviewZh: '此前询问 PayPal refund',
                keyFacts: ['曾咨询退款进度'],
                previousActions: ['已发送首轮挽留方案'],
                pendingItems: ['等待客户确认'],
            };
        },
        search: async () => [chunk('inv-1', 0.85, '发票开具流程')],
        generate: async ({ stage }) => {
            if (stage === 'question_rewrite') throw new Error('rewrite timeout');
            return { text: '处理建议\n1. 开具发票 [1]\n参考话术\n您好，已为您安排开具发票。[1]' };
        },
    });

    await t.service.ask({
        email: invoiceEmail,
        user: { id: 1 },
        mode: 'question',
        question: '这封怎么回',
        signal: new AbortController().signal,
        send: t.send,
    });

    // Retrieval fallback must only scan original email text (开具发票), never polluted by old refund summary (申请退款).
    assert.ok(t.searchCalls.some(call => call.query === '开具发票'));
    assert.equal(t.searchCalls.some(call => call.query.includes('退款')), false);
    // Cached summary is requested with cacheOnly + asOf only after retrieval hits.
    assert.deepEqual(summaryCalls, [{ emailId: 77, options: { cacheOnly: true, asOf: receivedAt } }]);
    const answerPrompt = t.generateCalls.at(-1).messages[1].content;
    assert.match(answerPrompt, /Please send my invoice\./);
    assert.match(answerPrompt, /往来概述（背景）：\n概述：此前询问 PayPal refund/);
    assert.match(answerPrompt, /此前处理：已发送首轮挽留方案/);
});

test('question mode handles thread summary miss, missing/invalid receivedAt, summary errors and noMatch gracefully', async () => {
    const receivedAt = '2026-12-20T10:00:00.000Z';

    // 1) Cache miss (null) -> gracefully degrades to original text only.
    const missCalls = [];
    const tMiss = setup({
        getThreadSummary: async (emailId, options) => { missCalls.push({ emailId, options }); return null; },
        search: async () => [chunk('a', 0.8)],
        generate: async () => ({ text: '回答 [1]' }),
    });
    await tMiss.service.ask({ email: { ...email, receivedAt }, user: { id: 1 }, mode: 'question', question: '怎么退款', signal: new AbortController().signal, send: tMiss.send });
    assert.deepEqual(missCalls, [{ emailId: 7, options: { cacheOnly: true, asOf: receivedAt } }]);
    assert.doesNotMatch(tMiss.generateCalls[0].messages[1].content, /往来概述（背景）/);
    assert.match(tMiss.generateCalls[0].messages[1].content, /I want a refund/);

    // 2) Missing or invalid receivedAt -> fail-closed, never calls getThreadSummary.
    for (const badReceivedAt of [undefined, null, '', 'not-a-date']) {
        let called = 0;
        const tBad = setup({
            getThreadSummary: async () => { called += 1; return { overviewZh: '不应使用' }; },
            search: async () => [chunk('a', 0.8)],
            generate: async () => ({ text: '回答 [1]' }),
        });
        await tBad.service.ask({ email: { ...email, receivedAt: badReceivedAt }, user: { id: 1 }, mode: 'question', question: '怎么退款', signal: new AbortController().signal, send: tBad.send });
        assert.equal(called, 0);
        assert.doesNotMatch(tBad.generateCalls[0].messages[1].content, /往来概述（背景）/);
    }

    // 3) getThreadSummary throws -> gracefully degrades to original text only.
    const tErr = setup({
        getThreadSummary: async () => { throw new Error('cache read failed'); },
        search: async () => [chunk('a', 0.8)],
        generate: async () => ({ text: '回答 [1]' }),
    });
    await tErr.service.ask({ email: { ...email, receivedAt }, user: { id: 1 }, mode: 'question', question: '怎么退款', signal: new AbortController().signal, send: tErr.send });
    assert.doesNotMatch(tErr.generateCalls[0].messages[1].content, /往来概述（背景）/);
    assert.equal(tErr.events.at(-1)[0], 'done');

    // 4) noMatch -> never calls getThreadSummary even when receivedAt is valid.
    let noMatchSummaryCalls = 0;
    const tNoMatch = setup({
        getThreadSummary: async () => { noMatchSummaryCalls += 1; return { overviewZh: '不应调用' }; },
        search: async () => [],
        generate: async () => { throw new Error('must not generate'); },
    });
    await tNoMatch.service.ask({ email: { ...email, receivedAt }, user: { id: 1 }, mode: 'question', question: '冷门问题', signal: new AbortController().signal, send: tNoMatch.send });
    assert.equal(noMatchSummaryCalls, 0);
    assert.equal(tNoMatch.events.at(-1)[1].noMatch, true);
});
