const test = require('node:test');
const assert = require('node:assert/strict');

const {
    processSingleEmail,
    processAllAccounts,
    enqueueSingleEmail,
    getCandidateEmails,
    isThreadSummaryPreloadDirection,
    isThreadSummaryPreloadFolder,
    loadConfig,
    _internal,
} = require('../services/threadSummaryPreloader');
const { Op } = require('sequelize');

const THREAD = {
    seed: { id: 10 },
    emails: [
        {
            id: 10,
            direction: 'incoming',
            receivedAt: '2026-06-04T01:00:00.000Z',
            from: 'user@example.com',
            to: 'support@example.com',
            subject: 'Refund',
            body: 'I want a refund.',
        },
        {
            id: 11,
            direction: 'outgoing',
            receivedAt: '2026-06-04T01:10:00.000Z',
            from: 'support@example.com',
            to: 'user@example.com',
            subject: 'Re: Refund',
            body: 'We explained the refund policy.',
        },
    ],
};

function makeCacheModel(row = null) {
    const calls = { findOne: [] };
    return {
        calls,
        model: {
            async findOne(query) {
                calls.findOne.push(query);
                return row;
            },
        },
    };
}

const quietLogger = {
    log() {},
    error() {},
};

test('thread summary preload scope only accepts incoming inbox seeds', () => {
    assert.equal(isThreadSummaryPreloadDirection('incoming'), true);
    assert.equal(isThreadSummaryPreloadDirection('outgoing'), false);
    assert.equal(isThreadSummaryPreloadDirection('draft'), false);
    assert.equal(isThreadSummaryPreloadFolder('INBOX'), true);
    assert.equal(isThreadSummaryPreloadFolder('收件箱'), true);
    assert.equal(isThreadSummaryPreloadFolder('Sent Mail'), false);
    assert.equal(isThreadSummaryPreloadFolder('已发送'), false);
    assert.equal(isThreadSummaryPreloadFolder('Spam'), false);
    assert.equal(isThreadSummaryPreloadFolder('Junk'), false);
    assert.equal(isThreadSummaryPreloadFolder('垃圾箱'), false);
    assert.equal(isThreadSummaryPreloadFolder('Trash'), false);
    assert.equal(isThreadSummaryPreloadFolder('Deleted Messages'), false);
    assert.equal(isThreadSummaryPreloadFolder('Archive'), false);
});

test('getCandidateEmails queries only incoming inbox-like folders', async () => {
    let capturedQuery = null;
    const rows = await getCandidateEmails(42, {
        config: {
            enabled: true,
            maxPerRun: 10,
            delayMs: 0,
            lookbackDays: 30,
            candidateLimit: 123,
            maxEstimatedTokensPerRun: 40000,
            realtimeMaxQueue: 50,
        },
        emailModel: {
            async findAll(query) {
                capturedQuery = query;
                return [];
            },
        },
    });

    assert.deepEqual(rows, []);
    assert.equal(capturedQuery.where.accountId, 42);
    assert.equal(capturedQuery.where.direction, 'incoming');
    assert.equal(capturedQuery.limit, 123);
    assert.deepEqual(
        capturedQuery.where.folder[Op.or].map(condition => condition[Op.iLike]),
        ['%inbox%', '%收件箱%']
    );
});

const ENABLED_CONFIG = {
    enabled: true,
    maxPerRun: 10,
    delayMs: 0,
    lookbackDays: 30,
    candidateLimit: 100,
    maxEstimatedTokensPerRun: 40000,
    realtimeMaxQueue: 50,
};

test('thread summary preloader defaults to enabled with 30-day window and disables via env', () => {
    const prev = process.env.THREAD_SUMMARY_PRELOADER_ENABLED;
    try {
        delete process.env.THREAD_SUMMARY_PRELOADER_ENABLED;
        const config = loadConfig();
        assert.equal(config.lookbackDays, 30);
        assert.equal(config.enabled, true);

        process.env.THREAD_SUMMARY_PRELOADER_ENABLED = 'false';
        assert.equal(loadConfig().enabled, false);
    } finally {
        if (prev === undefined) delete process.env.THREAD_SUMMARY_PRELOADER_ENABLED;
        else process.env.THREAD_SUMMARY_PRELOADER_ENABLED = prev;
    }
});

