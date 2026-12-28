const test = require('node:test');
const assert = require('node:assert/strict');
const { Op } = require('sequelize');

const { Email } = require('../models');
const {
    getEmailThreadsForSeeds: loadEmailThreadsForSeeds,
    _internal: emailThreadInternal,
} = require('../services/emailThreadService');
const {
    buildThreadHash,
    buildThreadItems,
    buildThreadSummaryCacheKey,
    readThreadSummaryCaches,
} = require('../services/threadSummary');
const {
    buildAnalysisInput,
    redactSensitiveText,
    _internal: analysisInputInternal,
} = require('../services/botNotification/analysisInput');

function makeEmail(id, overrides = {}) {
    return {
        id,
        accountId: 7,
        messageId: `<message-${id}@example.test>`,
        rfcInReplyTo: null,
        rfcReferences: null,
        replyTo: null,
        direction: 'incoming',
        receivedAt: '2026-09-04T08:00:00.000Z',
        updatedAt: '2026-09-04T08:01:00.000Z',
        from: 'user@example.test',
        fromName: 'A User',
        to: 'support@example.test',
        subject: `Issue ${id}`,
        body: `Body ${id}`,
        htmlBody: null,
        preview: null,
        ...overrides,
    };
}

function makeThread() {
    return {
        seed: { id: 101 },
        seedIds: [101, 102],
        truncated: false,
        emails: [
            makeEmail(1, {
                receivedAt: '2026-09-04T09:00:00.000Z',
                subject: 'Old order history',
                body: 'Earlier history with order number ABC-1234567890.',
            }),
            makeEmail(2, {
                receivedAt: '2026-09-04T09:30:00.000Z',
                subject: 'Older reply',
                direction: 'outgoing',
                body: 'Support replied earlier.',
            }),
            makeEmail(3, {
                receivedAt: '2026-09-04T09:45:00.000Z',
                subject: 'Latest history',
                body: 'The latest history mentions user@example.test and https://private.example.test/order/12345678.',
            }),
            makeEmail(99, {
                receivedAt: '2026-09-04T10:15:00.000Z',
                subject: 'Unrelated current mail',
                body: 'This mail is in the window but is not in the batch.',
            }),
            makeEmail(101, {
                receivedAt: '2026-09-04T10:05:00.000Z',
                subject: 'Login issue order ABC-1234567890',
                htmlBody: '<p>Please help user@example.test</p><p>Call 13812345678 or see https://private.example.test/a.</p><p>Latest detail.</p><p>From: old@example.test</p><blockquote>Old quoted text must disappear.</blockquote>',
                body: 'body fallback must not be selected when htmlBody exists',
            }),
            makeEmail(102, {
                receivedAt: '2026-09-04T10:06:00.000Z',
                subject: 'Same thread follow-up',
                body: `Second new message. ${'x'.repeat(1300)}\nshort detail`,
            }),
            makeEmail(103, {
                receivedAt: '2026-09-04T11:00:00.000Z',
                subject: 'Future message',
                body: 'This must not be history or a batch message.',
            }),
        ],
    };
}

test('getEmailThreadsForSeeds expands account-scoped connected components in bounded rounds', async () => {
    const originalFindAll = Email.findAll;
    const calls = [];
    const seed = makeEmail(1, { messageId: '<root@example.test>' });
    const secondSeed = makeEmail(10, { messageId: '<other@example.test>' });
    const firstReply = makeEmail(2, {
        replyTo: 1,
        messageId: '<reply@example.test>',
        rfcInReplyTo: '<root@example.test>',
    });
    const secondReply = makeEmail(3, {
        messageId: '<deep@example.test>',
        rfcInReplyTo: '<reply@example.test>',
        rfcReferences: '<root@example.test> <reply@example.test>',
    });

    Email.findAll = async query => {
        calls.push(query);
        if (calls.length === 1) return [seed, secondSeed];
        if (calls.length === 2) return [firstReply];
        return [secondReply];
    };

    try {
        const result = await loadEmailThreadsForSeeds([1, 10], { accountId: 7 });

        assert.equal(calls.length, 3);
        assert.deepEqual(result.threads.map(thread => thread.seedIds), [[1], [10]]);
        assert.deepEqual(result.bySeed.get(1).emails.map(email => email.id), [1, 2, 3]);
        assert.equal(result.bySeed.get(10).emails.length, 1);
        assert.equal(calls[0].where.accountId, 7);
        assert.deepEqual(calls[0].include[0].where, { removedAt: null });
        const referenceTerms = calls[1].where[Op.or]
            .filter(condition => condition.rfcReferences)
            .map(condition => condition.rfcReferences[Op.iLike]);
        assert.ok(referenceTerms.length <= 20);
        const allReferenceTerms = calls
            .flatMap(call => call.where[Op.or] || [])
            .filter(condition => condition.rfcReferences)
            .map(condition => condition.rfcReferences[Op.iLike]);
        assert.ok(allReferenceTerms.length <= 20);
        assert.equal(calls[1].where.accountId[Op.in].length, 1);
        assert.equal(calls[2].where.accountId[Op.in].length, 1);
    } finally {
        Email.findAll = originalFindAll;
    }
});

