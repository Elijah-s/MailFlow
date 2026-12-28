'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const {
    runDataRetentionCleanup,
    DEFAULT_TRANSLATION_JOB_RETENTION_DAYS,
    resolveTranslationJobRetentionDays,
} = require('../services/dataRetention');
const { parseCliArgs } = require('../scripts/cleanup-data-retention');

const ROOT = path.resolve(__dirname, '../..');
const SERVER_INDEX = path.join(ROOT, 'server/index.js');

test('dataRetention enforces 35-day default & lookback+1 floor, advisory lock contention/loss, PG atomic CTE, target validation, and dryRun', async () => {
    // 1. Default 35 days & floor >= lookback + 1
    assert.equal(DEFAULT_TRANSLATION_JOB_RETENTION_DAYS, 35);
    assert.equal(resolveTranslationJobRetentionDays(undefined, {}), 35);
    assert.equal(resolveTranslationJobRetentionDays(7, {}), 31); // lookback=30 -> floor 31
    assert.equal(resolveTranslationJobRetentionDays(35, { TRANSLATION_PRELOADER_LOOKBACK_DAYS: '45' }), 46);

    // 2. Reject unknown target names
    await assert.rejects(
        () => runDataRetentionCleanup({ targets: ['translationJob_typo'] }),
        /Unknown retention target/,
    );

    // 3. Dedicated PostgreSQL advisory lock contention skips cleanly
    const busyConn = new EventEmitter();
    busyConn.query = async () => ({ rows: [{ acquired: false }] });
    const busySequelize = {
        getDialect: () => 'postgres',
        connectionManager: {
            getConnection: async () => busyConn,
            releaseConnection: async () => {},
            destroyConnection: async () => {},
        },
        query: async () => assert.fail('must not run delete SQL when lock is held'),
    };
    const skipped = await runDataRetentionCleanup({
        sequelize: busySequelize,
        models: { ThreadSummaryCache: { getTableName: () => 'ThreadSummaryCaches' } },
        targets: ['threadSummaryCaches'],
    });
    assert.equal(skipped.skippedDueToLock, true);
    assert.equal(skipped.totalDeleted, 0);
    assert.deepEqual(skipped.errors, []);

    // 4. Cache-only mid-run lock loss aborts immediately before batch 2
    const lockConn = new EventEmitter();
    lockConn.query = async (sql) => {
        if (/pg_try_advisory_lock/.test(sql)) return { rows: [{ acquired: true }] };
        if (/pg_advisory_unlock/.test(sql)) return { rows: [{ unlocked: true }] };
        return { rows: [] };
    };
    const executedSql = [];
    let batchCalls = 0;
    const lossSequelize = {
        getDialect: () => 'postgres',
        connectionManager: {
            getConnection: async () => lockConn,
            releaseConnection: async () => {},
            destroyConnection: async () => {},
        },
        query: async (sql) => {
            executedSql.push(sql);
            batchCalls += 1;
            if (batchCalls === 1) {
                lockConn.emit('error', new Error('lock socket reset'));
                return [{ deletedCount: 2 }];
            }
            assert.fail('must not execute batch 2 after advisory lock is lost');
        },
    };
    const lostResult = await runDataRetentionCleanup({
        sequelize: lossSequelize,
        models: { ThreadSummaryCache: { findAll: async () => [{ id: 1 }, { id: 2 }], destroy: async () => { await lossSequelize.query('cache only'); return 2; } } },
        targets: ['threadSummaryCaches'],
        batchSize: 2,
        maxBatches: 5,
    });
    assert.equal(batchCalls, 1);
    assert.equal(lostResult.threadSummaryCaches, 2, 'committed batch 1 deletions must be accurately reported even after lock loss');
    assert.equal(lostResult.totalDeleted, 2);
    assert.equal(lostResult.errors.length, 1);
    assert.match(lostResult.errors[0].message, /lock socket reset/);
    assert.deepEqual(executedSql, ['cache only']);
    await assert.rejects(runDataRetentionCleanup({ targets: ['translationJobs'] }), /Unknown retention target/);

    // 4b. Advisory lock release failure is recorded in summary.errors so CLI exits non-zero
    const releaseFailConn = new EventEmitter();
    releaseFailConn.query = async (sql) => {
        if (/pg_try_advisory_lock/.test(sql)) return { rows: [{ acquired: true }] };
        if (/pg_advisory_unlock/.test(sql)) return { rows: [{ unlocked: false }] };
        return { rows: [] };
    };
    const releaseFailSeq = {
        getDialect: () => 'postgres',
        connectionManager: {
            getConnection: async () => releaseFailConn,
            releaseConnection: async () => {},
            destroyConnection: async () => {},
        },
        query: async (sql) => {
            if (/DELETE FROM/.test(sql)) return [{ deletedCount: 1 }];
            return [];
        },
    };
    const releaseFailRes = await runDataRetentionCleanup({
        sequelize: releaseFailSeq,
        models: { ThreadSummaryCache: { findAll: async () => [{ id: 1 }], destroy: async () => 1 } },
        targets: ['threadSummaryCaches'],
        batchSize: 5,
        maxBatches: 1,
    });
    assert.equal(releaseFailRes.threadSummaryCaches, 1);
    assert.equal(releaseFailRes.errors.length, 1);
    assert.equal(releaseFailRes.errors[0].target, 'advisoryLock');
    assert.match(releaseFailRes.errors[0].message, /not held by its dedicated connection/);

    // 5. dryRun counts without deleting or acquiring exclusive lock
    let dryCountQueries = 0;
    const drySequelize = {
        getDialect: () => 'postgres',
        connectionManager: {
            getConnection: async () => assert.fail('dryRun must not acquire exclusive lock'),
        },
        query: async (sql) => {
            dryCountQueries += 1;
            assert.match(sql, /SELECT COUNT\(\*\)::int AS "count"/);
            return [{ count: 123 }];
        },
    };
    const drySummary = await runDataRetentionCleanup({
        sequelize: drySequelize,
        models: { ThreadSummaryCache: { count: async () => { dryCountQueries++; return 123; } } },
        targets: ['threadSummaryCaches'],
        dryRun: true,
    });
    assert.equal(dryCountQueries, 1);
    assert.equal(drySummary.dryRun, true);
    assert.equal(drySummary.threadSummaryCaches, 123);
    assert.equal(drySummary.hasMore, true);
});

