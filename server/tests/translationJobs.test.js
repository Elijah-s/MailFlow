const test = require('node:test');
const assert = require('node:assert/strict');
const translationJobs = require('../services/translationJobs');
const translationService = require('../services/translationService');
const { TranslationJob } = require('../models');
const { AiProviderBusyError } = require('../services/aiProviderGateway');

const { _internal } = require('../services/translationJobs');
const {
    isRetryableError,
    computeBackoffMs,
    computeBackgroundFailureCooldownMs,
    containsTranslationErrorMarkers,
    clamp,
    getJobMaxAttempts,
    getJobTimeoutMs,
    getInitialNextRunAt,
    shouldReuseInFlightJob,
    JOB_ORDER,
    buildClaimPendingJobsSql,
} = _internal;

// =====================================================================
// isRetryableError — 不可恢复错误检测
// =====================================================================

test('isRetryableError 识别 Insufficient Balance 为不可恢复错误', () => {
    const err = new Error('Insufficient Balance');
    assert.equal(isRetryableError(err), false);
});

test('isRetryableError 识别余额不足（中文）为不可恢复错误', () => {
    const err = new Error('调用失败：余额不足，请充值后重试');
    assert.equal(isRetryableError(err), false);
});

test('isRetryableError 识别 invalid_api_key 为不可恢复错误', () => {
    const err = new Error('invalid_api_key: The API key provided is invalid');
    assert.equal(isRetryableError(err), false);
});

test('isRetryableError 识别 Incorrect API key 为不可恢复错误', () => {
    const err = new Error('Incorrect API key provided');
    assert.equal(isRetryableError(err), false);
});

test('isRetryableError 识别 model_not_found 为不可恢复错误', () => {
    const err = new Error('model_not_found: gpt-99 does not exist');
    assert.equal(isRetryableError(err), false);
});

test('isRetryableError 识别 timeout 为可重试错误', () => {
    const err = new Error('Request timeout after 90s');
    assert.equal(isRetryableError(err), true);
});

test('isRetryableError 识别 terminated 为可重试错误', () => {
    const err = new Error('上游翻译请求被中断（terminated），将自动重试/回退');
    assert.equal(isRetryableError(err), true);
});

test('isRetryableError 识别 503 为可重试错误', () => {
    const err = new Error('Service temporarily unavailable (503)');
    assert.equal(isRetryableError(err), true);
});

test('isRetryableError 识别 429 限流为可重试错误', () => {
    const err = new Error('rate limit exceeded (429)');
    assert.equal(isRetryableError(err), true);
});

test('translation jobs share provider retry classification without a missing-error fallback', () => {
    assert.equal(isRetryableError, require('../services/aiProviderGateway').isRetryableProviderError);
    assert.equal(isRetryableError(null), false);
});

test('isRetryableError 对普通未知错误返回 false', () => {
    const err = new Error('Some unknown error happened');
    assert.equal(isRetryableError(err), false);
});

// =====================================================================
// computeBackoffMs — 退避延迟计算
// =====================================================================

test('computeBackoffMs 返回合理范围内的延迟（attempt=1）', () => {
    const delay = computeBackoffMs(1);
    // base=30000, 2^0=1, jitter 0~5000 → 30000~35000
    assert.ok(delay >= 30000, `delay=${delay} should be >= 30000`);
    assert.ok(delay <= 35000, `delay=${delay} should be <= 35000`);
});

test('computeBackoffMs 随 attempt 指数增长', () => {
    const delay3 = computeBackoffMs(3);
    // attempt=3: base*2^2 = 120000, +jitter → 120000~125000
    // 由于 jitter 的随机性，只验证 delay3 的基础值大于 attempt=1 的基础值
    assert.ok(delay3 >= 120000, `delay3=${delay3} should be >= 120000`);
});

test('computeBackoffMs 不超过最大延迟', () => {
    const delay = computeBackoffMs(20); // 超大 attempt
    assert.ok(delay <= 600000 + 5000, `delay=${delay} should be <= maxDelay + jitter`);
});

// =====================================================================
// 队列优先级与分级策略
// =====================================================================

test('force=true 不复用 in-flight 任务', () => {
    assert.equal(shouldReuseInFlightJob({ force: true }), false);
});

