/**
 * spamFilter 纯函数测试
 *
 * 覆盖范围：
 * - isSpamFolder — 垃圾文件夹判断
 * - isUnsubscribeOrStopContactEmail — 退订邮件检测
 * - buildUnsubscribeHeuristicResult — 启发式结果构建
 * - isFailoverError — 故障转移错误判断
 * - buildAnalysisPrompt — 分析提示词构建
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { Op } = require('sequelize');
const workloadScheduler = require('../services/workloadScheduler');
const providerGateway = require('../services/aiProviderGateway');
const { AiProviderBusyError } = providerGateway;
const { Email, MailAccount, TokenUsageLog, sequelize, sourceMutationSequelize } = require('../models');

const {
    isSpamFolder,
    analyzeEmailWithAI,
    getPendingSpamCount,
    processAccountSpam,
    processAllAccountsWithProgress,
    HIGH_CONFIDENCE_THRESHOLD,
    _internal: {
        isUnsubscribeOrStopContactEmail,
        buildUnsubscribeHeuristicResult,
        isFailoverError,
        buildAnalysisPrompt,
        shouldAutoCorrectUnsubscribeEmail,
        restoreLegitimateEmailToInbox,
        MAX_EMAILS_PER_RUN,
        selectPendingSpamEmails,
        deferSpamEmail,
    },
} = require('../services/spamFilter');

function mockMethod(t, object, key, replacement) {
    const original = object[key];
    object[key] = replacement;
    t.after(() => {
        object[key] = original;
    });
}

// =====================================================================
// isSpamFolder — 垃圾文件夹判断
// =====================================================================

test('isSpamFolder 识别 spam 文件夹', () => {
    assert.equal(isSpamFolder('Spam'), true);
    assert.equal(isSpamFolder('Junk'), true);
    assert.equal(isSpamFolder('垃圾邮件'), true);
    assert.equal(isSpamFolder('[Gmail]/Spam'), true);
});

test('isSpamFolder 不误判正常文件夹', () => {
    assert.equal(isSpamFolder('INBOX'), false);
    assert.equal(isSpamFolder('Sent'), false);
    assert.equal(isSpamFolder('Drafts'), false);
});

// =====================================================================
// isUnsubscribeOrStopContactEmail — 退订邮件检测
// =====================================================================

test('isUnsubscribeOrStopContactEmail 识别退订请求', () => {
    assert.equal(isUnsubscribeOrStopContactEmail({ subject: 'Unsubscribe', from: 'user@test.com' }), true);
    assert.equal(isUnsubscribeOrStopContactEmail({ subject: '退订', from: 'user@test.com' }), true);
    assert.equal(isUnsubscribeOrStopContactEmail({ subject: '取消订阅', from: 'user@test.com' }), true);
});

test('isUnsubscribeOrStopContactEmail 识别停止联系请求', () => {
    assert.equal(isUnsubscribeOrStopContactEmail({
        subject: 'Please',
        from: 'user@test.com',
        body: 'Please stop emailing me',
    }), true);
});

test('isUnsubscribeOrStopContactEmail 不误判正常邮件', () => {
    assert.equal(isUnsubscribeOrStopContactEmail({
        subject: 'I need help with my subscription',
        from: 'user@test.com',
        body: 'Can you help me with my account?',
    }), false);
});

test('isUnsubscribeOrStopContactEmail 对空输入返回 false', () => {
    assert.equal(isUnsubscribeOrStopContactEmail(null), false);
    assert.equal(isUnsubscribeOrStopContactEmail({}), false);
});

test('shouldAutoCorrectUnsubscribeEmail only auto-corrects spam-folder unsubscribe rows', () => {
    assert.equal(shouldAutoCorrectUnsubscribeEmail({
        folder: '垃圾邮件',
        subject: 'Unsubscribe',
        category: 'spam',
        handlingStatus: 'on_hold',
        status: 'resolved',
        spamAnalysisResult: { isLegitimate: false },
    }), true);

    assert.equal(shouldAutoCorrectUnsubscribeEmail({
        folder: 'INBOX',
        subject: 'Unsubscribe',
        category: 'spam',
        handlingStatus: 'on_hold',
        status: 'resolved',
        spamAnalysisResult: { isLegitimate: false },
    }), false);

    assert.equal(shouldAutoCorrectUnsubscribeEmail({
        folder: '垃圾邮件',
        subject: 'Need help',
        category: 'spam',
        handlingStatus: 'on_hold',
        status: 'resolved',
        spamAnalysisResult: { isLegitimate: false },
    }), false);
});

// =====================================================================
// buildUnsubscribeHeuristicResult — 启发式结果
// =====================================================================

test('buildUnsubscribeHeuristicResult 返回合法判定', () => {
    const result = buildUnsubscribeHeuristicResult();
    assert.equal(result.isLegitimate, true);
    assert.equal(result.confidence, 0.99);
    assert.equal(result.model, 'heuristic-unsubscribe');
    assert.equal(result.provider, 'system');
    assert.ok(result.analyzedAt);
});

// =====================================================================
// isFailoverError — 故障转移判断
// =====================================================================

test('isFailoverError 识别超时为可转移错误', () => {
    assert.equal(isFailoverError(new Error('Request timeout')), true);
    assert.equal(isFailoverError(new Error('ETIMEDOUT')), true);
});

test('isFailoverError 识别 503/429 为可转移错误', () => {
    assert.equal(isFailoverError(new Error('Service unavailable 503')), true);
    assert.equal(isFailoverError(new Error('rate limit 429')), true);
});

test('isFailoverError 对 null 返回 false', () => {
    assert.equal(isFailoverError(null), false);
});

// =====================================================================
// buildAnalysisPrompt — 提示词构建
// =====================================================================

test('buildAnalysisPrompt 包含邮件关键信息', () => {
    const email = {
        from: 'user@example.com',
        subject: 'Refund request',
        body: 'I want a refund for my subscription',
    };
    const prompt = buildAnalysisPrompt(email);
    assert.ok(prompt.includes('user@example.com'));
    assert.ok(prompt.includes('Refund request'));
    assert.ok(prompt.includes('refund'));
    assert.ok(prompt.includes('JSON')); // 要求 JSON 格式回复
});

test('buildAnalysisPrompt 截断超长正文', () => {
    const email = {
        from: 'user@test.com',
        subject: 'Test',
        body: 'A'.repeat(1000),
    };
    const prompt = buildAnalysisPrompt(email);
    // 正文应截断到 500 字符
    assert.ok(prompt.length < 2000, '提示词不应过长');
});

// =====================================================================
// HIGH_CONFIDENCE_THRESHOLD — 常量验证
// =====================================================================

test('HIGH_CONFIDENCE_THRESHOLD 为 0.8', () => {
    assert.equal(HIGH_CONFIDENCE_THRESHOLD, 0.8);
});

test('analyzeEmailWithAI returns explicit deferred result when gateway is busy', async () => {
    const originalResolveCandidates = workloadScheduler.resolveConfiguredFeatureCandidates;
    const originalRunFeature = workloadScheduler.runFeature;

    workloadScheduler.resolveConfiguredFeatureCandidates = () => ([
        { provider: { id: 'p1', name: 'Provider 1', apiKey: 'k', isActive: true, models: ['m1'] }, model: 'm1' },
    ]);
    workloadScheduler.runFeature = async () => {
        throw new AiProviderBusyError({
            feature: 'spam_filter',
            lane: 'background_automatic',
            reason: 'busy',
        });
    };

    try {
        const result = await analyzeEmailWithAI({
            subject: 'Refund request',
            from: 'user@example.com',
            body: 'Need help with my subscription',
        });

        assert.equal(result.deferred, true);
        assert.equal(result.reasonCode, 'busy');
        assert.equal(result.code, 'AI_PROVIDER_BUSY');
    } finally {
        workloadScheduler.resolveConfiguredFeatureCandidates = originalResolveCandidates;
        workloadScheduler.runFeature = originalRunFeature;
    }
});

test('analyzeEmailWithAI defers without a provider call when spam filtering is disabled', async (t) => {
    const previousFlag = process.env.AI_GATEWAY_SPAM_FILTER_ENABLED;
    process.env.AI_GATEWAY_SPAM_FILTER_ENABLED = 'false';
    mockMethod(t, workloadScheduler, 'resolveConfiguredFeatureCandidates', () => ([
        { provider: { id: 'p1', name: 'Provider 1', apiKey: 'k', isActive: true, models: ['m1'] }, model: 'm1' },
    ]));

    t.after(() => {
        if (previousFlag === undefined) delete process.env.AI_GATEWAY_SPAM_FILTER_ENABLED;
        else process.env.AI_GATEWAY_SPAM_FILTER_ENABLED = previousFlag;
    });

    const result = await analyzeEmailWithAI({
        subject: 'Refund request',
        from: 'user@example.com',
        body: 'Need help with my subscription',
    });

    assert.equal(result.deferred, true);
    assert.equal(result.reasonCode, 'disabled');
    assert.equal(result.code, 'AI_PROVIDER_BUSY');
});

test('restoreLegitimateEmailToInbox persists classification when the email already left spam', async (t) => {
    mockMethod(t, sequelize, 'query', async () => [[{ protected: false }]]);
    const patches = [];
    const lockedEmail = {
        id: 24,
        accountId: 10,
        folder: 'INBOX',
        spamAnalyzed: false,
        async update(patch) {
            patches.push(patch);
        },
    };

    mockMethod(t, Email, 'findByPk', async () => lockedEmail);
    mockMethod(t, sequelize, 'transaction', async callback => callback({
        LOCK: { UPDATE: 'UPDATE', SHARE: 'SHARE' },
    }));

    const result = await restoreLegitimateEmailToInbox(
        { id: lockedEmail.id },
        'INBOX',
        {
            expectedSpamAnalyzed: false,
            emailPatch: {
                spamAnalyzed: true,
                spamAnalysisResult: { isLegitimate: true, confidence: 0.95 },
            },
        },
    );

    assert.deepEqual(result, { restored: false, reason: 'not_in_spam', ticketIds: [] });
    assert.deepEqual(patches, [{
        spamAnalyzed: true,
        spamAnalysisResult: { isLegitimate: true, confidence: 0.95 },
    }]);
});

test('spam filter has a bounded default batch size', () => {
    assert.equal(MAX_EMAILS_PER_RUN, 50);
});

test('pending scan advances past failures, admits new mail first and retries after a full cycle', async (t) => {
    const accountId = 10001;
    const rows = Array.from({ length: 632 }, (_, index) => ({ id: index + 1, spamAnalyzed: false }));
    const queries = [];
    mockMethod(t, Email, 'findAll', async options => {
        queries.push(options);
        const deferred = options.where.id?.[Op.notIn] || [];
        return rows.filter(row => !deferred.includes(row.id)).slice().reverse().slice(0, options.limit);
    });

    const seen = new Set();
    const first = await selectPendingSpamEmails(accountId);
    assert.equal(first.length, 50);
    for (const row of first) {
        seen.add(row.id);
        deferSpamEmail(accountId, row.id);
    }
    rows.push({ id: 633, spamAnalyzed: false });
    const second = await selectPendingSpamEmails(accountId);
    assert.equal(second[0].id, 633);
    assert.ok(second.every(row => !seen.has(row.id)));
    for (const row of second) {
        seen.add(row.id);
        deferSpamEmail(accountId, row.id);
    }
    while (seen.size < rows.length) {
        const batch = await selectPendingSpamEmails(accountId);
        assert.ok(batch.length <= 50);
        assert.ok(batch.every(row => !seen.has(row.id)));
        for (const row of batch) {
            seen.add(row.id);
            deferSpamEmail(accountId, row.id);
        }
    }
    const retried = await selectPendingSpamEmails(accountId);
    assert.equal(retried.length, 50);
    assert.equal(retried[0].id, 633);
    assert.ok(rows.every(row => row.spamAnalyzed === false));
    assert.deepEqual(queries[0].order, [['receivedAt', 'DESC'], ['id', 'DESC']]);
    assert.deepEqual(queries[0].where.spamAnalyzed, { [Op.ne]: true });
});

test('ordinary and progress scans share deferred queue without reporting failures as rescued', async (t) => {
    const account = { id: 10002, isActive: true, removedAt: null, folders: ['INBOX'] };
    const rows = Array.from({ length: 51 }, (_, index) => ({
        id: index + 1, accountId: account.id, folder: 'Spam', spamAnalyzed: false, subject: 'Support question',
    }));
    mockMethod(t, MailAccount, 'findByPk', async () => account);
    mockMethod(t, MailAccount, 'findAll', async () => [account]);
    mockMethod(t, Email, 'count', async () => rows.length);
    let cycleReturnedNewMail = false;
    mockMethod(t, Email, 'findAll', async options => {
        if (options.where.spamAnalyzed === true) return [];
        // A later cycle is announced through the in-memory queue, not a where clause.
        if (cycleReturnedNewMail) return [{ ...rows[0] }];
        cycleReturnedNewMail = true;
        return rows.slice().reverse().slice(0, options.limit);
    });
    mockMethod(t, workloadScheduler, 'resolveConfiguredFeatureCandidates', () => [{ provider: {}, model: 'fixture' }]);
    mockMethod(t, workloadScheduler, 'runFeature', async () => { throw new AiProviderBusyError({ reason: 'busy' }); });

    assert.deepEqual(await processAccountSpam(account), { analyzed: 0, moved: 0, deferred: 50 });
    const progress = [];
    const result = await processAllAccountsWithProgress(value => progress.push(value));
    assert.deepEqual(result, { analyzed: 0, moved: 0, deferred: 1, total: 51 });
    assert.equal(progress.length, 1);
    assert.equal(progress[0].email.id, 1);
    assert.equal(progress[0].email.deferred, true);
    assert.equal(progress[0].email.wasMoved, undefined);
});

test('provider failure diagnostics classify errors without retaining response text', async (t) => {
    const logs = [];
    mockMethod(t, console, 'error', (...args) => logs.push(args));
    mockMethod(t, workloadScheduler, 'resolveConfiguredFeatureCandidates', () => [{ provider: {}, model: 'fixture' }]);
    mockMethod(t, workloadScheduler, 'runFeature', async () => {
        throw new Error('No JSON found in AI response: private-response-fragment');
    });
    const result = await analyzeEmailWithAI({ subject: 'Support question' });
    assert.deepEqual(result, { deferred: true, reasonCode: 'provider_failure', failureKind: 'invalid_response' });
    assert.ok(!JSON.stringify({ logs, result }).includes('private-response-fragment'));
});

function providerFixture(t, responses, id) {
    const provider = { id, name: 'Fixture Provider', apiKey: 'fixture-only', baseUrl: 'https://1.1.1.1',
        isActive: true, models: ['primary', 'backup'] };
    const calls = [];
    const logs = [];
    mockMethod(t, TokenUsageLog, 'create', async () => ({}));
    mockMethod(t, console, 'warn', (...args) => logs.push(args));
    mockMethod(t, console, 'error', (...args) => logs.push(args));
    mockMethod(t, workloadScheduler, 'resolveConfiguredFeatureCandidates', () =>
        provider.models.map(model => ({ provider, model })));
    mockMethod(t, global, 'fetch', async (url, options) => {
        calls.push(JSON.parse(options.body));
        const next = responses[calls.length - 1];
        assert.ok(next, 'No extra provider attempts are allowed');
        return {
            ok: !next.status || next.status === 200, status: next.status || 200,
            body: { cancel: async () => {} },
            json: async () => {
                if (next.invalidBody) throw new SyntaxError('private-response-fragment');
                return { choices: [{ finish_reason: next.finishReason || 'stop', message: { content: next.content } }] };
            },
        };
    });
    return { calls, logs, provider };
}

test('invalid primary classifications use exactly the configured fallback without changing request parameters', async (t) => {
    const invalid = [
        { content: 'private-response-fragment' },
        { content: '' },
        { content: '{private-response-fragment}' },
        { content: '{"isLegitimate":"false","confidence":0.95}' },
        { content: '{"isLegitimate":true,"confidence":2}' },
        { content: '{"isLegitimate":true,"confidence":', finishReason: 'length' },
        { invalidBody: true },
    ];
    for (let index = 0; index < invalid.length; index++) {
        await t.test(`invalid response ${index}`, async child => {
            const { calls, logs } = providerFixture(child, [invalid[index],
                { content: '{"isLegitimate":true,"confidence":0.95,"reason":"support request"}' }], `invalid-${index}`);
            const result = await analyzeEmailWithAI({ id: 300 + index, subject: 'Support question' });
            assert.deepEqual(calls.map(call => call.model), ['primary', 'backup']);
            assert.ok(calls.every(call => call.max_tokens === 2048 && call.temperature === 0.1));
            assert.equal(result.isLegitimate, true);
            assert.equal(result.confidence, 0.95);
            assert.equal(result.model, 'backup');
            assert.equal(providerGateway.failures.has(`invalid-${index}::primary`), false);
            assert.equal(providerGateway.cooldowns.has(`invalid-${index}::primary`), false);
            assert.ok(!JSON.stringify(logs).includes('private-response-fragment'));
        });
    }
});

test('repeated invalid spam responses keep the same provider model available to translation', async (t) => {
    providerGateway.reset();
    t.after(() => providerGateway.reset());
    const invalid = [{ content: 'no classification' }, { content: '{"isLegitimate":"false","confidence":0.9}' },
        { invalidBody: true }, { content: '{}' }];
    const responses = invalid.flatMap(response => [response, { content: '{"isLegitimate":true,"confidence":0.95}' }]);
    const { calls, provider } = providerFixture(t, responses, 'shared-spam-translation');
    const key = `${provider.id}::primary`;
    for (let index = 0; index < 3; index++) {
        const result = await analyzeEmailWithAI({ id: 400 + index, subject: 'Support question' });
        assert.equal(result.isLegitimate, true);
        assert.equal(result.model, 'backup');
        assert.equal(providerGateway.failures.has(key), false);
        assert.equal(providerGateway.isCoolingDown(provider, 'primary'), false);
    }
    providerGateway.recordFailure(provider, 'primary', new TypeError('fetch failed'));
    assert.equal(providerGateway.failures.get(key), 1);
    assert.equal((await analyzeEmailWithAI({ id: 403, subject: 'Support question' })).model, 'backup');
    assert.equal(providerGateway.failures.get(key), 1, 'Invalid classification must preserve prior transport health');
    assert.equal(providerGateway.isCoolingDown(provider, 'primary'), false);
    assert.deepEqual(calls.map(call => call.model), ['primary', 'backup', 'primary', 'backup',
        'primary', 'backup', 'primary', 'backup']);

    let translated = false;
    const result = await workloadScheduler.runFeature('translation_manual', {
        candidates: [{ provider, model: 'primary' }], waitBudgetMs: 0,
        run: async ({ provider: selected, model }) => {
            assert.equal(selected.id, provider.id);
            assert.equal(model, 'primary');
            translated = true;
            return { translation: 'Translated fixture' };
        },
    });
    assert.equal(translated, true);
    assert.equal(result.translation, 'Translated fixture');
    assert.equal(result.usedFallback, false);
});

test('both invalid candidates remain deferred and cannot write a guessed classification', async (t) => {
    const account = { id: 10003, isActive: true, removedAt: null, folders: ['INBOX'] };
    const email = { id: 300, accountId: account.id, spamAnalyzed: false, folder: 'Spam', subject: 'Support question' };
    const { calls } = providerFixture(t, [{ content: 'private-response-fragment' }, { content: '{}' }], 'both-invalid');
    mockMethod(t, MailAccount, 'findByPk', async () => account);
    mockMethod(t, Email, 'findAll', async options => options.where.spamAnalyzed === true ? [] : [email]);
    let writes = 0;
    mockMethod(t, Email, 'findByPk', async () => { writes++; return email; });
    assert.deepEqual(await processAccountSpam(account), { analyzed: 0, moved: 0, deferred: 1 });
    assert.equal(calls.length, 2);
    assert.equal(writes, 0);
    assert.equal(email.spamAnalyzed, false);
});

test('permanent HTTP failures do not broaden fallback and low confidence is still a valid classification', async (t) => {
    await t.test('401 is not retryable', async child => {
        const { calls } = providerFixture(child, [{ status: 401 }], 'permanent-error');
        const result = await analyzeEmailWithAI({ subject: 'Support question' });
        assert.equal(calls.length, 1);
        assert.equal(result.deferred, true);
        assert.equal(result.failureKind, 'http_error');
        assert.equal(result.httpStatus, 401);
    });
    await t.test('valid low confidence and zero are retained without a fallback', async child => {
        const { calls } = providerFixture(child, [{ content: '{"isLegitimate":true,"confidence":0}' }], 'valid-zero');
        const result = await analyzeEmailWithAI({ subject: 'Support question' });
        assert.equal(calls.length, 1);
        assert.equal(result.isLegitimate, true);
        assert.equal(result.confidence, 0);
    });
    await t.test('a complete valid classification survives output-limit metadata', async child => {
        const { calls } = providerFixture(child, [{ content: '{"isLegitimate":true,"confidence":0.95}',
            finishReason: 'length' }], 'valid-length');
        const result = await analyzeEmailWithAI({ subject: 'Support question' });
        assert.equal(calls.length, 1);
        assert.equal(result.isLegitimate, true);
        assert.equal(result.confidence, 0.95);
    });
});

test('processAccountSpam stops before AI when account is removed after scanning starts', async (t) => {
    const activeAccount = { id: 7, removedAt: null, folders: ['INBOX'] };
    const removedAccount = {
        ...activeAccount,
        removedAt: new Date('2026-07-25T00:00:00Z'),
    };
    let accountReads = 0;
    let aiCalled = false;
    let emailUpdates = 0;

    mockMethod(t, MailAccount, 'findByPk', async () => {
        accountReads += 1;
        return accountReads === 1 ? activeAccount : removedAccount;
    });
    mockMethod(t, Email, 'findAll', async () => [{
        id: 20,
        accountId: 7,
        folder: 'Spam',
        subject: 'Question',
        from: 'customer@example.com',
        update: async () => {
            emailUpdates += 1;
        },
    }]);
    mockMethod(t, workloadScheduler, 'resolveConfiguredFeatureCandidates', () => {
        aiCalled = true;
        return [];
    });

    const result = await processAccountSpam(activeAccount);

    assert.equal(accountReads >= 2, true);
    assert.equal(aiCalled, false);
    assert.equal(emailUpdates, 0);
    assert.deepEqual(result, { analyzed: 0, moved: 0, deferred: 0 });
});

test('processAccountSpam skips all local writes when removal wins after analysis', async (t) => {
    mockMethod(t, sequelize, 'query', async () => [[{ protected: false }]]);
    const activeAccount = { id: 7, removedAt: null, folders: ['INBOX'] };
    const removedAccount = {
        ...activeAccount,
        removedAt: new Date('2026-07-25T00:00:00Z'),
    };
    let accountReads = 0;
    let aiCalls = 0;
    let emailUpdates = 0;

    mockMethod(t, MailAccount, 'findByPk', async () => {
        accountReads += 1;
        return accountReads < 5 ? activeAccount : removedAccount;
    });
    mockMethod(t, sequelize, 'getDialect', () => 'sqlite');
    mockMethod(t, Email, 'findAll', async () => [{
        id: 21,
        accountId: 7,
        folder: 'Spam',
        subject: 'Refund question',
        from: 'customer@example.com',
        body: 'Please help',
        update: async () => {
            emailUpdates += 1;
        },
    }]);
    mockMethod(t, workloadScheduler, 'resolveConfiguredFeatureCandidates', () => [{
        provider: { id: 'p1', name: 'Provider', apiKey: 'key' },
        model: 'model-a',
    }]);
    mockMethod(t, workloadScheduler, 'runFeature', async () => {
        aiCalls += 1;
        return {
            isLegitimate: true,
            confidence: 0.95,
            reason: 'support request',
        };
    });
    mockMethod(t, Email, 'findByPk', async () => ({
        id: 21,
        accountId: 7,
        folder: 'Spam',
        spamAnalyzed: false,
        async update() {
            emailUpdates += 1;
        },
    }));
    mockMethod(t, sequelize, 'transaction', async callback => callback({
        LOCK: { UPDATE: 'UPDATE', SHARE: 'SHARE' },
    }));

    const result = await processAccountSpam(activeAccount);

    assert.equal(aiCalls, 1);
    assert.equal(accountReads >= 5, true);
    assert.equal(emailUpdates, 0);
    assert.deepEqual(result, { analyzed: 0, moved: 0, deferred: 0 });
});

test('spam AI/database writes do not acquire the mailbox source lock', async (t) => {
    mockMethod(t, sequelize, 'query', async () => [[{ protected: false }]]);
    const activeAccount = { id: 8, removedAt: null, folders: ['INBOX'] };
    const email = {
        id: 22,
        accountId: activeAccount.id,
        folder: 'Spam',
        subject: 'Low confidence classification',
        from: 'customer@example.com',
        body: 'Please review this message',
        async update() {},
    };

    mockMethod(t, sequelize, 'getDialect', () => 'postgres');
    mockMethod(t, sourceMutationSequelize, 'getDialect', () => 'postgres');
    mockMethod(t, sourceMutationSequelize.connectionManager, 'getConnection', async () => {
        throw new Error('spam AI/database path must not acquire a mailbox source lock');
    });
    mockMethod(t, MailAccount, 'findByPk', async () => activeAccount);
    mockMethod(t, Email, 'findAll', async () => [email]);
    mockMethod(t, Email, 'findByPk', async () => email);
    mockMethod(t, sequelize, 'transaction', async callback => callback({
        LOCK: { UPDATE: 'UPDATE', SHARE: 'SHARE' },
    }));
    mockMethod(t, workloadScheduler, 'resolveConfiguredFeatureCandidates', () => [{
        provider: { id: 'p1', name: 'Provider', apiKey: 'key' },
        model: 'model-a',
    }]);
    mockMethod(t, workloadScheduler, 'runFeature', async () => ({
        isLegitimate: false,
        confidence: 0.4,
        reason: 'low confidence spam',
    }));

    const result = await processAccountSpam(activeAccount);

    // 0.5 legitimate now restores to the inbox; a low-confidence spam verdict persists.
    assert.deepEqual(result, { analyzed: 1, moved: 0, deferred: 0 });
});

test('concurrent spam runs for one account share the same in-flight task', async (t) => {
    mockMethod(t, sequelize, 'query', async () => [[{ protected: false }]]);
    const activeAccount = { id: 9, removedAt: null, folders: ['INBOX'] };
    const email = {
        id: 23,
        accountId: activeAccount.id,
        folder: 'Spam',
        subject: 'Concurrent classification',
        from: 'customer@example.com',
        body: 'Please review this message',
        async update() {},
    };
    let aiStarted;
    const aiStartedPromise = new Promise(resolve => { aiStarted = resolve; });
    let releaseAi;
    const aiReleasePromise = new Promise(resolve => { releaseAi = resolve; });
    let aiCalls = 0;

    mockMethod(t, MailAccount, 'findByPk', async () => activeAccount);
    mockMethod(t, Email, 'findAll', async () => [email]);
    mockMethod(t, Email, 'findByPk', async () => email);
    mockMethod(t, sequelize, 'transaction', async callback => callback({
        LOCK: { UPDATE: 'UPDATE', SHARE: 'SHARE' },
    }));
    mockMethod(t, workloadScheduler, 'resolveConfiguredFeatureCandidates', () => [{
        provider: { id: 'p1', name: 'Provider', apiKey: 'key' },
        model: 'model-a',
    }]);
    mockMethod(t, workloadScheduler, 'runFeature', async () => {
        aiCalls += 1;
        aiStarted();
        await aiReleasePromise;
        return { isLegitimate: true, confidence: 0.5, reason: 'low confidence' };
    });

    const firstRun = processAccountSpam(activeAccount);
    await aiStartedPromise;
    const secondRun = processAccountSpam(activeAccount);
    releaseAi();

    const [firstResult, secondResult] = await Promise.all([firstRun, secondRun]);
    assert.equal(aiCalls, 1);
    assert.deepEqual(secondResult, firstResult);
});

test('getPendingSpamCount filters out removed-account email rows', async (t) => {
    let capturedWhere = null;
    mockMethod(t, Email, 'count', async options => {
        capturedWhere = options.where;
        return 4;
    });

    assert.equal(await getPendingSpamCount(), 4);
    const conditions = capturedWhere[Op.and];
    assert.equal(Array.isArray(conditions), true);
    assert.match(
        String(conditions[1].accountId[Op.in].val),
        /"MailAccounts".*"removedAt" IS NULL/,
    );
});
