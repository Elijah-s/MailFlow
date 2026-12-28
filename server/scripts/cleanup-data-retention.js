#!/usr/bin/env node
'use strict';

const path = require('path');
if (!process.env.MAIL_TEST_ROOT) require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const models = require('../models');
const {
    runDataRetentionCleanup,
    TARGET_KEYS,
    DEFAULT_TRANSLATION_JOB_RETENTION_DAYS,
} = require('../services/dataRetention');

function usage() {
    return [
        'Usage:',
        '  node server/scripts/cleanup-data-retention.js [--dry-run] [--target=<list>] [options]',
        '  node server/scripts/cleanup-data-retention.js --apply --target=<list> [options]',
        '',
        'Options:',
        '  --dry-run                             Read-only count of eligible rows (default).',
        '  --apply                               Execute bounded batch deletion (REQUIRES --target).',
        `  --target=<csv>                        Comma-separated targets: ${TARGET_KEYS.join(', ')}.`,
        '  --batch-size=<1-10000>                Rows per batch (default: 2000).',
        '  --max-batches=<1-1000>                Max batches per run (default: 50).',
        '  --sleep-ms=<0-10000>                  Throttle delay between batches in ms (default: 100).',
        `  --translation-retention-days=<days>   Override TranslationJobs retention days (default: ${DEFAULT_TRANSLATION_JOB_RETENTION_DAYS}; floored to preloader lookback + 1).`,
        '  --token-retention-days=<days>         Override TokenUsageLogs retention days (default: 180).',
        '  --help, -h                            Show this help.',
        '',
        'After cleaning a large TranslationJobs backlog, reclaim space online without blocking writes:',
        '  VACUUM (ANALYZE, TRUNCATE FALSE) "TranslationJobs";',
    ].join('\n');
}

function parseIntArg(flagName, raw, { min, max }) {
    if (!/^\d+$/.test(String(raw))) {
        throw new Error(`${flagName} must be an integer between ${min} and ${max}`);
    }
    const value = Number.parseInt(raw, 10);
    if (!Number.isFinite(value) || value < min || value > max) {
        throw new Error(`${flagName} must be an integer between ${min} and ${max}`);
    }
    return value;
}

function parseCliArgs(argv) {
    let sawDryRun = false;
    let sawApply = false;
    let targetRaw = null;
    let batchSize = 2000;
    let maxBatches = 50;
    let sleepMs = 100;
    let translationJobRetentionDays;
    let tokenUsageRetentionDays;

    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--help' || arg === '-h') {
            return { help: true };
        }
        if (arg === '--dry-run') {
            if (sawDryRun) throw new Error('Duplicate --dry-run flag');
            sawDryRun = true;
            continue;
        }
        if (arg === '--apply') {
            if (sawApply) throw new Error('Duplicate --apply flag');
            sawApply = true;
            continue;
        }
        const eqIdx = arg.indexOf('=');
        const flag = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
        const val = eqIdx >= 0 ? arg.slice(eqIdx + 1) : argv[i + 1];
        const advanceNext = eqIdx < 0;

        const consumeValue = () => {
            if (val === undefined || val === '' || (advanceNext && val.startsWith('--'))) {
                throw new Error(`${flag} requires a value`);
            }
            if (advanceNext) i += 1;
            return val;
        };

        switch (flag) {
            case '--target':
                if (targetRaw !== null) throw new Error('Duplicate --target flag');
                targetRaw = consumeValue();
                break;
            case '--batch-size':
                batchSize = parseIntArg('--batch-size', consumeValue(), { min: 1, max: 10000 });
                break;
            case '--max-batches':
                maxBatches = parseIntArg('--max-batches', consumeValue(), { min: 1, max: 1000 });
                break;
            case '--sleep-ms':
                sleepMs = parseIntArg('--sleep-ms', consumeValue(), { min: 0, max: 10000 });
                break;
            case '--translation-retention-days':
                translationJobRetentionDays = parseIntArg('--translation-retention-days', consumeValue(), { min: 1, max: 3650 });
                break;
            case '--token-retention-days':
                tokenUsageRetentionDays = parseIntArg('--token-retention-days', consumeValue(), { min: 1, max: 3650 });
                break;
            default:
                throw new Error(`Unknown argument: ${arg}`);
        }
    }

    if (sawDryRun && sawApply) {
        throw new Error('--dry-run and --apply are mutually exclusive');
    }

    const dryRun = !sawApply;
    let targets = null;
    if (targetRaw !== null) {
        targets = targetRaw
            .split(',')
            .map(s => s.trim())
            .filter(Boolean);
        if (targets.length === 0) {
            throw new Error('--target must name at least one retention target');
        }
        for (const t of targets) {
            if (!TARGET_KEYS.includes(t)) {
                throw new Error(`Unknown target '${t}'. Allowed targets: ${TARGET_KEYS.join(', ')}`);
            }
        }
    } else if (!dryRun) {
        throw new Error('--apply requires an explicit --target=<list> (e.g. --target=threadSummaryCaches)');
    }

    return {
        help: false,
        dryRun,
        targets,
        batchSize,
        maxBatches,
        sleepMs,
        translationJobRetentionDays,
        tokenUsageRetentionDays,
    };
}

async function main() {
    let opts;
    try {
        opts = parseCliArgs(process.argv.slice(2));
    } catch (error) {
        console.error(`[cleanup-data-retention] ERROR: ${error.message}`);
        console.error(usage());
        process.exitCode = 1;
        return;
    }

    if (opts.help) {
        console.log(usage());
        return;
    }

    try {
        await models.sequelize.authenticate();
        const summary = await runDataRetentionCleanup({
            models,
            sequelize: models.sequelize,
            dryRun: opts.dryRun,
            targets: opts.targets,
            batchSize: opts.batchSize,
            maxBatches: opts.maxBatches,
            sleepMs: opts.sleepMs,
            translationJobRetentionDays: opts.translationJobRetentionDays,
            tokenUsageRetentionDays: opts.tokenUsageRetentionDays,
        });

        console.log(JSON.stringify(summary, null, 2));

        if (summary.skippedDueToLock) {
            console.error('[cleanup-data-retention] ERROR: advisory lock is currently held by another cleanup worker');
            process.exitCode = 1;
            return;
        }
        if (summary.errors.length > 0) {
            console.error('[cleanup-data-retention] ERROR: one or more retention targets failed');
            process.exitCode = 1;
            return;
        }

    } catch (error) {
        console.error('[cleanup-data-retention] ERROR:', error?.message || error);
        process.exitCode = 1;
    } finally {
        try {
            await models.sequelize.close();
        } catch {
            // ignore close error on shutdown
        }
    }
}

if (require.main === module) {
    main();
}

module.exports = {
    parseCliArgs,
};
