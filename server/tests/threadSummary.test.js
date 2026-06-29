const test = require('node:test');
const assert = require('node:assert/strict');

const {
    SUMMARY_VERSION,
    buildThreadHash,
    buildThreadSummaryCacheKey,
    normalizeSummaryPayload,
    getThreadSummary,
} = require('../services/threadSummary');
const aiRoutes = require('../routes/ai');

const THREAD = {
    seed: { id: 1 },
    emails: [
        {
            id: 1,
            direction: 'incoming',
            receivedAt: '2026-06-01T01:00:00.000Z',
            updatedAt: '2026-06-01T01:30:00.000Z',
            from: 'customer@example.com',
            to: 'support@example.com',
            subject: 'Login issue',
            body: 'I cannot log in to my account.',
        },
        {
            id: 2,
            direction: 'outgoing',
            receivedAt: '2026-06-01T01:10:00.000Z',
            updatedAt: '2026-06-01T01:40:00.000Z',
            from: 'support@example.com',
            to: 'customer@example.com',
            subject: 'Re: Login issue',
            body: 'We asked the customer to reset the password.',
        },
    ],
};

function makeCacheModel(cachedRow) {
    const calls = {
        findOne: [],
        upsert: [],
    };
    return {
        calls,
        model: {
            async findOne(query) {
                calls.findOne.push(query);
                return cachedRow;
            },
            async upsert(row) {
                calls.upsert.push(row);
                return [row, true];
            },
        },
    };
}

function findThreadSummaryHandler() {
    const layer = aiRoutes.stack.find(item => item.route?.path === '/thread-summaries' && item.route.methods.post);
    assert.ok(layer, 'POST /thread-summaries should be registered');
    return layer.route.stack.at(-1).handle;
}

function createResponse() {
    return {
        statusCode: 200,
        body: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            return this;
        },
    };
}

test('buildThreadHash follows message content and ignores updatedAt churn', () => {
    const baseItems = [
        {
            id: 1,
            direction: 'incoming',
            receivedAt: '2026-06-01T01:00:00.000Z',
            updatedAt: '2026-06-01T01:30:00.000Z',
            subject: 'Issue',
            text: 'Original text',
        },
    ];

    const sameContentDifferentUpdate = [{ ...baseItems[0], updatedAt: '2026-06-01T02:00:00.000Z' }];
    const changedContent = [{ ...baseItems[0], text: 'Changed text' }];

    assert.equal(buildThreadHash(baseItems), buildThreadHash(sameContentDifferentUpdate));
    assert.notEqual(buildThreadHash(baseItems), buildThreadHash(changedContent));
});

test('buildThreadSummaryCacheKey includes summary version and thread hash', () => {
    assert.equal(
        buildThreadSummaryCacheKey('abc123'),
        `thread-summary:${SUMMARY_VERSION}:abc123`
    );
});

test('normalizeSummaryPayload parses fenced JSON into bounded structured payload', () => {
    const payload = normalizeSummaryPayload([
        '```json',
        '{',
        '  "overviewZh": "客户无法登录，客服已要求重置密码。",',
        '  "keyFacts": ["账号无法登录"],',
        '  "previousActions": ["客服建议重置密码"],',
        '  "pendingItems": ["等待客户确认"],',
        '  "emailSummariesById": {',
        '    "1": "客户反馈无法登录。",',
        '    "2": "客服回复重置密码。"',
        '  }',
        '}',
        '```',
    ].join('\n'), [{ id: 1 }, { id: 2 }]);

    assert.equal(payload.version, SUMMARY_VERSION);
    assert.equal(payload.overviewZh, '用户无法登录，客服已要求重置密码。');
    assert.deepEqual(payload.keyFacts, ['账号无法登录']);
    assert.deepEqual(payload.previousActions, ['客服建议重置密码']);
    assert.deepEqual(payload.pendingItems, ['等待用户确认']);
    assert.deepEqual(payload.emailSummaries, {
        1: '用户反馈无法登录。',
        2: '客服回复重置密码。',
    });
});

test('normalizeSummaryPayload rejects AI output without overviewZh', () => {
    assert.throws(
        () => normalizeSummaryPayload({ keyFacts: ['x'] }, [{ id: 1 }]),
        /missing overviewZh/
    );
});

