'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { stripQuoted, findSimilarCases, buildMessages, parseDraft, createDraftV2 } = require('../services/replySuggestions/draftV2');

test('stripQuoted removes English quoted history and the trailing signature', () => {
    const text = [
        'Hello team,',
        '',
        'Please reset my password.',
        '',
        'On Mon, Oct 20, 2026 at 10:00 AM Support <support@example.com> wrote:',
        '> old quoted text',
        '> more old text',
        '',
        'Best regards,',
        'Alex',
    ].join('\n');
    const result = stripQuoted(text);
    assert.match(result, /Hello team,/);
    assert.match(result, /Please reset my password\./);
    assert.doesNotMatch(result, /old quoted text/);
    assert.doesNotMatch(result, /Best regards/);
    assert.doesNotMatch(result, /Alex/);
});

test('stripQuoted removes German and French quoted history', () => {
    const german = stripQuoted([
        'Hallo Support,',
        '',
        'bitte prüfen Sie mein Konto.',
        '',
        'Am 20.10.2026 um 10:00 schrieb Support <support@example.com>:',
        '> alte Nachricht',
    ].join('\n'));
    assert.match(german, /bitte prüfen Sie mein Konto/);
    assert.doesNotMatch(german, /alte Nachricht/);

    const french = stripQuoted([
        'Bonjour,',
        '',
        'merci de vérifier mon compte.',
        '',
        'Le 20 oct. 2026, Support <support@example.com> a écrit :',
        '> ancien message',
    ].join('\n'));
    assert.match(french, /merci de vérifier mon compte/);
    assert.doesNotMatch(french, /ancien message/);
});

test('stripQuoted drops a trailing signature after a sign-off', () => {
    const result = stripQuoted('Hello,\n\nThanks for the update.\n\nBest regards,\nAlex\nSupport Team');
    assert.equal(result, 'Hello,\n\nThanks for the update.');
    const chinese = stripQuoted('你好，\n\n问题已经解决了。\n\n此致\n客服团队');
    assert.equal(chinese, '你好，\n\n问题已经解决了。');
});

test('stripQuoted removes From/Von header blocks and quoted lines', () => {
    const text = [
        'Bonjour,',
        'Je veux un remboursement.',
        '',
        'De : Support <support@example.com>',
        'Envoyé : lundi 20 octobre 2026 10:00',
        'Objet : Re: remboursement',
        '> ancien message',
    ].join('\n');
    const result = stripQuoted(text);
    assert.match(result, /Je veux un remboursement/);
    assert.doesNotMatch(result, /ancien message/);
    assert.doesNotMatch(result, /Objet/);
});

test('parseDraft tolerates a fence and prose and defaults missing arrays', () => {
    const parsed = parseDraft('说明\n```json\n{"caseType":"knowledge","replyZh":"请打开设置页面。"}\n```\n结束');
    assert.deepEqual(parsed, {
        caseType: 'knowledge',
        mustCheck: [],
        replyZh: '请打开设置页面。',
        conditionalReplies: [],
        basis: [],
        notes: '',
        allQuestionsGrounded: false,
    });
    const account = parseDraft('结果：{"caseType":"account","mustCheck":["是否已订阅"],"conditionalReplies":[{"if":"已订阅","replyZh":"可以退款"}]} 完毕');
    assert.equal(account.caseType, 'account');
    assert.deepEqual(account.mustCheck, ['是否已订阅']);
    assert.deepEqual(account.conditionalReplies, [{ if: '已订阅', replyZh: '可以退款' }]);
    assert.deepEqual(account.basis, []);
    assert.throws(() => parseDraft('{"caseType":"other"}'), /caseType/);
});