test('force=false 复用 in-flight 任务', () => {
    assert.equal(shouldReuseInFlightJob({ force: false }), true);
    assert.equal(shouldReuseInFlightJob({}), true);
});

test('强制任务使用最早 nextRunAt 以优先调度', () => {
    const now = new Date('2026-04-30T08:00:00Z');
    assert.equal(getInitialNextRunAt({ force: true }, now).getTime(), 0);
    assert.equal(getInitialNextRunAt({ force: false }, now).getTime(), now.getTime());
});

test('调度顺序优先 force 任务', () => {
    assert.deepEqual(JOB_ORDER, [
        ['force', 'DESC'],
        ['nextRunAt', 'ASC'],
        ['updatedAt', 'ASC'],
        ['id', 'ASC'],
    ]);
});

test('Postgres 翻译任务 claim 使用 SKIP LOCKED 防止跨实例重复领取', () => {
    const sql = buildClaimPendingJobsSql('TranslationJobs');

    assert.match(sql, /FOR UPDATE OF job SKIP LOCKED/);
    assert.match(sql, /INNER JOIN "Emails" AS email ON email\."id" = job\."emailId"/);
    assert.match(sql, /INNER JOIN "MailAccounts" AS account/);
    assert.match(sql, /account\."removedAt" IS NULL/);
    assert.match(sql, /UPDATE "TranslationJobs" AS job/);
    assert.match(sql, /RETURNING job\.\*/);
});

test('enqueueEmailTranslation rejects removed-account email before creating a job', async () => {
    const originalLoader = translationService._internal.loadOperationalEmailForTranslation;
    const originalCreate = TranslationJob.create;
    let createCalls = 0;

    translationService._internal.loadOperationalEmailForTranslation = async () => {
        const error = new Error('该邮箱已解除接入，无法执行此操作');
        error.code = 'ACCOUNT_REMOVED';
        error.status = 409;
        throw error;
    };
    TranslationJob.create = async () => {
        createCalls += 1;
        return {};
    };

    try {
        await assert.rejects(
            () => translationJobs.enqueueEmailTranslation(12, { force: true }),
            error => error.code === 'ACCOUNT_REMOVED',
        );
        assert.equal(createCalls, 0);
    } finally {
        translationService._internal.loadOperationalEmailForTranslation = originalLoader;
        TranslationJob.create = originalCreate;
    }
});

test('分级 maxAttempts：前台 5 次、后台正文 2 次、后台主题 3 次', () => {
    assert.equal(getJobMaxAttempts({ force: true, type: 'body' }), 5);
    assert.equal(getJobMaxAttempts({ force: false, type: 'body' }), 2);
    assert.equal(getJobMaxAttempts({ force: false, type: 'subject' }), 3);
    assert.equal(getJobMaxAttempts({ force: false, simple: true }), 3);
});

test('分级 timeout：前台 300s、后台正文 120s、后台主题 60s', () => {
    assert.equal(getJobTimeoutMs({ force: true, type: 'body' }), 300000);
    assert.equal(getJobTimeoutMs({ force: false, type: 'body' }), 120000);
    assert.equal(getJobTimeoutMs({ force: false, type: 'subject' }), 60000);
    assert.equal(getJobTimeoutMs({ force: false, simple: true }), 60000);
});

// =====================================================================
// containsTranslationErrorMarkers — 错误段落检测
// =====================================================================

test('containsTranslationErrorMarkers 检测字符串中的错误标记', () => {
    assert.equal(containsTranslationErrorMarkers('[Translation Error: timeout]'), true);
});

test('containsTranslationErrorMarkers 检测数组中的错误段落', () => {
    const segments = [
        { original: 'Hello', translated: '你好' },
        { original: 'World', translated: '[Translation Error: terminated]' },
    ];
    assert.equal(containsTranslationErrorMarkers(segments), true);
});

test('containsTranslationErrorMarkers 对正常数组返回 false', () => {
    const segments = [
        { original: 'Hello', translated: '你好' },
        { original: 'World', translated: '世界' },
    ];
    assert.equal(containsTranslationErrorMarkers(segments), false);
});

test('containsTranslationErrorMarkers 对 null/undefined 返回 false', () => {
    assert.equal(containsTranslationErrorMarkers(null), false);
    assert.equal(containsTranslationErrorMarkers(undefined), false);
});