test('getThreadSummary returns valid cache hit without generating', async () => {
    const { model, calls } = makeCacheModel({
        summaryJson: JSON.stringify({
            overviewZh: '客户缓存摘要',
            keyFacts: ['缓存事实'],
            previousActions: ['缓存动作'],
            pendingItems: ['等待客户确认'],
            emailSummaries: {
                1: '客户缓存邮件摘要',
            },
        }),
        expiresAt: new Date(Date.now() + 60_000),
    });
    let generated = false;

    const result = await getThreadSummary(1, {
        cacheModel: model,
        threadLoader: async () => THREAD,
        generateSummary: async () => {
            generated = true;
            throw new Error('should not generate on cache hit');
        },
    });

    assert.equal(result.cached, true);
    assert.equal(result.overviewZh, '用户缓存摘要');
    assert.deepEqual(result.pendingItems, ['等待用户确认']);
    assert.equal(result.emailSummaries[1], '用户缓存邮件摘要');
    assert.equal(generated, false);
    assert.equal(calls.findOne.length, 1);
    assert.equal(calls.upsert.length, 0);
});

test('getThreadSummary treats expired cache as miss and upserts generated summary', async () => {
    const { model, calls } = makeCacheModel({
        summaryJson: JSON.stringify({ overviewZh: '过期摘要' }),
        expiresAt: new Date(Date.now() - 60_000),
    });

    const result = await getThreadSummary(1, {
        cacheModel: model,
        threadLoader: async () => THREAD,
        generateSummary: async () => ({
            providerId: 'provider-a',
            model: 'model-a',
            payload: {
                overviewZh: '新摘要',
                keyFacts: ['新事实'],
                previousActions: [],
                pendingItems: ['待确认'],
                emailSummariesById: {
                    1: '客户无法登录。',
                    2: '客服建议重置密码。',
                },
            },
        }),
    });

    assert.equal(result.cached, false);
    assert.equal(result.overviewZh, '新摘要');
    assert.equal(result.emailSummaries[2], '客服建议重置密码。');
    assert.equal(result.emailSummaries[1], '用户无法登录。');
    assert.equal(calls.findOne.length, 1);
    assert.equal(calls.upsert.length, 1);
    assert.equal(calls.upsert[0].providerId, 'provider-a');
    assert.equal(calls.upsert[0].summaryVersion, SUMMARY_VERSION);
    assert.ok(calls.upsert[0].expiresAt > new Date());
});

test('getThreadSummary coalesces concurrent cache misses for the same thread hash', async () => {
    const { model, calls } = makeCacheModel(null);
    let generateCalls = 0;

    const requests = Array.from({ length: 5 }, () => getThreadSummary(1, {
        cacheModel: model,
        threadLoader: async () => THREAD,
        generateSummary: async () => {
            generateCalls += 1;
            await new Promise(resolve => setTimeout(resolve, 20));
            return {
                providerId: 'provider-a',
                model: 'model-a',
                payload: {
                    overviewZh: '并发摘要',
                    keyFacts: ['同一线程'],
                    previousActions: [],
                    pendingItems: [],
                    emailSummariesById: {
                        1: '客户无法登录。',
                    },
                },
            };
        },
    }));

    const results = await Promise.all(requests);

    assert.equal(generateCalls, 1);
    assert.equal(calls.upsert.length, 1);
    assert.equal(results.filter(result => result.cached === false).length, 1);
    assert.equal(results.filter(result => result.cached === true).length, 4);
    assert.ok(results.every(result => result.cacheKey === results[0].cacheKey));
    assert.ok(results.every(result => result.overviewZh === '并发摘要'));
    assert.ok(results.every(result => result.emailSummaries[1] === '用户无法登录。'));
});

test('getThreadSummary clears in-flight generation after failure', async () => {
    const { model, calls } = makeCacheModel(null);
    let generateCalls = 0;

    await assert.rejects(
        () => Promise.all(Array.from({ length: 3 }, () => getThreadSummary(1, {
            cacheModel: model,
            threadLoader: async () => THREAD,
            generateSummary: async () => {
                generateCalls += 1;
                await new Promise(resolve => setTimeout(resolve, 20));
                throw new Error('temporary model failure');
            },
        }))),
        /temporary model failure/
    );

    const retry = await getThreadSummary(1, {
        cacheModel: model,
        threadLoader: async () => THREAD,
        generateSummary: async () => ({
            providerId: 'provider-a',
            model: 'model-a',
            payload: {
                overviewZh: '重试摘要',
                keyFacts: [],
                previousActions: [],
                pendingItems: [],
                emailSummariesById: {},
            },
        }),
    });

    assert.equal(generateCalls, 1);
    assert.equal(calls.upsert.length, 1);
    assert.equal(retry.cached, false);
    assert.equal(retry.overviewZh, '重试摘要');
});

test('POST /thread-summaries rejects deprecated sourceTexts payload', async () => {
    const handler = findThreadSummaryHandler();
    const res = createResponse();

    await handler({ body: { emailId: 1, sourceTexts: ['browser supplied text'] } }, res);

    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /sourceTexts 已废弃/);
});

test('POST /thread-summaries requires emailId', async () => {
    const handler = findThreadSummaryHandler();
    const res = createResponse();

    await handler({ body: {} }, res);

    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, 'emailId 必填');
});