test('reference ILIKE budget does not block exact message-id expansion in the second round', async () => {
    const originalFindAll = Email.findAll;
    const calls = [];
    const seed = makeEmail(1, {
        messageId: '<root@example.test>',
        rfcReferences: Array.from({ length: 21 }, (_, index) => `<seed-ref-${index}@example.test>`).join(' '),
    });
    const firstReply = makeEmail(2, {
        replyTo: 1,
        messageId: '<reply@example.test>',
        rfcInReplyTo: '<root@example.test>',
    });
    const secondReply = makeEmail(3, {
        replyTo: 2,
        messageId: '<deep@example.test>',
        rfcInReplyTo: '<reply@example.test>',
    });

    Email.findAll = async query => {
        calls.push(query);
        if (calls.length === 1) return [seed];
        if (calls.length === 2) return [firstReply];
        return [secondReply];
    };

    try {
        const result = await loadEmailThreadsForSeeds([1], { accountId: 7 });

        assert.equal(calls.length, 3);
        assert.deepEqual(result.threads[0].emails.map(email => email.id), [1, 2, 3]);
        const likeTerms = calls
            .flatMap(call => call.where[Op.or] || [])
            .filter(condition => condition.rfcReferences)
            .map(condition => condition.rfcReferences[Op.iLike]);
        assert.equal(likeTerms.length, 20);
        const secondRoundExactTerms = calls[2].where[Op.or]
            .filter(condition => condition.rfcInReplyTo)
            .flatMap(condition => condition.rfcInReplyTo[Op.in]);
        assert.deepEqual(secondRoundExactTerms, ['<reply@example.test>']);
    } finally {
        Email.findAll = originalFindAll;
    }
});

test('16, 100, and 981 independent seeds stay within fixed thread query bound', async () => {
    const originalFindAll = Email.findAll;
    try {
        for (const count of [16, 100, 981]) {
            const seeds = Array.from({ length: count }, (_, index) => makeEmail(index + 1));
            let queryCount = 0;
            Email.findAll = async () => {
                queryCount += 1;
                return queryCount === 1 ? seeds : [];
            };

            const result = await loadEmailThreadsForSeeds(seeds.map(email => email.id), {
                accountId: 7,
                maxTotalEmails: count + 100,
            });
            assert.ok(queryCount <= 3, `${count} seeds used ${queryCount} queries`);
            assert.equal(result.threads.length, count);
            assert.equal(result.queryCount, queryCount);
        }
    } finally {
        Email.findAll = originalFindAll;
    }
});

test('large seed batches cap every expansion Op.in list while preserving the complete seed query', async () => {
    const originalFindAll = Email.findAll;
    const seeds = Array.from({ length: 981 }, (_, index) => makeEmail(index + 1));
    const firstExpansion = makeEmail(2000, {
        replyTo: 1,
        messageId: '<first-expansion@example.test>',
        rfcInReplyTo: '<message-1@example.test>',
    });
    const calls = [];
    Email.findAll = async query => {
        calls.push(query);
        if (calls.length === 1) return seeds;
        return calls.length === 2 ? [firstExpansion] : [];
    };

    try {
        await loadEmailThreadsForSeeds(seeds.map(email => email.id), { accountId: 7 });

        assert.equal(calls.length, 3);
        assert.equal(calls[0].where.id[Op.in].length, seeds.length);
        for (const query of calls.slice(1)) {
            const conditions = query.where[Op.or] || [];
            let inCount = 0;
            for (const condition of conditions) {
                const [field, predicate] = Object.entries(condition)[0] || [];
                if (predicate?.[Op.in]) {
                    inCount += 1;
                    assert.ok(
                        predicate[Op.in].length <= emailThreadInternal.MAX_THREAD_REPLY_TARGET_TERMS,
                        `${field} Op.in used ${predicate[Op.in].length} terms`,
                    );
                }
            }
            assert.ok(inCount >= 3);
        }
    } finally {
        Email.findAll = originalFindAll;
    }
});