test('containsTranslationErrorMarkers 对空字符串返回 false', () => {
    assert.equal(containsTranslationErrorMarkers(''), false);
});

// =====================================================================
// clamp — 值域钳制
// =====================================================================

test('clamp 将过小值钳制到 min', () => {
    assert.equal(clamp(5, 10, 100), 10);
});

test('clamp 将过大值钳制到 max', () => {
    assert.equal(clamp(200, 10, 100), 100);
});

test('clamp 保持范围内的值不变', () => {
    assert.equal(clamp(50, 10, 100), 50);
});

test('gateway busy defers translation job without incrementing attempts', async () => {
    const originalTranslateEmail = translationService.translateEmail;
    const originalUpdate = TranslationJob.update;

    const updates = [];

    translationService.translateEmail = async () => {
        throw new AiProviderBusyError({
            feature: 'translation_job_background',
            lane: 'background_automatic',
            reason: 'busy',
            waitMs: 0,
        });
    };
    TranslationJob.update = async (payload) => {
        updates.push(payload);
        return [1];
    };

    try {
        await translationJobs._runJob({
            id: 9,
            emailId: 123,
            force: false,
            simple: false,
            type: 'body',
            startedAt: new Date('2026-06-22T08:00:00Z'),
        }, { alreadyClaimed: true });

        assert.equal(updates.length >= 1, true);
        assert.equal(updates[0].status, 'queued');
        assert.equal('attempts' in updates[0], false);
        assert.match(updates[0].error, /AI_PROVIDER_BUSY/);
    } finally {
        translationService.translateEmail = originalTranslateEmail;
        TranslationJob.update = originalUpdate;
    }
});

test('translation job clears timeout timer after successful execution', async () => {
    const originalTranslateEmail = translationService.translateEmail;
    const originalUpdate = TranslationJob.update;
    const commit = translationJobs._commitResult;
    translationJobs._commitResult = async ({ write, values }) => write(values);
    const originalSetTimeout = global.setTimeout;
    const originalClearTimeout = global.clearTimeout;

    const clearedTimers = [];
    const fakeTimer = { id: 'fake-timeout' };

    translationService.translateEmail = async () => ({
        translation: [{ original: 'hello', translated: '你好' }],
        isStructured: true,
        sourceText: 'hello',
        providerId: 'provider-a',
        model: 'model-a',
        targetLanguage: 'zh-CN',
        sourceHash: 'hash',
    });
    TranslationJob.update = async () => [1];
    global.setTimeout = () => fakeTimer;
    global.clearTimeout = (timer) => {
        clearedTimers.push(timer);
    };

    try {
        await translationJobs._runJob({
            id: 10,
            emailId: 124,
            force: false,
            simple: false,
            type: 'body',
            startedAt: new Date('2026-06-22T08:00:00Z'),
        }, { alreadyClaimed: true });

        assert.deepEqual(clearedTimers, [fakeTimer]);
    } finally {
        translationService.translateEmail = originalTranslateEmail;
        TranslationJob.update = originalUpdate;
        translationJobs._commitResult = commit;
        global.setTimeout = originalSetTimeout;
        global.clearTimeout = originalClearTimeout;
    }
});

test('后台失败冷却按 30 分钟、2 小时、24 小时阶梯递增', () => {
    assert.equal(computeBackgroundFailureCooldownMs(0), 0);
    assert.equal(computeBackgroundFailureCooldownMs(1), 30 * 60 * 1000);
    assert.equal(computeBackgroundFailureCooldownMs(2), 2 * 60 * 60 * 1000);
    assert.equal(computeBackgroundFailureCooldownMs(3), 24 * 60 * 60 * 1000);
    assert.equal(computeBackgroundFailureCooldownMs(10), 24 * 60 * 60 * 1000);
});