test('processSingleEmail skips when background preloader is explicitly disabled', async () => {
    const result = await processSingleEmail(
        { id: 10, direction: 'incoming', folder: 'INBOX' },
        { logger: quietLogger, config: { ...ENABLED_CONFIG, enabled: false } }
    );
    assert.equal(result.skipped, true);
    assert.equal(result.reason, 'disabled');
});

test('processSingleEmail rejects non-inbox preload seeds before loading thread', async () => {
    let loaded = false;
    const outgoing = await processSingleEmail(
        { id: 10, direction: 'outgoing', folder: 'Sent Mail' },
        {
            config: ENABLED_CONFIG,
            logger: quietLogger,
            threadLoader: async () => {
                loaded = true;
            },
        }
    );

    assert.equal(outgoing.skipped, true);
    assert.equal(outgoing.reason, 'direction_out_of_scope');
    assert.equal(loaded, false);

    const spam = await processSingleEmail(
        { id: 11, direction: 'incoming', folder: 'Spam' },
        {
            config: ENABLED_CONFIG,
            logger: quietLogger,
            threadLoader: async () => {
                loaded = true;
            },
        }
    );

    assert.equal(spam.skipped, true);
    assert.equal(spam.reason, 'folder_out_of_scope');
    assert.equal(loaded, false);
});

test('processSingleEmail skips single-email threads without generating', async () => {
    let generated = false;
    const result = await processSingleEmail(
        { id: 10, direction: 'incoming', folder: 'INBOX' },
        {
            config: ENABLED_CONFIG,
            logger: quietLogger,
            cacheModel: makeCacheModel(null).model,
            threadLoader: async () => ({ seed: { id: 10 }, emails: [THREAD.emails[0]] }),
            summaryGetter: async () => {
                generated = true;
            },
        }
    );

    assert.equal(result.skipped, true);
    assert.equal(result.reason, 'single_email_thread');
    assert.equal(generated, false);
});

test('processSingleEmail skips active cache without calling summary model', async () => {
    const { model, calls } = makeCacheModel({
        cacheKey: 'existing',
        expiresAt: new Date(Date.now() + 60_000),
    });
    let generated = false;

    const result = await processSingleEmail(
        { id: 10, direction: 'incoming', folder: 'INBOX' },
        {
            config: ENABLED_CONFIG,
            logger: quietLogger,
            cacheModel: model,
            threadLoader: async () => THREAD,
            summaryGetter: async () => {
                generated = true;
            },
        }
    );

    assert.equal(result.skipped, true);
    assert.equal(result.reason, 'cache_hit');
    assert.equal(generated, false);
    assert.equal(calls.findOne.length, 1);
});

test('processSingleEmail generates missing multi-email thread summary', async () => {
    const { model } = makeCacheModel(null);
    let generatedEmailId = null;
    let generatedThread = null;

    const result = await processSingleEmail(
        { id: 10, direction: 'incoming', folder: 'INBOX' },
        {
            config: ENABLED_CONFIG,
            logger: quietLogger,
            cacheModel: model,
            threadLoader: async () => THREAD,
            summaryGetter: async (emailId, options) => {
                generatedEmailId = emailId;
                generatedThread = await options.threadLoader();
                return { cached: false };
            },
        }
    );

    assert.equal(result.skipped, false);
    assert.equal(result.generated, true);
    assert.equal(generatedEmailId, 10);
    assert.equal(result.count, 2);
    assert.equal(generatedThread.emails.some(email => email.direction === 'outgoing'), true);
});

test('processAllAccounts dedupes same thread and honors maxPerRun', async () => {
    const { model } = makeCacheModel(null);
    let generated = 0;
    const result = await processAllAccounts({
        logger: quietLogger,
        cacheModel: model,
        config: {
            enabled: true,
            maxPerRun: 1,
            delayMs: 0,
            lookbackDays: 30,
            candidateLimit: 10,
            maxEstimatedTokensPerRun: 40000,
        },
        accountModel: {
            async findAll() {
                return [{ id: 1 }];
            },
        },
        candidateLoader: async () => [
            { id: 10, direction: 'incoming', folder: 'INBOX' },
            { id: 11, direction: 'outgoing', folder: 'Sent Mail' },
        ],
        threadLoader: async () => THREAD,
        summaryGetter: async () => {
            generated += 1;
            return { cached: false };
        },
    });

    assert.equal(result.generated, 1);
    assert.equal(generated, 1);
});