test('same-time batch events use parent event ids for opaque ordering', () => {
    const firstEmail = makeEmail(1);
    const secondEmail = makeEmail(2);
    const records = analysisInputInternal.buildStableEmailOrder(
        [{ emails: [firstEmail, secondEmail] }],
        new Set([1, 2]),
        [
            { id: 20, emailId: 1, occurredAt: '2026-09-04T10:00:00.000Z' },
            { id: 10, emailId: 2, occurredAt: '2026-09-04T10:00:00.000Z' },
        ],
    );

    assert.deepEqual(records.map(record => record.emailId), [2, 1]);
    assert.deepEqual(records.map(record => record.opaqueId), ['m0001', 'm0002']);
});

test('input hash excludes runtime query diagnostics when provider input is unchanged', async () => {
    const seed = makeEmail(1, { receivedAt: '2026-09-04T10:05:00.000Z' });
    const base = {
        job: { id: 50 },
        batch: {
            id: 60,
            accountId: 7,
            windowStartedAt: '2026-09-04T10:00:00.000Z',
            events: [{ id: 1, emailId: 1, occurredAt: seed.receivedAt }],
        },
        models: {},
    };
    const fast = await buildAnalysisInput({
        ...base,
        threadLoader: async () => ({
            threads: [{ seed, seedIds: [1], emails: [seed] }],
            queryCount: 1,
            queryDurationMs: 2,
            queryBudgetExceeded: false,
        }),
    });
    const slow = await buildAnalysisInput({
        ...base,
        threadLoader: async () => ({
            threads: [{ seed, seedIds: [1], emails: [seed] }],
            queryCount: 3,
            queryDurationMs: 5001,
            queryBudgetExceeded: true,
        }),
    });

    assert.deepEqual(slow.messages, fast.messages);
    assert.notEqual(slow.metadata.queryBudgetExceeded, fast.metadata.queryBudgetExceeded);
    assert.equal(slow.inputHash, fast.inputHash);
});

test('cache-only reader performs one exact-key query and excludes expired or invalid rows', async () => {
    const now = new Date('2026-09-04T12:00:00.000Z');
    const activeKey = buildThreadSummaryCacheKey('active-hash');
    const expiredKey = buildThreadSummaryCacheKey('expired-hash');
    const calls = [];
    const cacheModel = {
        async findAll(query) {
            calls.push(query);
            return [
                {
                    cacheKey: activeKey,
                    summaryVersion: 'v2',
                    expiresAt: new Date('2026-09-05T00:00:00.000Z'),
                    summaryJson: JSON.stringify({
                        overviewZh: '缓存摘要',
                        previousActions: ['已联系 user@example.test'],
                        pendingItems: ['等待 https://example.test/next'],
                    }),
                },
                {
                    cacheKey: expiredKey,
                    summaryVersion: 'v2',
                    expiresAt: new Date('2026-09-03T00:00:00.000Z'),
                    summaryJson: JSON.stringify({ overviewZh: '过期摘要' }),
                },
            ];
        },
    };

    const result = await readThreadSummaryCaches([activeKey, expiredKey], { cacheModel, now });

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].where.cacheKey[Op.in], [activeKey, expiredKey]);
    assert.equal(result.size, 1);
    assert.equal(result.get(activeKey).overviewZh, '缓存摘要');
    assert.equal(result.get(activeKey).previousActions[0], '已联系 user@example.test');
    assert.equal(result.get(activeKey).pendingItems[0], '等待 https://example.test/next');
});