test('后台非强制入队在冷却期内复用失败任务，冷却结束后和 force=true 可重新入队', async () => {
    const originalLoader = translationService._internal.loadOperationalEmailForTranslation;
    const originalFindAll = TranslationJob.findAll;
    const originalFindOne = TranslationJob.findOne;
    const originalCount = TranslationJob.count;
    const originalCreate = TranslationJob.create;

    let createCalls = 0;
    let recentFailedJob = null;
    let recentFailedCount = 1;

    translationService._internal.loadOperationalEmailForTranslation = async () => ({ id: 88, body: 'Retryable email body', htmlBody: null, subject: 'Hi' });
    TranslationJob.findAll = async () => [];
    TranslationJob.findOne = async ({ where }) => {
        if (where?.status === 'failed') return recentFailedJob;
        return null;
    };
    TranslationJob.count = async () => recentFailedCount;
    TranslationJob.create = async (payload) => {
        createCalls += 1;
        return { id: 900 + createCalls, ...payload };
    };

    try {
        // 10 分钟前失败过 1 次（冷却期 30 分钟）：后台入队应被拦截并返回旧失败任务
        recentFailedJob = {
            id: 501,
            emailId: 88,
            type: 'body',
            status: 'failed',
            error: 'Empty response from AI',
            finishedAt: new Date(Date.now() - 10 * 60 * 1000),
        };
        recentFailedCount = 1;
        const cooled = await translationJobs.enqueueEmailTranslation(88, { type: 'body', force: false });
        assert.equal(cooled.id, 501);
        assert.equal(createCalls, 0);

        // 用户前台手动重翻译（force=true）：不受后台冷却期限制
        const forced = await translationJobs.enqueueEmailTranslation(88, { type: 'body', force: true });
        assert.equal(forced.id, 901);
        assert.equal(createCalls, 1);

        // 40 分钟前失败过 1 次（已过 30 分钟冷却期）：允许重新入队
        recentFailedJob = {
            ...recentFailedJob,
            finishedAt: new Date(Date.now() - 40 * 60 * 1000),
        };
        const retried = await translationJobs.enqueueEmailTranslation(88, { type: 'body', force: false });
        assert.equal(retried.id, 902);
        assert.equal(createCalls, 2);

        // 40 分钟前失败过 2 次（冷却期 2 小时）：仍在冷却期内，不重复入队
        recentFailedCount = 2;
        const cooledAgain = await translationJobs.enqueueEmailTranslation(88, { type: 'body', force: false });
        assert.equal(cooledAgain.id, 501);
        assert.equal(createCalls, 2);
    } finally {
        translationService._internal.loadOperationalEmailForTranslation = originalLoader;
        TranslationJob.findAll = originalFindAll;
        TranslationJob.findOne = originalFindOne;
        TranslationJob.count = originalCount;
        TranslationJob.create = originalCreate;
    }
});

test('job warnings contain only a single line and fixed error categories', async t => {
    const warnings = [];
    t.mock.method(console, 'warn', (...args) => warnings.push(args));
    t.mock.method(TranslationJob, 'update', async () => [1]);
    const cases = [
        ['timeout', 'TIMEOUT'], ['Insufficient Balance', 'INSUFFICIENT_BALANCE'], ['invalid_api_key', 'INVALID_API_KEY'],
        ['model_not_found', 'MODEL_NOT_FOUND'], ['Translation service not initialized', 'PROVIDER_NOT_INITIALIZED'],
        ['Empty response from AI', 'EMPTY_RESPONSE'], ['status 429', 'RATE_LIMITED'], ['status 503', 'UPSTREAM_5XX'],
        ['邮件没有可翻译的内容','EMPTY_SOURCE'], ['fetch failed', 'NETWORK_ERROR'], ['unclassified', 'UNKNOWN_ERROR'],
    ];
    let failure;
    t.mock.method(translationService, 'translateEmail', async () => { throw failure; });
    for (const [reason, category] of cases) {
        const raw = 'fixture-private\nsecond-line\r';
        failure = Object.assign(new Error(reason+' '+raw), {code:raw, name:raw});
        await translationJobs._runJob({id:12, emailId:1, type:'body', maxAttempts:1}, {alreadyClaimed:true});
        assert.deepEqual(warnings.splice(0), [['[TranslationJob] jobId=12 type=body status=failed attempt=1 code='+category]]);
    }
    failure = Object.assign(new Error('fixture-private\nsecond-line'), {status:503});
    await translationJobs._runJob({id:13, emailId:1, type:'body', maxAttempts:2}, {alreadyClaimed:true});
    assert.deepEqual(warnings, [['[TranslationJob] jobId=13 type=body status=retrying attempt=1 code=UPSTREAM_5XX']]);
});