test('cleanup-data-retention.js CLI parser and server/index.js Asia/Shanghai cron timezone contracts', () => {
    assert.equal(parseCliArgs([]).dryRun, true);
    assert.equal(parseCliArgs(['--dry-run', '--target=threadSummaryCaches']).dryRun, true);
    assert.throws(() => parseCliArgs(['--apply']), /--apply requires an explicit --target/);
    assert.throws(() => parseCliArgs(['--dry-run', '--apply', '--target=threadSummaryCaches']), /mutually exclusive/);
    assert.throws(() => parseCliArgs(['--apply', '--target=badTable']), /Unknown target/);
    assert.throws(() => parseCliArgs(['--unknown-flag']), /Unknown argument/);

    const parsed = parseCliArgs([
        '--apply',
        '--target=threadSummaryCaches',
        '--batch-size=1000',
        '--max-batches=20',
        '--sleep-ms=50',
    ]);
    assert.equal(parsed.dryRun, false);
    assert.deepEqual(parsed.targets, ['threadSummaryCaches']);
    assert.equal(parsed.batchSize, 1000);
    assert.equal(parsed.maxBatches, 20);
    assert.equal(parsed.sleepMs, 50);

    const indexSrc = fs.readFileSync(SERVER_INDEX, 'utf8');
    assert.match(indexSrc, /cron\.schedule\('0 3 \* \* \*',[\s\S]*?\{\s*timezone:\s*'Asia\/Shanghai'\s*\}\)/);
    assert.match(indexSrc, /cron\.schedule\('30 3 \* \* \*',[\s\S]*?\{\s*timezone:\s*'Asia\/Shanghai'\s*\}\)/);
});