test('buildAnalysisInput uses cache-only history and keeps each same-thread new mail independent', async () => {
    const thread = makeThread();
    const history = thread.emails.filter(email => [1, 2, 3].includes(email.id));
    const expectedKey = buildThreadSummaryCacheKey(buildThreadHash(buildThreadItems(history)));
    const cacheCalls = [];
    const events = [
        { emailId: 102, occurredAt: '2026-09-04T10:06:00.000Z' },
        { emailId: 101, occurredAt: '2026-09-04T10:05:00.000Z' },
    ];

    const result = await buildAnalysisInput({
        job: { id: 50 },
        batch: {
            id: 60,
            accountId: 7,
            windowStartedAt: '2026-09-04T10:00:00.000Z',
            events,
        },
        models: {},
        now: new Date('2026-09-04T12:00:00.000Z'),
        threadLoader: async () => ({ threads: [thread], queryCount: 1 }),
        cacheReader: async keys => {
            cacheCalls.push(keys);
            return new Map([[keys[0], {
                overviewZh: '同类历史，联系人 user@example.test',
                previousActions: ['客服已回复'],
                pendingItems: ['等待访问 https://example.test'],
            }]]);
        },
    });

    assert.deepEqual(cacheCalls, [[expectedKey]]);
    assert.equal(result.messages.length, 2);
    assert.deepEqual(result.messages.map(message => message.opaqueId), ['m0001', 'm0002']);
    assert.match(result.messages[0].subject, /Login issue .*\[标识\]/);
    assert.equal(result.messages[0].threadId, result.messages[1].threadId);
    assert.equal(result.messages[0].historyContext.overviewZh, '同类历史，联系人 [邮箱]');
    assert.deepEqual(result.messages[0].historyContext.previousActions, ['客服已回复']);
    assert.deepEqual(result.messages[0].historyContext.pendingItems, ['等待访问 [链接]']);
    assert.equal(result.threads[0].historySource, 'cache_hit');
    assert.equal(result.metadata.historyEmailCount, 3);
    assert.equal(result.metadata.historyCacheHits, 1);
    assert.equal(result.metadata.emailCount, 2);
    assert.equal(result.metadata.threadCount, 1);
    assert.equal(result.messages.some(message => message.subject.includes('Unrelated')), false);
    assert.equal(result.messages.some(message => message.subject.includes('Future')), false);
    assert.doesNotMatch(result.messages[0].visibleText, /user@example\.test|private\.example\.test|13812345678|1234567890/);
    assert.match(result.messages[0].visibleText, /\[邮箱\]/);
    assert.match(result.messages[0].visibleText, /\[电话\]/);
    assert.equal(result.messages[1].truncation.body, true);
    assert.ok(result.inputHash);

    const reordered = await buildAnalysisInput({
        job: { id: 50 },
        batch: {
            id: 60,
            accountId: 7,
            windowStartedAt: '2026-09-04T10:00:00.000Z',
            events: [...events].reverse(),
        },
        models: {},
        now: new Date('2026-09-04T12:00:00.000Z'),
        threadLoader: async () => ({ threads: [thread], queryCount: 1 }),
        cacheReader: async keys => new Map([[keys[0], {
            overviewZh: '同类历史，联系人 user@example.test',
            previousActions: ['客服已回复'],
            pendingItems: ['等待访问 https://example.test'],
        }]]),
    });
    assert.equal(reordered.inputHash, result.inputHash);
});

test('cache miss and expired cache fall back to only two recent historical excerpts without generation', async () => {
    const thread = makeThread();
    let cacheReadCount = 0;
    const result = await buildAnalysisInput({
        job: { id: 50 },
        batch: {
            id: 60,
            accountId: 7,
            windowStartedAt: '2026-09-04T10:00:00.000Z',
            events: [{ emailId: 101, occurredAt: '2026-09-04T10:05:00.000Z' }],
        },
        models: {},
        threadLoader: async () => ({ threads: [{ ...thread, seedIds: [101] }], queryCount: 1 }),
        cacheReader: async () => {
            cacheReadCount += 1;
            return new Map();
        },
    });

    assert.equal(cacheReadCount, 1);
    assert.equal(result.threads[0].historySource, 'recent_excerpt');
    assert.equal(result.threads[0].historyContext.excerpts.length, 2);
    assert.equal(result.threads[0].historyContext.excerpts[0].subject, 'Older reply');
    assert.equal(result.threads[0].historyContext.excerpts[1].subject, 'Latest history');
    assert.equal(result.threads[0].historyContextTruncated, true);
    assert.equal(result.messages[0].historyContext, result.threads[0].historyContext);
});