test('processAllAccounts stops when estimated token budget is reached', async () => {
    const { model } = makeCacheModel(null);
    let generated = 0;

    const result = await processAllAccounts({
        logger: quietLogger,
        cacheModel: model,
        config: {
            enabled: true,
            maxPerRun: 10,
            delayMs: 0,
            lookbackDays: 30,
            candidateLimit: 10,
            maxEstimatedTokensPerRun: 1,
        },
        accountModel: {
            async findAll() {
                return [{ id: 1 }];
            },
        },
        candidateLoader: async () => [
            { id: 10, direction: 'incoming', folder: 'INBOX' },
            { id: 12, direction: 'incoming', folder: 'INBOX' },
        ],
        threadLoader: async id => ({
            seed: { id },
            emails: THREAD.emails.map(email => ({ ...email, id: email.id + id })),
        }),
        summaryGetter: async () => {
            generated += 1;
            return { cached: false };
        },
    });

    assert.equal(result.generated, 0);
    assert.equal(result.skipped, 1);
    assert.equal(generated, 0);
});

test('enqueueSingleEmail bounds realtime preload queue during bulk sync', () => {
    _internal.realtimeQueue.clear();

    const config = {
        enabled: true,
        maxPerRun: 10,
        delayMs: 0,
        lookbackDays: 30,
        candidateLimit: 10,
        maxEstimatedTokensPerRun: 40000,
        realtimeMaxQueue: 2,
    };

    const first = enqueueSingleEmail(
        { id: 101, direction: 'incoming', folder: 'INBOX' },
        { config, autoDrain: false, logger: quietLogger }
    );
    const second = enqueueSingleEmail(
        { id: 102, direction: 'incoming', folder: 'INBOX' },
        { config, autoDrain: false, logger: quietLogger }
    );
    const third = enqueueSingleEmail(
        { id: 103, direction: 'incoming', folder: 'INBOX' },
        { config, autoDrain: false, logger: quietLogger }
    );

    assert.equal(first.queued, true);
    assert.equal(second.queued, true);
    assert.equal(third.queued, false);
    assert.equal(third.reason, 'queue_full');

    _internal.realtimeQueue.clear();
});

test('enqueueSingleEmail rejects sent and spam seeds', () => {
    _internal.realtimeQueue.clear();

    const config = {
        enabled: true,
        maxPerRun: 10,
        delayMs: 0,
        lookbackDays: 30,
        candidateLimit: 10,
        maxEstimatedTokensPerRun: 40000,
        realtimeMaxQueue: 2,
    };

    const outgoing = enqueueSingleEmail(
        { id: 201, direction: 'outgoing', folder: 'Sent Mail' },
        { config, autoDrain: false, logger: quietLogger }
    );
    const spam = enqueueSingleEmail(
        { id: 202, direction: 'incoming', folder: 'Spam' },
        { config, autoDrain: false, logger: quietLogger }
    );

    assert.equal(outgoing.queued, false);
    assert.equal(outgoing.reason, 'direction_out_of_scope');
    assert.equal(spam.queued, false);
    assert.equal(spam.reason, 'folder_out_of_scope');
    assert.equal(_internal.realtimeQueue.size, 0);
});

test('batch warmup shares the cache query and deduplicates identical threads',async t=>{
    const service=require('../services/emailThreadService');
    const rows=THREAD.emails.map(row=>({...row,accountId:7,folder:'INBOX',direction:'incoming'}));
    const thread={seed:rows[0],emails:rows};
    const bulk=t.mock.method(service,'getEmailThreadsForSeeds',async()=>({seedEmails:rows,bySeed:new Map(rows.map(r=>[r.id,thread])),missingSeedIds:[]}));
    let reads=0,generated=0;
    await processAllAccounts({accountModel:{findAll:async()=>[{id:7}]},candidateLoader:async()=>rows,
        cacheModel:{findAll:async()=>{reads++;return [];}},summaryGetter:async()=>{generated++;return {cached:false};},
        config:{enabled:true,maxPerRun:10,delayMs:0,maxEstimatedTokensPerRun:40000},logger:quietLogger});
    assert.equal(bulk.mock.callCount(),1);assert.equal(reads,1);assert.equal(generated,1);
});