test('buildMessages includes subject, shared policy rules, questions, section tags and case ids', () => {
    const messages = buildMessages({
        subject: 'Refund status',
        latestText: '我只想确认一下退款到账了吗？',
        conversationStage: 'followup_waiting',
        questions: [{ id: 'q1', question: '退款是否已到账', needsAccountCheck: true }],
        contextBlocks: ['邮件往来摘要：客户此前申请退款'],
        chunks: [{ title: '退款到账', content: '退款通常在 7 个工作日内到账。', expanded: true, sectionHeading: '退款时效', matchedQuestionIds: ['q1'] }],
        cases: [{ emailId: 88, repliedAt: '2026-09-01T10:00:00.000Z', customerText: '退款多久到账', agentReply: '7 个工作日' }],
    });
    assert.equal(messages[0].role, 'system');
    assert.match(messages[0].content, /必须同时阅读“邮件主题”和“最新客户消息”/);
    assert.match(messages[0].content, /绝不要把客户的订阅、付款、余额、数据或退款状态当作事实/);
    assert.match(messages[0].content, /标题以“官网-”开头的摘录是官网资料/);
    assert.match(messages[0].content, /只有客户在原文中明确拒绝了上一步的方案，才进入下一步/);
    assert.match(messages[0].content, /按问题完整性决定长度/);
    assert.doesNotMatch(messages[0].content, /2–5 句/);
    assert.match(messages[1].content, /邮件主题：Refund status\n最新客户消息：\n我只想确认一下退款到账了吗/);
    assert.match(messages[1].content, /当前对话阶段：客户跟进未解决事项\/仍在等待/);
    assert.match(messages[1].content, /\[q1\] 退款是否已到账（可能需核实后台）/);
    assert.match(messages[1].content, /背景（优先参考上轮我方回复/);
    assert.match(messages[1].content, /知识库摘录：\n\[1\] 退款到账（客服手册完整章节 \| 退款时效 \| 对应问题: q1）/);
    assert.match(messages[1].content, /相似案例：\n\[1\] 案例 #88（回复日期：2026-09-01）/);
    assert.match(messages[0].content, /"caseType":"knowledge \| account \| mixed \| no_reply"/);
    assert.match(messages[0].content, /无法确认客户账户或信息不完整/);
    assert.match(messages[0].content, /账户中心显示的邮箱/);
    assert.match(messages[0].content, /caseType 不能是 no_reply/);
});

test('parseDraft verifies basis, supports mixed append/replace branches and blocks zero-ref policy fabrication', () => {
    const { composeBranchReply } = require('../services/replySuggestions/draftV2');
    const mixed = parseDraft(JSON.stringify({
        caseType: 'mixed',
        questionResolutions: [
            { id: 'q1', question: '怎么关闭自动续费', status: 'answered', refIds: [1], answerZh: '您可以在网页版账户设置中关闭自动续费。' },
            { id: 'q2', question: '退款到账了吗', status: 'needs_account_check', refIds: [] },
            { id: 'q3', question: '支持 JSON 导出吗', status: 'missing_knowledge', refIds: [] },
        ],
        mustCheck: ['退款处理状态'],
        replyZh: '您可以在网页版账户设置中关闭自动续费。',
        conditionalReplies: [
            { if: '退款仍在处理', replyZh: '退款目前仍在处理中。', mode: 'append' },
            { if: '该账号为特殊企业合作', replyZh: '请直接联系企业专属客服处理全部事项。', mode: 'replace' },
        ],
        basis: ['知识库: 伪造的手册'],
        notes: '已区分公共部分与核实部分',
    }), {
        references: [{ n: 1, title: '02-订阅管理.md', sectionHeading: '关闭自动续费', matchedQuestionIds: ['q1'] }],
        cases: [],
        questions: [
            { id: 'q1', question: '怎么关闭自动续费' },
            { id: 'q2', question: '退款到账了吗' },
            { id: 'q3', question: '支持 JSON 导出吗' },
        ],
    });

    assert.equal(mixed.caseType, 'mixed');
    assert.deepEqual(mixed.basis, ['知识库: 02-订阅管理.md（关闭自动续费）']);
    assert.deepEqual(mixed.missingKnowledgeQuestions, ['支持 JSON 导出吗']);
    assert.equal(composeBranchReply(mixed, 0), '您可以在网页版账户设置中关闭自动续费。\n\n退款目前仍在处理中。');
    assert.equal(composeBranchReply(mixed, 1), '请直接联系企业专属客服处理全部事项。');

    const fabricated = parseDraft(JSON.stringify({
        caseType: 'knowledge',
        questionResolutions: [{ id: 'q1', status: 'answered', refIds: [99], answerZh: '可以开发票。' }],
    }), { references: [], cases: [], questions: [{ id: 'q1', question: '能开发票吗' }] });
    assert.equal(fabricated.replyZh, '');
    assert.deepEqual(fabricated.basis, []);
    assert.deepEqual(fabricated.missingKnowledgeQuestions, ['能开发票吗']);
});

test('parseDraft blocks B1/B2 bypasses: cross-question mis-citation, zero-ref mixed/account, invalid refId, while preserving customer-info followups', () => {
    const questions = [
        { id: 'q1', question: '如何下载 PDF' },
        { id: 'q2', question: '支持 JSON 吗' },
    ];
    const refsQ1Only = [{ n: 1, title: '下载手册', matchedQuestionIds: ['q1'] }];

    // B1: Q2 borrows Q1's reference -> downgraded to missing_knowledge, not allQuestionsGrounded.
    const crossCited = parseDraft(JSON.stringify({
        caseType: 'knowledge',
        questionResolutions: [
            { id: 'q1', question: '如何下载 PDF', status: 'answered', refIds: [1], answerZh: '点击三个点即可下载 PDF。' },
            { id: 'q2', question: '支持 JSON 吗', status: 'answered', refIds: [1], answerZh: '支持 JSON。' },
        ],
        replyZh: '点击三个点即可下载 PDF。支持 JSON。',
    }), { references: refsQ1Only, cases: [], questions });
    assert.equal(crossCited.allQuestionsGrounded, false);
    assert.deepEqual(crossCited.missingKnowledgeQuestions, ['支持 JSON 吗']);
    assert.equal(crossCited.replyZh, '点击三个点即可下载 PDF。');

    // B1: Q2 omitted -> allQuestionsGrounded must be false.
    const omitted = parseDraft(JSON.stringify({
        caseType: 'knowledge',
        questionResolutions: [{ id: 'q1', question: '如何下载 PDF', status: 'answered', refIds: [1], answerZh: '点击三个点下载。' }],
        replyZh: '点击三个点下载。',
    }), { references: refsQ1Only, cases: [], questions });
    assert.equal(omitted.allQuestionsGrounded, false);

    // B2: Zero-ref mixed reply -> fabricated public replyZh stripped, valid branches kept.
    const zeroMixed = parseDraft(JSON.stringify({
        caseType: 'mixed',
        questionResolutions: [
            { id: 'q1', question: '允许商用吗', status: 'answered', refIds: [], answerZh: '允许商用。' },
            { id: 'q2', question: '退款到账了吗', status: 'needs_account_check', refIds: [] },
        ],
        replyZh: '允许商用。',
        mustCheck: ['退款状态'],
        conditionalReplies: [{ if: '处理中', replyZh: '正在处理中。', mode: 'append' }],
    }), { references: [], cases: [], questions: [{ id: 'q1', question: '允许商用吗' }, { id: 'q2', question: '退款到账了吗' }] });
    assert.equal(zeroMixed.replyZh, '');
    assert.equal(zeroMixed.caseType, 'account');
    assert.equal(zeroMixed.conditionalReplies.length, 1);

    // B2: Zero-ref account with replyZh & no branches -> normalized first, then stripped!
    const zeroAccount = parseDraft(JSON.stringify({
        caseType: 'account',
        replyZh: '可以全额退款。',
        conditionalReplies: [],
    }), { references: [], cases: [], questions: [{ id: 'q1', question: '能退款吗' }] });
    assert.equal(zeroAccount.replyZh, '');

    // B2: Real ref [1] exists, model cites invalid [77] -> stripped!
    const badRef = parseDraft(JSON.stringify({
        caseType: 'knowledge',
        questionResolutions: [{ id: 'q1', question: '如何下载 PDF', status: 'answered', refIds: [77] }],
        replyZh: '编造内容。',
    }), { references: refsQ1Only, cases: [], questions: [questions[0]] });
    assert.equal(badRef.replyZh, '');
    assert.deepEqual(badRef.missingKnowledgeQuestions, ['如何下载 PDF']);

    // B2: Zero-ref with 1 needs_customer_info + 1 missing_knowledge -> renders safe server prompt from missingInfo and never leaks policy text.
    const keepInfo = parseDraft(JSON.stringify({
        caseType: 'knowledge',
        questionResolutions: [
            { id: 'q1', status: 'needs_customer_info', missingInfo: ['order_id'], answerZh: '顺便可以全额退款。' },
            { id: 'q2', status: 'missing_knowledge' },
        ],
    }), { references: [], cases: [], questions: [{ id: 'q1', question: '查订单号' }, { id: 'q2', question: '允许商用吗' }] });
    assert.equal(keepInfo.replyZh, '为方便帮您进一步核实处理，请您提供一下：订单号或交易编号。');
    assert.doesNotMatch(keepInfo.replyZh, /全额退款/);
    assert.deepEqual(keepInfo.missingKnowledgeQuestions, ['允许商用吗']);

    // Round-2 Blocker 1a: mixed q1 answered + q2 needs_account_check -> strips leaked account-state claim from public replyZh.
    const leakedAccount = parseDraft(JSON.stringify({
        caseType: 'mixed',
        questionResolutions: [
            { id: 'q1', question: '如何下载 PDF', status: 'answered', refIds: [1], answerZh: '点击三个点即可下载 PDF。' },
            { id: 'q2', question: '退款到账了吗', status: 'needs_account_check', refIds: [] },
        ],
        replyZh: '点击三个点即可下载 PDF。另外您的退款已经到账。',
        mustCheck: ['退款到账状态'],
        conditionalReplies: [{ if: '仍在处理', replyZh: '您的退款仍在处理中。', mode: 'append' }],
    }), { references: refsQ1Only, cases: [], questions: [{ id: 'q1', question: '如何下载 PDF' }, { id: 'q2', question: '退款到账了吗' }] });
    assert.equal(leakedAccount.replyZh, '点击三个点即可下载 PDF。');
    assert.doesNotMatch(leakedAccount.replyZh, /退款已经到账/);
    assert.equal(leakedAccount.allQuestionsGrounded, false);

    // Round-2 Blocker 1b: q1 answered + q2 omitted -> strips leaked unverified text about omitted q2 from public replyZh.
    const leakedOmitted = parseDraft(JSON.stringify({
        caseType: 'knowledge',
        questionResolutions: [
            { id: 'q1', question: '如何下载 PDF', status: 'answered', refIds: [1], answerZh: '点击三个点即可下载 PDF。' },
        ],
        replyZh: '点击三个点即可下载 PDF。未经核实的Q2内容。',
    }), { references: refsQ1Only, cases: [], questions });
    assert.equal(leakedOmitted.replyZh, '点击三个点即可下载 PDF。');
    assert.doesNotMatch(leakedOmitted.replyZh, /未经核实/);
    assert.equal(leakedOmitted.allQuestionsGrounded, false);

    // Round-2 Blocker 1c: mixed q1 without answerZh + q2 needs_account_check -> cannot isolate safe text, clears replyZh safely.
    const leakedNoAnswerZh = parseDraft(JSON.stringify({
        caseType: 'mixed',
        questionResolutions: [
            { id: 'q1', question: '如何下载 PDF', status: 'answered', refIds: [1] },
            { id: 'q2', question: '退款到账了吗', status: 'needs_account_check', refIds: [] },
        ],
        replyZh: '点击三个点即可下载 PDF。退款已经到账。',
        mustCheck: ['退款到账状态'],
        conditionalReplies: [{ if: '仍在处理', replyZh: '您的退款仍在处理中。', mode: 'append' }],
    }), { references: refsQ1Only, cases: [], questions: [{ id: 'q1', question: '如何下载 PDF' }, { id: 'q2', question: '退款到账了吗' }] });
    assert.equal(leakedNoAnswerZh.replyZh, '');
    assert.equal(leakedNoAnswerZh.caseType, 'account');

    // Round-2 Blocker 2: reference missing matchedQuestionIds cannot prove per-question binding or produce allQuestionsGrounded=true.
    const unboundRef = parseDraft(JSON.stringify({
        caseType: 'knowledge',
        questionResolutions: [
            { id: 'q1', question: '如何下载 PDF', status: 'answered', refIds: [1], answerZh: '点击三个点即可下载 PDF。' },
        ],
        replyZh: '点击三个点即可下载 PDF。',
    }), { references: [{ n: 1, title: '无归属引用' }], cases: [], questions: [questions[0]] });
    assert.equal(unboundRef.allQuestionsGrounded, false);
    assert.deepEqual(unboundRef.missingKnowledgeQuestions, ['如何下载 PDF']);
    assert.equal(unboundRef.replyZh, '');
});

test('findSimilarCases builds one bound query with exclusion, date and leakage guards', async () => {
    const calls = [];
    const sequelize = {
        query: async (sql, options) => {
            calls.push({ sql, options });
            return [{
                emailId: 11,
                similarity: '0.42',
                customerRaw: 'Same question\n\nOn Mon, Oct 20, 2026 Support <support@example.com> wrote:\n> quoted',
                agentReplyBody: 'Try the menu\n\n> quoted reply',
                agentReplyHtmlBody: null,
                repliedAt: '2026-10-01T08:00:00.000Z',
            }];
        },
    };
    const beforeDate = new Date('2026-10-20T12:00:00.000Z');
    const replyBefore = new Date('2026-10-21T12:00:00.000Z');
    const result = await findSimilarCases({
        sequelize,
        accountId: 7,
        targetEmail: { id: 42, from: 'Cust <Cust@Example.com>', body: 'Target question', receivedAt: beforeDate },
        limit: 5,
        excludeEmailIds: [42, 43],
        beforeDate,
        replyBefore,
    });

    assert.equal(calls.length, 1);
    const { sql, options } = calls[0];
    assert.match(sql, /similarity\(lower\(left\(coalesce\(nullif\(e\.body, ''\), e\."htmlBody"\), 1500\)\)/);
    assert.match(sql, /e\.direction = 'incoming'/);
    assert.match(sql, /e\."receivedAt" < :beforeDate/);
    assert.match(sql, /e\."receivedAt" >= :since/);
    assert.match(sql, /e\.id NOT IN \(:excludeEmailIds\)/);
    assert.match(sql, /o\."replyTo" = e\.id/);
    assert.match(sql, /"OutboundSendAttempts"/);
    assert.match(sql, /"operationType" = 'forward'/);
    assert.match(sql, /btrim\(coalesce\(o\."to", ''\)\) <> ''/);
    assert.match(sql, /regexp_replace/);
    assert.match(sql, /coalesce\(o\."sentAt", o\."receivedAt"\) < :replyBefore/);
    assert.match(sql, /LIMIT :limit/);
    assert.equal(options.replacements.accountId, 7);
    assert.equal(options.replacements.targetAddress, 'cust@example.com');
    assert.deepEqual(options.replacements.excludeEmailIds, [42, 43]);
    assert.equal(options.replacements.replyBefore.toISOString(), replyBefore.toISOString());
    assert.equal(options.replacements.beforeDate.toISOString(), beforeDate.toISOString());
    assert.equal(options.replacements.since.toISOString(), new Date(beforeDate.getTime() - 120 * 86400000).toISOString());
    assert.deepEqual(result, [{
        emailId: 11,
        similarity: 0.42,
        customerText: 'Same question',
        agentReply: 'Try the menu',
        repliedAt: '2026-10-01T08:00:00.000Z',
    }]);
});

test('createDraftV2 builds context, uses issues only for retrieval and calls generate once', async () => {
    const calls = [];
    const email = { id: 5, subject: 'Refund', body: 'Where is my refund?', from: 'customer@example.com', receivedAt: '2026-10-20T00:00:00.000Z' };
    const qa = {
        extractIssues: async input => { calls.push(['extractIssues', input]); return ['退款到账时间']; },
        retrieve: async input => {
            calls.push(['retrieve', input]);
            return { chunks: [{ title: '退款', content: '7 个工作日', matchedQuestionIds: ['q1'] }], references: [{ n: 1, title: '退款', matchedQuestionIds: ['q1'] }] };
        },
    };
    const generate = async input => {
        calls.push(['generate', input]);
        return { text: '```json\n{"caseType":"knowledge","questionResolutions":[{"id":"q1","status":"answered","refIds":[1],"answerZh":"退款通常 7 个工作日到账。"}]}\n```' };
    };
    const service = createDraftV2({
        sequelize: {},
        qa,
        generate,
        getThreadSummary: async (emailId, options) => {
            assert.equal(emailId, 5);
            assert.equal(options.cacheOnly, true);
            assert.equal(options.asOf, email.receivedAt);
            return { overviewZh: '客户申请退款后询问到账时间' };
        },
    });
    const result = await service.draft({ email, relatedEmails: [email], priorReplies: [], knowledgeBaseIds: ['kb-1'], cases: [] });

    assert.equal(result.caseType, 'knowledge');
    assert.equal(result.replyZh, '退款通常 7 个工作日到账。');
    assert.deepEqual(result.references, [{ n: 1, title: '退款', matchedQuestionIds: ['q1'] }]);
    assert.equal(calls.filter(item => item[0] === 'generate').length, 1);
    const issuesCall = calls.find(item => item[0] === 'extractIssues')[1];
    assert.match(issuesCall.context, /最新客户消息：\nWhere is my refund/);
    assert.match(issuesCall.context, /客户申请退款后询问到账时间/);
    const retrieveCall = calls.find(item => item[0] === 'retrieve')[1];
    assert.deepEqual(retrieveCall.issues, ['退款到账时间', `Refund ${'Where is my refund?'.slice(0, 300)}`]);
    assert.equal(retrieveCall.maxReferences, 12);
    assert.match(calls.find(item => item[0] === 'generate')[1].messages[1].content, /Where is my refund/);
    assert.deepEqual(result.issues, ['退款到账时间']);
});

test('findSimilarCases drops internal forwards not addressed to original sender and cleans HTML replies', async () => {
    const sequelize = {
        query: async () => [
            {
                emailId: 10,
                customerFrom: 'Buyer <a4@example.test>',
                agentReplyTo: '',
                similarity: '0.90',
                customerRaw: 'Please check refund',
                agentReplyBody: 'Blank to header',
                agentReplyHtmlBody: null,
                repliedAt: '2026-10-01T07:00:00.000Z',
            },
            {
                emailId: 11,
                customerFrom: 'Buyer <a4@example.test>',
                agentReplyTo: 'xa4@example.test',
                similarity: '0.80',
                customerRaw: 'Please check refund',
                agentReplyBody: '<p>Wrong recipient</p>',
                agentReplyHtmlBody: null,
                repliedAt: '2026-10-01T08:00:00.000Z',
            },
            {
                emailId: 12,
                customerFrom: 'Buyer2 <buyer2@example.com>',
                agentReplyTo: 'buyer2@example.com',
                similarity: '0.60',
                customerRaw: 'Please check refund',
                agentReplyBody: '<p>We have checked your order.</p>',
                agentReplyHtmlBody: null,
                repliedAt: '2026-10-02T08:00:00.000Z',
            },
        ],
    };
    const result = await findSimilarCases({
        sequelize,
        accountId: 7,
        targetEmail: { id: 42, from: 'me@example.com', body: 'Please check refund', receivedAt: new Date('2026-10-20T00:00:00Z') },
    });
    assert.equal(result.length, 1);
    assert.equal(result[0].emailId, 12);
    assert.equal(result[0].agentReply, 'We have checked your order.');
});

test('createDraftV2 prioritizes prior agent replies and full summary facts/pending items over older customer mails', async () => {
    let draftPrompt = '';
    const email = { id: 5, subject: 'Commercial license', body: 'Still valid after cancel?', from: 'c@example.com', receivedAt: '2026-10-20T00:00:00Z' };
    const qa = {
        analyzeEmailQuestions: async () => ({
            conversationStage: 'hesitating_or_asking_details',
            questions: [{ id: 'q1', question: '取消订阅后商业授权是否仍有效', needsAccountCheck: false, searchQueries: ['取消订阅 商业授权'] }],
            issues: ['取消订阅后商业授权是否仍有效'],
        }),
        retrieveByQuestions: async () => ({
            chunks: [{ title: '09-版权说明', content: '订阅期内生成的作品永久商用', sectionHeading: '商业授权', expanded: true, matchedQuestionIds: ['q1'] }],
            references: [{ n: 1, title: '09-版权说明', sectionHeading: '商业授权', expanded: true }],
        }),
    };
    const service = createDraftV2({
        qa,
        generate: async ({ messages }) => {
            draftPrompt = messages[1].content;
            return { text: JSON.stringify({
                caseType: 'knowledge',
                questionResolutions: [{ id: 'q1', status: 'answered', refIds: [1], answerZh: '订阅期内生成的作品在取消订阅后仍可永久商用。' }],
            }) };
        },
        getThreadSummary: async () => ({
            overviewZh: '客户询问商用版权',
            keyFacts: ['月度标准版'],
            previousActions: ['已说明商业授权范围'],
            pendingItems: ['确认取消订阅后是否继续有效'],
        }),
    });
    const result = await service.draft({
        email,
        relatedEmails: [email, { id: 4, subject: 'Commercial license', body: 'Earlier question', receivedAt: '2026-10-19T00:00:00Z' }],
        priorReplies: [{ body: 'Paid projects include commercial rights.', sentAt: '2026-10-19T12:00:00Z' }],
        knowledgeBaseIds: ['kb-1'],
        cases: [],
    });
    assert.equal(result.caseType, 'knowledge');
    assert.match(draftPrompt, /邮件主题：Commercial license/);
    assert.match(draftPrompt, /关键事实：月度标准版/);
    assert.match(draftPrompt, /此前已采取动作：已说明商业授权范围/);
    assert.match(draftPrompt, /尚未解决事项：确认取消订阅后是否继续有效/);
    assert.ok(draftPrompt.indexOf('此前我们的回复') < draftPrompt.indexOf('同对话其他客户来信'));
    assert.doesNotMatch(draftPrompt, /相似案例：/);
});

test('P0.1 parseDraft single-pass server assembly blocks top-level-only replyZh, duplicate/unknown ids, empty answers, personal state leaks and degraded no_reply', () => {
    const questions = [
        { id: 'q1', question: '取消订阅后还能商用吗' },
        { id: 'q2', question: '如何下载 PDF' },
    ];
    const refs = [
        { n: 1, title: '09-版权手册', sectionHeading: '商业授权', matchedQuestionIds: ['q1'] },
        { n: 2, title: '12-下载手册', sectionHeading: 'PDF导出', matchedQuestionIds: ['q2'] },
    ];

    // 1) Valid single-pass output WITHOUT top-level replyZh or basis assembles public reply in original question order.
    const assembled = parseDraft(JSON.stringify({
        caseType: 'knowledge',
        questionResolutions: [
            { id: 'q2', status: 'answered', refIds: [2], answerZh: '点击项目右侧三个点即可下载 PDF。' },
            { id: 'q1', status: 'answered', refIds: [1], answerZh: '付费订阅期内生成的作品在取消订阅后仍可永久商用。' },
        ],
    }), { references: refs, cases: [], questions });
    assert.equal(assembled.caseType, 'knowledge');
    assert.equal(assembled.allQuestionsGrounded, true);
    assert.equal(assembled.replyZh, '付费订阅期内生成的作品在取消订阅后仍可永久商用。\n\n点击项目右侧三个点即可下载 PDF。');
    assert.deepEqual(assembled.basis, ['知识库: 09-版权手册（商业授权）', '知识库: 12-下载手册（PDF导出）']);

    // 2) Top-level replyZh alone with no questionResolutions is NEVER trusted when references context exists.
    const topLevelOnly = parseDraft(JSON.stringify({
        caseType: 'knowledge',
        replyZh: '未核实的顶层回复。',
    }), { references: refs, cases: [], questions });
    assert.equal(topLevelOnly.replyZh, '');
    assert.equal(topLevelOnly.allQuestionsGrounded, false);

    // 3) Empty answerZh with valid refId cannot produce full coverage.
    const emptyAnswer = parseDraft(JSON.stringify({
        caseType: 'knowledge',
        questionResolutions: [
            { id: 'q1', status: 'answered', refIds: [1], answerZh: '' },
            { id: 'q2', status: 'answered', refIds: [2], answerZh: '点击三个点下载。' },
        ],
    }), { references: refs, cases: [], questions });
    assert.equal(emptyAnswer.allQuestionsGrounded, false);
    assert.equal(emptyAnswer.replyZh, '点击三个点下载。');
    assert.deepEqual(emptyAnswer.basis, ['知识库: 12-下载手册（PDF导出）']);

    // 4) Conflicting duplicate id or unknown id is rejected cleanly and blocks full coverage.
    const conflicted = parseDraft(JSON.stringify({
        caseType: 'knowledge',
        questionResolutions: [
            { id: 'q1', status: 'answered', refIds: [1], answerZh: '版本一。' },
            { id: 'q1', status: 'missing_knowledge' },
            { id: 'q2', status: 'answered', refIds: [2], answerZh: '点击三个点下载。' },
            { id: 'q9', status: 'answered', refIds: [1], answerZh: '未知题号。' },
        ],
    }), { references: refs, cases: [], questions });
    assert.equal(conflicted.allQuestionsGrounded, false);
    assert.equal(conflicted.replyZh, '点击三个点下载。');

    // 5) Personal account state assertion in public answerZh is downgraded to needs_account_check.
    const personalLeak = parseDraft(JSON.stringify({
        caseType: 'knowledge',
        questionResolutions: [
            { id: 'q1', status: 'answered', refIds: [1], answerZh: '您的退款已经到账，请查收。' },
        ],
    }), { references: [refs[0]], cases: [], questions: [questions[0]] });
    assert.equal(personalLeak.replyZh, '');
    assert.equal(personalLeak.caseType, 'account');
    assert.equal(personalLeak.allQuestionsGrounded, false);
    assert.equal(personalLeak.questionResolutions[0].status, 'needs_account_check');

    // 6) analysisIncomplete or failedQuestionIds forbids no_reply, full, and false missingKnowledgeQuestions.
    const degraded = parseDraft(JSON.stringify({
        caseType: 'no_reply',
        questionResolutions: [{ id: 'q1', status: 'missing_knowledge' }],
    }), { references: [], cases: [], questions: [questions[0]], analysisIncomplete: true });
    assert.notEqual(degraded.caseType, 'no_reply');
    assert.equal(degraded.allQuestionsGrounded, false);
    assert.equal(degraded.missingKnowledgeQuestions, undefined);
});

test('P0.1 B1/B2/B3/I1 hardening: branch ref validation, broad personal-state blocking, non-empty questions blocking no_reply, and zero-ref omission not polluting gaps', () => {
    const qAccount = [{ id: 'q1', question: '我的退款到账了吗', needsAccountCheck: true }];
    const qPolicy = [{ id: 'q1', question: '退款规则是什么', needsAccountCheck: false }];
    const refsForQ1 = [{ n: 1, title: '01-退款手册', sectionHeading: '退款时效', matchedQuestionIds: ['q1'] }];
    const refsForQ2Only = [{ n: 1, title: '02-下载手册', matchedQuestionIds: ['q2'] }];

    // B1a: Replace/append branch making ungrounded SLA/fee policy claim with empty or cross-question refIds is dropped.
    const ungroundedReplace = parseDraft(JSON.stringify({
        caseType: 'account',
        questionResolutions: [{ id: 'q1', status: 'needs_account_check' }],
        mustCheck: ['企业套餐退款资格'],
        conditionalReplies: [
            { if: '确认企业套餐', replyZh: '所有退款均在30天内到账，手续费全免。', mode: 'replace', questionId: 'q1', refIds: [] },
            { if: '中文数字时效', replyZh: '退款会在七个工作日内到账。', mode: 'replace', questionId: 'q1', refIds: [] },
            { if: '免除费用承诺', replyZh: '所有费用都会免除。', mode: 'append', questionId: 'q1', refIds: [] },
            { if: '借用他题引用', replyZh: '7天内可全额退款。', mode: 'append', questionId: 'q1', refIds: [1] },
            { if: '纯核实事实', replyZh: '您的退款申请仍在处理中，我们会继续跟进。', mode: 'append' },
        ],
    }), { references: refsForQ2Only, cases: [], questions: qAccount });
    assert.equal(ungroundedReplace.conditionalReplies.length, 1);
    assert.equal(ungroundedReplace.conditionalReplies[0].if, '纯核实事实');

    // B1b: Branch making a policy claim WITH valid per-question refIds is allowed and recorded in basis.
    const groundedBranch = parseDraft(JSON.stringify({
        caseType: 'account',
        questionResolutions: [{ id: 'q1', status: 'needs_account_check' }],
        mustCheck: ['退款状态'],
        conditionalReplies: [
            { if: '确认已发起退款', replyZh: '退款将在7个工作日内到账。', mode: 'replace', questionId: 'q1', refIds: [1] },
        ],
    }), { references: refsForQ1, cases: [], questions: qAccount });
    assert.equal(groundedBranch.conditionalReplies.length, 1);
    assert.deepEqual(groundedBranch.basis, ['知识库: 01-退款手册（退款时效）']);

    // B2a: Personal questions marked needsAccountCheck=true are NEVER accepted as public answered even with a valid manual ref.
    for (const personalQ of [
        '我的退款到账了吗',
        '这笔退款什么时候到账？',
        '退款还没到账，能帮忙查一下吗？',
        '我的订阅是否已取消？',
        '请帮我关闭自动续费。',
        '订单号 123 的退款还要多久能到账？',
        '我上周申请的退款还要多久能到账？',
        '请核实订单 123 的退款到账时间。',
        '可否直接替我取消订阅？',
    ]) {
        const accountFlagBlocked = parseDraft(JSON.stringify({
            caseType: 'knowledge',
            questionResolutions: [{ id: 'q1', status: 'answered', refIds: [1], answerZh: '退款通常 7 个工作日到账。' }],
        }), { references: refsForQ1, cases: [], questions: [{ id: 'q1', question: personalQ, needsAccountCheck: true }] });
        assert.equal(accountFlagBlocked.replyZh, '', `must block personal question: ${personalQ}`);
        assert.equal(accountFlagBlocked.allQuestionsGrounded, false);
        assert.equal(accountFlagBlocked.questionResolutions[0].status, 'needs_account_check');
    }

    // B2b: Common Chinese personal-state rewrites (including conditional-prefix bypasses and "系统显示" account states) are caught even when needsAccountCheck=false.
    for (const phrase of [
        '退款已到账，您可以放心。',
        '已为您的账号退款。',
        '该订单已完成退款。',
        '我们查询到退款已入账。',
        '如果您提供订单号，退款已经到账。',
        '如果您提供订单号，您的退款已经到账。',
        '如果您提供订单号：退款已经到账。',
        '如果您提供订单号则退款已经到账。',
        '如果您提供订单号 退款已经到账。',
        '如果您提供订单号退款已经到账。',
        '您的退款 已经到账。',
        '系统显示：您的退款正在处理中。',
        '系统显示退款正在处理中。',
        '系统显示该订单已支付。',
        '系统显示当前没有活跃订阅。',
        '系统显示：已退款。',
        '系统显示生成失败，费用已原路退回。',
        '系统显示生成失败，但您的支付已成功。',
        '系统显示生成失败，但系统显示您已成功扣费。',
        '系统显示播放失败，系统显示：已到账。',
        '您的退款正在处理中。',
    ]) {
        const res = parseDraft(JSON.stringify({
            caseType: 'knowledge',
            questionResolutions: [{ id: 'q1', status: 'answered', refIds: [1], answerZh: phrase }],
        }), { references: refsForQ1, cases: [], questions: qPolicy });
        assert.equal(res.replyZh, '', `must block personal state leak: ${phrase}`);
        assert.equal(res.allQuestionsGrounded, false);
        assert.equal(res.questionResolutions[0].status, 'needs_account_check');
    }

    // B2c: General conditional policy, product troubleshooting ("系统显示受版权保护" / "系统显示您的文件受版权保护"),
    // and clearly general policy/how-to questions mistakenly tagged needsAccountCheck=true are NOT falsely blocked.
    const generalPolicy = parseDraft(JSON.stringify({
        caseType: 'knowledge',
        questionResolutions: [{ id: 'q1', status: 'answered', refIds: [1], answerZh: '退款通常 7 个工作日到账。如果您的订阅已取消，在当前周期结束前仍可使用。系统显示受版权保护，若页面同时显示积分已退回，若页面同时显示积分已退还，请以实际流水为准。系统显示您的文件受版权保护时，请更换文件。' }],
    }), { references: refsForQ1, cases: [], questions: qPolicy });
    assert.equal(generalPolicy.allQuestionsGrounded, true);
    assert.match(generalPolicy.replyZh, /7 个工作日/);
    assert.match(generalPolicy.replyZh, /系统显示您的文件受版权保护/);

    for (const generalQ of [
        '年订阅退款通常多久到账？',
        '请问年订阅退款通常多久到账？',
        '申请退款后多久能到账？',
        '请问如何取消订阅？',
        '如何申请退款？',
        '付费创作的作品可以商用吗？',
        '手机端无法播放怎么办？',
    ]) {
        const overTaggedPolicy = parseDraft(JSON.stringify({
            caseType: 'knowledge',
            questionResolutions: [{ id: 'q1', status: 'answered', refIds: [1], answerZh: '年订阅退款通常 5-7 个工作日原路退回，可在账户中心操作。' }],
        }), { references: refsForQ1, cases: [], questions: [{ id: 'q1', question: generalQ, needsAccountCheck: true }] });
        assert.equal(overTaggedPolicy.allQuestionsGrounded, true, `must allow general policy question: ${generalQ}`);
        assert.match(overTaggedPolicy.replyZh, /5-7 个工作日/);
    }

    // B3: Non-empty expected questions forbid no_reply even when analysis is complete.
    const blockedNoReply = parseDraft(JSON.stringify({
        caseType: 'no_reply',
        notes: '误判无需回复',
    }), { references: refsForQ1, cases: [], questions: qPolicy });
    assert.notEqual(blockedNoReply.caseType, 'no_reply');
    assert.equal(blockedNoReply.allQuestionsGrounded, false);

    // I1: Zero references with empty/omitted questionResolutions does NOT report false missingKnowledgeQuestions.
    const zeroRefOmitted = parseDraft(JSON.stringify({
        caseType: 'knowledge',
        questionResolutions: [],
    }), { references: [], cases: [], questions: qPolicy });
    assert.equal(zeroRefOmitted.replyZh, '');
    assert.equal(zeroRefOmitted.missingKnowledgeQuestions, undefined);
    assert.equal(zeroRefOmitted.allQuestionsGrounded, false);
});

test('stripQuoted Russian low-false-positive cleaning and positive signature tail verification', () => {
    // 1) "Спасибо" / "Благодарю" are NEVER treated as sign-offs and never cut substantive requests.
    assert.equal(
        stripQuoted('Спасибо!\nПодскажите, как отменить подписку?'),
        'Спасибо!\nПодскажите, как отменить подписку?',
    );
    assert.equal(
        stripQuoted('Благодарю за ответ.\nУ меня списали деньги дважды, верните пожалуйста.'),
        'Благодарю за ответ.\nУ меня списали деньги дважды, верните пожалуйста.',
    );
    assert.equal(
        stripQuoted('Здравствуйте.\nСпасибо!'),
        'Здравствуйте.\nСпасибо!',
    );

    // 2) Formal sign-off followed by substantive text or Russian action/waiting single words (with OR without punctuation!) MUST NOT be cut.
    assert.equal(
        stripQuoted('С уважением,\nСумму списали повторно.'),
        'С уважением,\nСумму списали повторно.',
    );
    assert.equal(
        stripQuoted('С уважением,\nСумму списали повторно'),
        'С уважением,\nСумму списали повторно',
    );
    assert.equal(
        stripQuoted('Хочу вернуть деньги.\n\nС уважением,\nЖду'),
        'Хочу вернуть деньги.\n\nС уважением,\nЖду',
    );
    assert.equal(
        stripQuoted('Хочу вернуть деньги.\n\nС уважением,\nОтветьте'),
        'Хочу вернуть деньги.\n\nС уважением,\nОтветьте',
    );
    assert.equal(
        stripQuoted('Хочу вернуть деньги.\n\nС уважением,\nИван\nСумму списали повторно'),
        'Хочу вернуть деньги.\n\nС уважением,\nИван\nСумму списали повторно',
    );
    // More than 3 trailing lines after formal sign-off is NOT cut.
    assert.equal(
        stripQuoted('Хочу вернуть деньги.\n\nС уважением,\nИван\nivan@example.ru\n+7 999 123-45-67\nООО Вектор'),
        'Хочу вернуть деньги.\n\nС уважением,\nИван\nivan@example.ru\n+7 999 123-45-67\nООО Вектор',
    );

    // 3) Formal sign-off followed by <= 3 positive signature lines IS cut cleanly.
    assert.equal(
        stripQuoted('Хочу вернуть деньги.\n\nС уважением,\nИван'),
        'Хочу вернуть деньги.',
    );
    assert.equal(
        stripQuoted('Прошу отменить подписку.\n\nС наилучшими пожеланиями,\nИван Петров\nivan@example.ru\n+7 (999) 123-45-67'),
        'Прошу отменить подписку.',
    );
    assert.equal(
        stripQuoted('Помогите с заказом.\n\nВсего доброго,\nООО Вектор\nhttps://vektor.ru\nОтправлено с iPhone'),
        'Помогите с заказом.',
    );

    // 4) Russian attribution lines, delimited forward headers, and 3-element Russian header blocks.
    const ruAttr = stripQuoted([
        'Верните деньги, пожалуйста.',
        '',
        'Чт, 20 окт. 2026 г. в 10:00, Support <support@example.com> написал(а):',
        'Старый ответ поддержки.',
    ].join('\n'));
    assert.equal(ruAttr, 'Верните деньги, пожалуйста.');

    const ruDelimFwd = stripQuoted([
        'Посмотрите чек ниже.',
        '-------- Пересылаемое сообщение --------',
        'От: Billing <billing@example.com>',
        'Старая переписка',
    ].join('\n'));
    assert.equal(ruDelimFwd, 'Посмотрите чек ниже.');

    const ruUndelimFwdWithBlock = stripQuoted([
        'Отправляю письмо банка.',
        'Пересылаемое сообщение:',
        'От: Support <support@example.com>',
        'Дата: 20.10.2026 10:00',
        'Кому: client@example.ru',
        'Тема: Оплата',
        'Тело пересланного письма',
    ].join('\n'));
    assert.equal(ruUndelimFwdWithBlock, 'Отправляю письмо банка.');

    // Undelimited forward phrase WITHOUT a 3-element header block is NOT cut!
    const ruPlainMention = stripQuoted([
        'Пересылаемое сообщение',
        'От: вас до сих пор нет ответа',
        'Списали деньги повторно.',
    ].join('\n'));
    assert.match(ruPlainMention, /Списали деньги повторно/);
});

test('evaluateCrossQuestionCoverage covers all 14+ positive and negative deterministic gate cases', () => {
    const { evaluateCrossQuestionCoverage } = require('../services/replySuggestions/draftV2');
    const baseRef = { n: 1, id: 'c1', title: '09-版权与下载手册.md', knowledgeBaseId: 'kb-1', matchedQuestionIds: ['q1'] };

    // Case 1 (POS): Single-section cross-question match (PDF & CSV in same section)
    assert.equal(evaluateCrossQuestionCoverage({
        ref: baseRef,
        evidenceBody: '## 下载格式\n\n支持下载 CSV 和 PDF 格式的文档文件。',
        question: { id: 'q2', question: '支持下载 CSV 吗' },
        answerZh: '支持下载 CSV 格式。',
        boundKbIds: ['kb-1'],
        questionDirectKbIds: [],
    }).allowed, true);

    // Case 2 (POS): Parent ## preamble inheritance + single ### subsection
    const parentChildDoc = [
        '## 商业版权',
        '适用范围：仅适用于网页端付费订阅。',
        '### 取消订阅后的版权',
        '付费订阅期内生成的作品在取消订阅后仍可永久商用。',
        '### 免费试用账号',
        '免费试用账号生成的作品不支持商业使用。',
    ].join('\n\n');
    assert.equal(evaluateCrossQuestionCoverage({
        ref: baseRef,
        evidenceBody: parentChildDoc,
        question: { id: 'q2', question: '网页端付费订阅取消后还能商用吗' },
        answerZh: '网页端付费订阅期内生成的作品取消订阅后仍可永久商用。',
        boundKbIds: ['kb-1'],
    }).allowed, true);

    // Case 3 (POS): Explicit bilingual English question -> Chinese manual slot mapping
    assert.equal(evaluateCrossQuestionCoverage({
        ref: baseRef,
        evidenceBody: '## 文件导出\n\n付费用户支持导出 PDF 和 CSV 格式。',
        question: { id: 'q2', question: 'Can I export PDF files?' },
        answerZh: '支持导出 PDF 格式。',
        boundKbIds: ['kb-1'],
    }).allowed, true);

    // Case 4 (POS): Bidirectional negative-to-negative alignment
    assert.equal(evaluateCrossQuestionCoverage({
        ref: baseRef,
        evidenceBody: '## 文件导出\n\n目前不支持导出 JSON 格式。',
        question: { id: 'q2', question: '支持导出 JSON 吗' },
        answerZh: '目前不支持导出 JSON 格式。',
        boundKbIds: ['kb-1'],
    }).allowed, true);

    // Case 5 (POS): Multi-KB mailbox with matching direct KB anchor
    assert.equal(evaluateCrossQuestionCoverage({
        ref: baseRef,
        evidenceBody: '## 文件导出\n\n支持下载 PDF 格式。',
        question: { id: 'q2', question: '能下载 PDF 吗' },
        answerZh: '支持下载 PDF 格式。',
        boundKbIds: ['kb-1', 'kb-2'],
        questionDirectKbIds: ['kb-1'],
    }).allowed, true);

    // Case 6 (POS): Qualifier-scoped negative alignment (free plan cannot use commercially)
    assert.equal(evaluateCrossQuestionCoverage({
        ref: baseRef,
        evidenceBody: '## 商业授权\n\n付费订阅期间生成的作品支持商业使用；免费试用账号生成的作品不支持商业使用。',
        question: { id: 'q2', question: '免费试用账号生成的作品可以商用吗' },
        answerZh: '免费试用账号生成的作品不支持商业使用。',
        boundKbIds: ['kb-1'],
    }).allowed, true);

    // Case 7 (NEG): Official-site reference rejected
    assert.equal(evaluateCrossQuestionCoverage({
        ref: { ...baseRef, title: '官网-功能介绍.md', isOfficialSite: true },
        evidenceBody: '## 下载\n\n支持下载 PDF。',
        question: { id: 'q2', question: '能下载 PDF 吗' },
        answerZh: '支持下载 PDF。',
        boundKbIds: ['kb-1'],
    }).reason, 'official_site_ref');

    // Case 8 (NEG): Supplemental companion reference (isSupplemental=true) rejected
    assert.equal(evaluateCrossQuestionCoverage({
        ref: { ...baseRef, isSupplemental: true },
        evidenceBody: '## 挽留方案\n\n支持提供降级优惠方案。',
        question: { id: 'q2', question: '有降级方案吗' },
        answerZh: '支持提供降级优惠方案。',
        boundKbIds: ['kb-1'],
    }).reason, 'supplemental_ref');

    // Case 9 (NEG): Deprecated document reference rejected
    assert.equal(evaluateCrossQuestionCoverage({
        ref: { ...baseRef, title: '01-已废弃-下载规则.md' },
        evidenceBody: '## 下载\n\n支持下载 PDF。',
        question: { id: 'q2', question: '能下载 PDF 吗' },
        answerZh: '支持下载 PDF。',
        boundKbIds: ['kb-1'],
    }).reason, 'deprecated_ref');

    // Case 10 (NEG): Multi-KB cross-KB mismatch (or missing direct KB anchor) rejected
    assert.equal(evaluateCrossQuestionCoverage({
        ref: { ...baseRef, knowledgeBaseId: 'kb-2' },
        evidenceBody: '## 下载\n\n支持下载 PDF。',
        question: { id: 'q2', question: '能下载 PDF 吗' },
        answerZh: '支持下载 PDF。',
        boundKbIds: ['kb-1', 'kb-2'],
        questionDirectKbIds: ['kb-1'],
    }).reason, 'cross_kb_mismatch');
    assert.equal(evaluateCrossQuestionCoverage({
        ref: { ...baseRef, knowledgeBaseId: 'kb-1' },
        evidenceBody: '## 下载\n\n支持下载 PDF。',
        question: { id: 'q2', question: '能下载 PDF 吗' },
        answerZh: '支持下载 PDF。',
        boundKbIds: ['kb-1', 'kb-2'],
        questionDirectKbIds: [],
    }).reason, 'cross_kb_mismatch');

    // Case 11 (NEG): Cross-### subsection splicing strictly forbidden
    const crossH3Doc = [
        '## 退款与导出规则',
        '### PDF 导出',
        '支持下载 PDF 文件。',
        '### JSON 说明',
        '目前不支持导出 JSON 格式。',
    ].join('\n\n');
    assert.equal(evaluateCrossQuestionCoverage({
        ref: baseRef,
        evidenceBody: crossH3Doc,
        question: { id: 'q2', question: '支持导出 JSON 吗' },
        answerZh: '支持导出 JSON 格式。',
        boundKbIds: ['kb-1'],
    }).allowed, false);
    assert.equal(evaluateCrossQuestionCoverage({
        ref: baseRef,
        evidenceBody: parentChildDoc,
        question: { id: 'q2', question: '免费试用账号取消订阅后还能商用吗' },
        answerZh: '免费试用账号取消订阅后仍可永久商用。',
        boundKbIds: ['kb-1'],
    }).allowed, false);

    // Case 12 (NEG): Cross-## section splicing strictly forbidden
    const crossH2Doc = [
        '## 商业授权',
        '付费订阅支持永久商用。',
        '## 免费试用',
        '免费试用账号可领取 50 积分。',
    ].join('\n\n');
    assert.equal(evaluateCrossQuestionCoverage({
        ref: baseRef,
        evidenceBody: crossH2Doc,
        question: { id: 'q2', question: '免费试用账号支持商用吗' },
        answerZh: '免费试用账号支持永久商用。',
        boundKbIds: ['kb-1'],
    }).allowed, false);

    // Case 13 (NEG): Bidirectional polarity flip (neg->pos, pos->neg, qualifier flip) rejected
    assert.equal(evaluateCrossQuestionCoverage({
        ref: baseRef,
        evidenceBody: '## 文件导出\n\n目前不支持导出 JSON 格式。',
        question: { id: 'q2', question: '支持导出 JSON 吗' },
        answerZh: '支持导出 JSON 格式。',
        boundKbIds: ['kb-1'],
    }).reason, 'polarity_mismatch');
    assert.equal(evaluateCrossQuestionCoverage({
        ref: baseRef,
        evidenceBody: '## 文件导出\n\n支持导出 PDF 格式。',
        question: { id: 'q2', question: '支持导出 PDF 吗' },
        answerZh: '不支持导出 PDF 格式。',
        boundKbIds: ['kb-1'],
    }).reason, 'polarity_mismatch');
    assert.equal(evaluateCrossQuestionCoverage({
        ref: baseRef,
        evidenceBody: '## 商业授权\n\n付费订阅期间生成的作品支持商业使用；免费试用账号生成的作品不支持商业使用。',
        question: { id: 'q2', question: '免费试用账号生成的作品可以商用吗' },
        answerZh: '免费试用账号生成的作品支持商业使用。',
        boundKbIds: ['kb-1'],
    }).reason, 'polarity_mismatch');

    // Case 14 (NEG): Numeric mismatch, unmappable question (Fail-Closed), and personal account-check question rejected
    assert.equal(evaluateCrossQuestionCoverage({
        ref: baseRef,
        evidenceBody: '## 退款时效\n\n退款将在 7 个工作日内原路退回。',
        question: { id: 'q2', question: '退款多久到账' },
        answerZh: '退款将在 3 个工作日内原路退回。',
        boundKbIds: ['kb-1'],
    }).reason, 'numeric_mismatch');
    assert.equal(evaluateCrossQuestionCoverage({
        ref: baseRef,
        evidenceBody: '## 下载\n\n支持下载 PDF。',
        question: { id: 'q2', question: '你们产品好用吗' },
        answerZh: '非常好用。',
        boundKbIds: ['kb-1'],
    }).reason, 'no_mappable_question_slots');
    assert.equal(evaluateCrossQuestionCoverage({
        ref: baseRef,
        evidenceBody: '## 退款时效\n\n退款将在 7 个工作日内原路退回。',
        question: { id: 'q2', question: '我的退款到账了吗', needsAccountCheck: true },
        answerZh: '退款将在 7 个工作日内原路退回。',
        boundKbIds: ['kb-1'],
    }).reason, 'needs_account_check');

    // P0-1: Missing or empty ref.matchedQuestionIds MUST be rejected as unbound_reference.
    const refMissingIds = { n: 1, id: 'c1', title: '09-版权与下载手册.md', knowledgeBaseId: 'kb-1' };
    assert.deepEqual(evaluateCrossQuestionCoverage({
        ref: refMissingIds,
        evidenceBody: '## 下载格式\n\n支持下载 CSV 和 PDF 格式。',
        question: { id: 'q2', question: '支持下载 CSV 吗' },
        answerZh: '支持下载 CSV 格式。',
        boundKbIds: ['kb-1'],
    }), { allowed: false, reason: 'unbound_reference' });
    assert.deepEqual(evaluateCrossQuestionCoverage({
        ref: { ...refMissingIds, matchedQuestionIds: [] },
        evidenceBody: '## 下载格式\n\n支持下载 CSV 和 PDF 格式。',
        question: { id: 'q2', question: '支持下载 CSV 吗' },
        answerZh: '支持下载 CSV 格式。',
        boundKbIds: ['kb-1'],
    }), { allowed: false, reason: 'unbound_reference' });

    // P0-2a: Same numeric value with different unit (5个工作日 vs 5个月) MUST be rejected.
    assert.equal(evaluateCrossQuestionCoverage({
        ref: baseRef,
        evidenceBody: '## 退款时效\n\n退款将在 5 个工作日内原路退回。',
        question: { id: 'q2', question: '退款多久到账' },
        answerZh: '退款将在 5 个月内原路退回。',
        boundKbIds: ['kb-1'],
    }).reason, 'numeric_mismatch');

    // P0-2b: Compound Chinese numeral (十五天 vs 五天) MUST NOT collide; 十五天 vs 15天 matches.
    assert.equal(evaluateCrossQuestionCoverage({
        ref: baseRef,
        evidenceBody: '## 退款期限\n\n订阅后十五天内可申请退款。',
        question: { id: 'q2', question: '退款期限是多久' },
        answerZh: '订阅后五天内可申请退款。',
        boundKbIds: ['kb-1'],
    }).reason, 'numeric_mismatch');
    assert.equal(evaluateCrossQuestionCoverage({
        ref: baseRef,
        evidenceBody: '## 退款期限\n\n订阅后十五天内可申请退款。',
        question: { id: 'q2', question: '退款期限是多久' },
        answerZh: '订阅后 15 天内可申请退款。',
        boundKbIds: ['kb-1'],
    }).allowed, true);

    // P0-2c: Separate plan_monthly vs plan_yearly slots + clause-level mixed-polarity correspondence.
    const mixedPlanRefund = '## 退款政策\n\n月付支持退款，年付不支持退款。';
    // Ask yearly, answer positive -> rejected.
    assert.equal(evaluateCrossQuestionCoverage({
        ref: baseRef,
        evidenceBody: mixedPlanRefund,
        question: { id: 'q2', question: '年付支持退款吗' },
        answerZh: '年付支持退款。',
        boundKbIds: ['kb-1'],
    }).reason, 'polarity_mismatch');
    // Unconditional generalization ("支持退款") on a conditional mixed-polarity section -> rejected.
    assert.equal(evaluateCrossQuestionCoverage({
        ref: baseRef,
        evidenceBody: mixedPlanRefund,
        question: { id: 'q2', question: '支持退款吗' },
        answerZh: '支持退款。',
        boundKbIds: ['kb-1'],
    }).reason, 'polarity_mismatch');
    // Ask yearly, answer unconditionally -> rejected.
    assert.equal(evaluateCrossQuestionCoverage({
        ref: baseRef,
        evidenceBody: mixedPlanRefund,
        question: { id: 'q2', question: '年付支持退款吗' },
        answerZh: '支持退款。',
        boundKbIds: ['kb-1'],
    }).reason, 'polarity_mismatch');
    // Ask monthly, answer explicitly "月付支持退款" -> allowed!
    assert.equal(evaluateCrossQuestionCoverage({
        ref: baseRef,
        evidenceBody: mixedPlanRefund,
        question: { id: 'q2', question: '月付支持退款吗' },
        answerZh: '月付支持退款。',
        boundKbIds: ['kb-1'],
    }).allowed, true);
    // Ask yearly against a monthly-only section -> rejected as qualifier_mismatch (plan_monthly != plan_yearly).
    assert.equal(evaluateCrossQuestionCoverage({
        ref: baseRef,
        evidenceBody: '## 退款政策\n\n月付支持退款。',
        question: { id: 'q2', question: '年付支持退款吗' },
        answerZh: '年付支持退款。',
        boundKbIds: ['kb-1'],
    }).reason, 'qualifier_mismatch');

    // Russian billing-cycle slots: годовую (yearly) vs месячную (monthly) against mixed-polarity Chinese manual.
    assert.equal(evaluateCrossQuestionCoverage({
        ref: baseRef,
        evidenceBody: mixedPlanRefund,
        question: { id: 'q2', question: 'Можно ли вернуть деньги за годовую подписку?' },
        answerZh: '月付支持退款。',
        boundKbIds: ['kb-1'],
    }).reason, 'polarity_mismatch');
    assert.equal(evaluateCrossQuestionCoverage({
        ref: baseRef,
        evidenceBody: mixedPlanRefund,
        question: { id: 'q2', question: 'Можно ли вернуть деньги за годовую подписку?' },
        answerZh: '年付支持退款。',
        boundKbIds: ['kb-1'],
    }).reason, 'polarity_mismatch');
    assert.equal(evaluateCrossQuestionCoverage({
        ref: baseRef,
        evidenceBody: mixedPlanRefund,
        question: { id: 'q2', question: 'Можно ли вернуть деньги за месячную подписку?' },
        answerZh: '月付支持退款。',
        boundKbIds: ['kb-1'],
    }).allowed, true);
});

test('end-to-end isSupplemental propagation from qaService.retrieveByQuestions into createDraftV2/parseDraft blocks cross-question borrowing while allowing verified non-supplemental cross-question refs', async () => {
    const { createQaService } = require('../services/knowledgeQa/qaService');

    const qa = createQaService({
        models: { KnowledgeMailboxSource: {}, KnowledgeQaMessage: {} },
        catalog: {
            get: async () => '01-退款与格式：7天内全额退款；支持PDF与CSV\n02-挽留方案：降级优惠',
            getMetadata: async () => ({
                manualDocIdsByKb: new Map([['kb-1', ['doc-1', 'doc-retain']]]),
                manualDocsByKb: new Map([['kb-1', [
                    { knowledgeBaseId: 'kb-1', knowledgeId: 'doc-1', fileName: '01-退款与下载.md', line: '01-退款与下载：退款；PDF；CSV' },
                    { knowledgeBaseId: 'kb-1', knowledgeId: 'doc-retain', fileName: '02-挽留与降级方案.md', line: '02-挽留与降级方案：降级优惠' },
                ]]]),
                deprecatedIds: new Set(),
                staleKbCount: 0,
                staleDocCount: 0,
                failedDocCount: 0,
            }),
            expandChunks: async chunks => chunks.map(c => ({ ...c, expanded: true })),
        },
        searchClient: {
            search: async ({ query, knowledgeBaseIds, knowledgeIds }) => {
                if (knowledgeBaseIds) {
                    if (query === '申请退款') {
                        return [{
                            id: 'c-primary',
                            knowledgeId: 'doc-1',
                            knowledgeBaseId: 'kb-1',
                            title: '01-退款与下载.md',
                            content: '## 退款政策\n\n订阅后 7 天内可申请全额退款。\n\n## 下载格式\n\n支持下载 PDF 和 CSV 格式。',
                            score: 0.9,
                        }];
                    }
                    return [];
                }
                if (knowledgeIds?.includes('doc-retain')) {
                    return [{
                        id: 'c-companion',
                        knowledgeId: 'doc-retain',
                        knowledgeBaseId: 'kb-1',
                        title: '02-挽留与降级方案.md',
                        content: '## 挽留方案\n\n可先提供降级优惠方案。',
                        score: 0.72,
                    }];
                }
                return [];
            },
        },
        generate: async () => ({
            text: JSON.stringify({
                stage: 'new',
                questions: [
                    { k: '申请退款', q: '如何申请退款？' },
                    { k: '下载格式', q: '支持下载 CSV 吗？' },
                    { k: '降级优惠', q: '有没有降级优惠方案？' },
                ],
            }),
        }),
    });

    const drafter = createDraftV2({
        qa,
        generate: async () => ({
            text: JSON.stringify({
                caseType: 'knowledge',
                questionResolutions: [
                    // q1 directly uses ref [1] (primary)
                    { id: 'q1', status: 'answered', refIds: [1], answerZh: '订阅后 7 天内可申请全额退款。' },
                    // q2 borrows ref [1] (non-supplemental primary) -> passes all 6 gates on ## 下载格式 unit!
                    { id: 'q2', status: 'answered', refIds: [1], answerZh: '支持下载 CSV 格式。' },
                    // q3 tries to borrow ref [2] (isSupplemental: true companion of q1!) -> MUST be rejected!
                    { id: 'q3', status: 'answered', refIds: [2], answerZh: '可提供降级优惠方案。' },
                ],
            }),
        }),
        getThreadSummary: async () => null,
    });

    const result = await drafter.draft({
        email: { id: 99, subject: 'Refund and formats', body: 'Refund? CSV? Downgrade?', receivedAt: '2026-10-20T00:00:00Z' },
        knowledgeBaseIds: ['kb-1'],
    });

    // Verify ref [2] explicitly preserved isSupplemental === true all the way through buildReference() into draft result!
    const ref1 = result.references.find(r => r.n === 1);
    const ref2 = result.references.find(r => r.n === 2);
    assert.equal(ref1.id, 'c-primary');
    assert.equal(ref1.isSupplemental, undefined);
    assert.equal(ref2.id, 'c-companion');
    assert.equal(ref2.isSupplemental, true);
    assert.deepEqual(ref2.matchedQuestionIds, ['q1']);

    // q1 (direct) and q2 (verified cross-question on non-supplemental primary) succeeded; q3 (borrowing isSupplemental=true ref) was rejected!
    assert.equal(result.questionResolutions.find(q => q.id === 'q1').status, 'answered');
    assert.equal(result.questionResolutions.find(q => q.id === 'q2').status, 'answered');
    assert.equal(result.questionResolutions.find(q => q.id === 'q3').status, 'missing_knowledge');
    assert.match(result.replyZh, /支持下载 CSV 格式/);
    assert.doesNotMatch(result.replyZh, /降级优惠方案/);
    assert.deepEqual(result.missingKnowledgeQuestions, ['有没有降级优惠方案？']);
    assert.equal(result.allQuestionsGrounded, false);

    // Also verify conditionalReplies strictly forbids cross-question ref borrowing even when chunks pass 6 gates.
    const branchNoCross = parseDraft(JSON.stringify({
        caseType: 'account',
        questionResolutions: [{ id: 'q2', status: 'needs_account_check' }],
        mustCheck: ['订阅状态'],
        conditionalReplies: [
            { if: '已确认', replyZh: '7 天内可全额退款。', mode: 'replace', questionId: 'q2', refIds: [1] },
        ],
    }), {
        references: [{ n: 1, id: 'c1', title: '01-退款.md', knowledgeBaseId: 'kb-1', matchedQuestionIds: ['q1'] }],
        chunks: [{ id: 'c1', content: '## 退款\n\n7 天内可全额退款。' }],
        knowledgeBaseIds: ['kb-1'],
        questions: [
            { id: 'q1', question: '退款规则' },
            { id: 'q2', question: '如何申请退款', needsAccountCheck: true },
        ],
    });
    assert.equal(branchNoCross.conditionalReplies.length, 0);
});