test('query budget exhaustion degrades to bounded history excerpts without generating or failing the job', async () => {
    const thread = makeThread();
    let cacheReadCount = 0;
    const result = await buildAnalysisInput({
        job: { id: 50 },
        batch: {
            id: 60,
            accountId: 7,
            windowStartedAt: '2026-09-04T10:00:00.000Z',
            events: [{ emailId: 101, occurredAt: '2026-09-04T10:05:00.000Z' }],
        },
        models: {},
        threadLoader: async () => ({
            threads: [{ ...thread, seedIds: [101] }],
            queryCount: 3,
            queryDurationMs: 5001,
            queryBudgetExceeded: true,
        }),
        cacheReader: async () => {
            cacheReadCount += 1;
            return new Map();
        },
    });

    assert.equal(cacheReadCount, 0);
    assert.equal(result.threads[0].historySource, 'recent_excerpt');
    assert.equal(result.threads[0].historyContext.excerpts.length, 2);
    assert.equal(result.metadata.queryBudgetExceeded, true);
    assert.equal(result.metadata.historyBudgetExceeded, false);
});

test('global history truncation disables cache context and keeps a large batch provider-safe', async () => {
    const threads = [];
    let nextId = 10000;
    for (let index = 0; index < 981; index += 1) {
        const seed = makeEmail(nextId++, {
            receivedAt: '2026-09-04T10:05:00.000Z',
            subject: `Current ${index}`,
        });
        const history = Array.from({ length: 3 }, (_, historyIndex) => makeEmail(nextId++, {
            receivedAt: `2026-09-03T${String(8 + historyIndex).padStart(2, '0')}:00:00.000Z`,
            subject: `History ${index}-${historyIndex}`,
        }));
        threads.push({ seed, seedIds: [seed.id], emails: [seed, ...history] });
    }

    let cacheReadCount = 0;
    const result = await buildAnalysisInput({
        job: { id: 50 },
        batch: {
            id: 60,
            accountId: 7,
            windowStartedAt: '2026-09-04T10:00:00.000Z',
            events: threads.map(thread => ({
                id: thread.seed.id,
                emailId: thread.seed.id,
                occurredAt: thread.seed.receivedAt,
            })),
        },
        models: {},
        threadLoader: async () => ({
            threads,
            truncated: true,
            queryCount: 3,
        }),
        cacheReader: async () => {
            cacheReadCount += 1;
            return new Map();
        },
    });

    assert.equal(cacheReadCount, 0);
    assert.equal(result.messages.length, 981);
    assert.equal(result.metadata.historyEmailCount, 981 * 3);
    assert.equal(result.metadata.historyBudgetExceeded, true);
    assert.equal(result.metadata.historyLoadTruncated, true);
    assert.equal(result.messages.every(message => message.historyContext === null), true);
});

test('stable worker signature loads batch events when the association is not preloaded', async () => {
    const eventCalls = [];
    const emailCalls = [];
    const email = makeEmail(401, {
        receivedAt: '2026-09-04T10:05:00.000Z',
        subject: 'Unpreloaded event',
    });
    const models = {
        BotNotificationEvent: {
            async findAll(query) {
                eventCalls.push(query);
                return [{ emailId: 401, occurredAt: '2026-09-04T10:05:00.000Z' }];
            },
        },
        Email: {
            async findAll(query) {
                emailCalls.push(query);
                return emailCalls.length === 1 ? [email] : [];
            },
        },
    };

    const result = await buildAnalysisInput({
        job: { id: 701, batchId: 702 },
        batch: {
            id: 702,
            accountId: 7,
            emailIds: [401],
            windowStartedAt: '2026-09-04T10:00:00.000Z',
        },
        models,
    });

    assert.equal(eventCalls.length, 1);
    assert.deepEqual(eventCalls[0].where, { batchId: 702 });
    assert.equal(emailCalls.length, 2);
    assert.deepEqual(result.messages.map(message => message.opaqueId), ['m0001']);
    assert.equal(result.messages[0].historyContext, null);
    assert.ok(result.inputHash);
});

test('redaction covers email, URL, telephone and long order/account identifiers', () => {
    const text = redactSensitiveText(
        'mail user@example.test, URL https://example.test/a, phone 13812345678, order ABC-1234567890 and account 1234567890123456',
        1000,
    );
    assert.doesNotMatch(text, /user@example\.test|https:\/\/example\.test|13812345678|1234567890123456|1234567890/);
    assert.match(text, /\[邮箱\]/);
    assert.match(text, /\[链接\]/);
    assert.match(text, /\[电话\]/);
    assert.match(text, /\[(?:标识|长标识)\]/);
});
