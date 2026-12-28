#!/usr/bin/env node
if (!process.env.MAIL_TEST_ROOT) require('dotenv').config();

const threadSummaryPreloader = require('../services/threadSummaryPreloader');
const { sequelize } = require('../models');

function parseArgs(argv) {
    const options = {};
    for (const arg of argv) {
        if (!arg.startsWith('--')) continue;
        const [rawKey, rawValue = 'true'] = arg.slice(2).split('=');
        const key = rawKey.replace(/-([a-z])/g, (_, char) => char.toUpperCase());
        options[key] = rawValue;
    }
    return options;
}

function parseIntOption(value, fallback) {
    if (value == null) return fallback;
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) ? parsed : fallback;
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const config = threadSummaryPreloader.loadConfig({
        enabled: true,
        lookbackDays: Math.max(1, parseIntOption(args.lookbackDays, process.env.THREAD_SUMMARY_PRELOADER_LOOKBACK_DAYS || 30)),
        maxPerRun: Math.max(0, parseIntOption(args.maxPerRun, process.env.THREAD_SUMMARY_PRELOADER_MAX_PER_RUN || 10)),
        candidateLimit: Math.max(1, parseIntOption(args.candidateLimit, process.env.THREAD_SUMMARY_PRELOADER_CANDIDATE_LIMIT || 100)),
        delayMs: Math.max(0, parseIntOption(args.delayMs, process.env.THREAD_SUMMARY_PRELOADER_DELAY_MS || 2000)),
        maxEstimatedTokensPerRun: Math.max(
            0,
            parseIntOption(
                args.maxEstimatedTokensPerRun,
                process.env.THREAD_SUMMARY_PRELOADER_MAX_ESTIMATED_TOKENS_PER_RUN || 40000
            )
        ),
    });

    console.log('[ThreadSummaryPreloadScript] Starting one-shot preload with config:', JSON.stringify(config));
    const result = await threadSummaryPreloader.processAllAccounts({ config });
    console.log('[ThreadSummaryPreloadScript] Result:', JSON.stringify(result));
}

main()
    .catch(err => {
        console.error('[ThreadSummaryPreloadScript] Failed:', err?.stack || err?.message || err);
        process.exitCode = 1;
    })
    .finally(async () => {
        await sequelize.close().catch(() => {});
    });
