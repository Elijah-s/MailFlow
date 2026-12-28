/**
 * Thread Summary Preloader Service
 *
 * Warms ThreadSummaryCaches in the background so support agents usually see
 * cached conversation summaries when opening historical threads.
 */

const { Op } = require('sequelize');
const { Email, MailAccount, ThreadSummaryCache } = require('../models');
const { estimateTokens } = require('./tokenUsageService');
const workloadScheduler = require('./workloadScheduler');
const {
    readThreadSummaryCaches,
    buildThreadItems,
    buildThreadHash,
    buildThreadSummaryCacheKey,
    getThreadSummary,
} = require('./threadSummary');

const DEFAULT_MAX_PER_RUN = 10;
const DEFAULT_DELAY_MS = 2000;
const DEFAULT_LOOKBACK_DAYS = 30;
const DEFAULT_CANDIDATE_LIMIT = 100;
const DEFAULT_MAX_ESTIMATED_TOKENS_PER_RUN = 40000;
const DEFAULT_REALTIME_MAX_QUEUE = 50;

const realtimeQueue = new Map();
let realtimeDraining = false;
let resumeTimer;

function parseNonNegativeInt(value, fallback) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed) || parsed < 0) return fallback;
    return parsed;
}

function loadConfig(overrides = {}) {
    const env = process.env;
    const config = {
        enabled: env.THREAD_SUMMARY_PRELOADER_ENABLED !== 'false',
        maxPerRun: parseNonNegativeInt(env.THREAD_SUMMARY_PRELOADER_MAX_PER_RUN, DEFAULT_MAX_PER_RUN),
        delayMs: parseNonNegativeInt(env.THREAD_SUMMARY_PRELOADER_DELAY_MS, DEFAULT_DELAY_MS),
        lookbackDays: Math.max(1, parseNonNegativeInt(env.THREAD_SUMMARY_PRELOADER_LOOKBACK_DAYS, DEFAULT_LOOKBACK_DAYS)),
        candidateLimit: Math.max(1, parseNonNegativeInt(env.THREAD_SUMMARY_PRELOADER_CANDIDATE_LIMIT, DEFAULT_CANDIDATE_LIMIT)),
        maxEstimatedTokensPerRun: parseNonNegativeInt(
            env.THREAD_SUMMARY_PRELOADER_MAX_ESTIMATED_TOKENS_PER_RUN,
            DEFAULT_MAX_ESTIMATED_TOKENS_PER_RUN
        ),
        realtimeMaxQueue: Math.max(
            1,
            parseNonNegativeInt(env.THREAD_SUMMARY_PRELOADER_REALTIME_MAX_QUEUE, DEFAULT_REALTIME_MAX_QUEUE)
        ),
    };

    return { ...config, ...overrides };
}

function isThreadSummaryPreloadDirection(direction) {
    return direction === 'incoming';
}

function isThreadSummaryPreloadFolder(folder) {
    const normalized = String(folder || '').toLowerCase();
    return normalized.includes('inbox') || normalized.includes('收件箱');
}

function buildFolderWhere() {
    return {
        [Op.or]: [
            { [Op.iLike]: '%inbox%' },
            { [Op.iLike]: '%收件箱%' },
        ],
    };
}

function estimateThreadTokens(items) {
    return estimateTokens(JSON.stringify(items));
}

function withinBudget(budgetState, estimatedTokens, config) {
    if (!budgetState || config.maxEstimatedTokensPerRun <= 0) return true;
    return budgetState.estimatedTokens + estimatedTokens <= config.maxEstimatedTokensPerRun;
}

function consumeBudget(budgetState, estimatedTokens) {
    if (!budgetState) return;
    budgetState.estimatedTokens += estimatedTokens;
}

async function hasActiveCache(cacheKey, cacheModel, now = new Date()) {
    const cached = await cacheModel.findOne({
        where: {
            cacheKey,
            [Op.or]: [
                { expiresAt: null },
                { expiresAt: { [Op.gt]: now } },
            ],
        },
    });
    return Boolean(cached);
}

async function getCandidateEmails(accountId, options = {}) {
    const config = options.config || loadConfig();
    const emailModel = options.emailModel || Email;
    const lookbackCutoff = new Date(Date.now() - config.lookbackDays * 24 * 60 * 60 * 1000);

    return emailModel.findAll({
        where: {
            accountId,
            direction: 'incoming',
            receivedAt: { [Op.gte]: lookbackCutoff },
            folder: buildFolderWhere(),
        },
        attributes: ['id', 'accountId', 'folder', 'direction', 'receivedAt', 'subject'],
        order: [['receivedAt', 'DESC'], ['id', 'DESC']],
        limit: config.candidateLimit,
    });
}

function normalizeEmail(email) {
    return email?.toJSON ? email.toJSON() : email;
}

async function processSingleEmail(emailInput, options = {}) {
    const config = options.config || loadConfig();
    if (!config.enabled) return { skipped: true, reason: 'disabled' };

    const email = normalizeEmail(emailInput);
    if (!email || !email.id) return { skipped: true, reason: 'invalid_email' };
    if (!isThreadSummaryPreloadDirection(email.direction)) return { skipped: true, reason: 'direction_out_of_scope' };
    if (!isThreadSummaryPreloadFolder(email.folder)) return { skipped: true, reason: 'folder_out_of_scope' };

    const threadLoader = options.threadLoader || require('./emailThreadService').getEmailThread;
    const cacheModel = options.cacheModel || ThreadSummaryCache;
    const summaryGetter = options.summaryGetter || getThreadSummary;
    const seenThreadHashes = options.seenThreadHashes;
    const budgetState = options.budgetState;
    const now = options.now || new Date();
    const logger = options.logger || console;

    try {
        const thread = await threadLoader(Number(email.id));
        if (!thread) return { skipped: true, reason: 'thread_not_found' };

        const items = buildThreadItems(thread.emails || []);
        if (items.length <= 1) return { skipped: true, reason: 'single_email_thread', count: items.length };

        const threadHash = buildThreadHash(items);
        if (seenThreadHashes?.has(threadHash)) {
            return { skipped: true, reason: 'duplicate_thread', threadHash, count: items.length };
        }
        seenThreadHashes?.add(threadHash);

        const cacheKey = buildThreadSummaryCacheKey(threadHash);
        if (options.cachedKeys ? options.cachedKeys.has(cacheKey) : await hasActiveCache(cacheKey, cacheModel, now)) {
            return { skipped: true, reason: 'cache_hit', threadHash, cacheKey, count: items.length };
        }

        const estimatedTokens = estimateThreadTokens(items);
        if (!withinBudget(budgetState, estimatedTokens, config)) {
            return {
                skipped: true,
                reason: 'token_budget_exceeded',
                threadHash,
                cacheKey,
                estimatedTokens,
                count: items.length,
            };
        }
        consumeBudget(budgetState, estimatedTokens);

        const result = await summaryGetter(Number(email.id), {
            threadLoader: async () => thread,
            workloadFeature: 'thread_summary_preload',
        });
        if (!result) {
            return { skipped: true, reason: 'summary_not_generated', threadHash, cacheKey, count: items.length };
        }

        return {
            skipped: false,
            generated: result.cached !== true,
            cached: result.cached === true,
            threadHash,
            cacheKey,
            estimatedTokens,
            count: items.length,
        };
    } catch (err) {
        if (workloadScheduler.isBusyError(err)) {
            return {
                skipped: true,
                reason: err.reason === 'cooldown' ? 'deferred_cooldown' : 'deferred_busy',
                error: err.message,
            };
        }
        logger.error('[ThreadSummaryPreloader] Email preload failed:', err?.message || err);
        return {
            skipped: true,
            reason: 'error',
            error: err?.message || String(err),
        };
    }
}

function delay(ms) {
    if (!ms) return Promise.resolve();
    return new Promise(resolve => setTimeout(resolve, ms));
}

function enqueueSingleEmail(emailInput, options = {}) {
    const config = options.config || loadConfig();
    if (!config.enabled) return { queued: false, reason: 'disabled' };

    const email = normalizeEmail(emailInput);
    if (!email || !email.id) return { queued: false, reason: 'invalid_email' };
    if (!isThreadSummaryPreloadDirection(email.direction)) return { queued: false, reason: 'direction_out_of_scope' };
    if (!isThreadSummaryPreloadFolder(email.folder)) return { queued: false, reason: 'folder_out_of_scope' };

    const key = Number(email.id);
    if (realtimeQueue.has(key)) return { queued: false, reason: 'duplicate_email' };
    if (realtimeQueue.size >= config.realtimeMaxQueue) return { queued: false, reason: 'queue_full' };

    realtimeQueue.set(key, { emailInput, options: { ...options, config } });
    if (options.autoDrain !== false) {
        drainRealtimeQueue(options.logger || console).catch(err => {
            const logger = options.logger || console;
            logger.error('[ThreadSummaryPreloader] Realtime queue drain failed:', err?.message || err);
        });
    }

    return { queued: true, queueSize: realtimeQueue.size };
}

async function drainRealtimeQueue(logger = console) {
    if (realtimeDraining || resumeTimer) return;
    realtimeDraining = true;

    const seenThreadHashes = new Set();
    const budgetState = { estimatedTokens: 0 };

    try {
        while (realtimeQueue.size > 0) {
            const [key, item] = realtimeQueue.entries().next().value;
            realtimeQueue.delete(key);

            const result = await processSingleEmail(item.emailInput, {
                ...item.options,
                seenThreadHashes,
                budgetState,
                logger,
            });

            if (result.reason === 'token_budget_exceeded') {
                // Keep work for the next window. An oversized seed is left to the scheduled sweep.
                if (budgetState.estimatedTokens > 0 && realtimeQueue.size < item.options.config.realtimeMaxQueue) realtimeQueue.set(key,item);
                resumeTimer = setTimeout(() => {
                    resumeTimer = null;
                    drainRealtimeQueue(logger).catch(() => logger.error('[ThreadSummaryPreloader] Resume failed'));
                }, 30*60000);
                resumeTimer.unref?.();
                break;
            }

            if (result.generated) await delay(item.options.config.delayMs);
        }
    } finally {
        realtimeDraining = false;
    }
}

async function* candidateBatches(candidates, accountId, options) {
    const service = require('./emailThreadService');
    for (let offset=0; offset<candidates.length; offset+=12) {
        const group = candidates.slice(offset,offset+12);
        const perSeed = new Map();
        if (!options.threadLoader && group.length > 1) {
            try {
                const batch = await service.getEmailThreadsForSeeds(group.map(item=>item.id), {accountId,maxTotalEmails:240});
                if (!batch.truncated && !batch.queryBudgetExceeded && !batch.missingSeedIds.length) {
                    for (const seed of batch.seedEmails) {
                        const thread = batch.bySeed.get(seed.id);
                        if (thread && thread.emails.length <= 50 && thread.emails.every(row=>row.accountId === accountId)) {
                            perSeed.set(seed.id,{seed,emails:thread.emails});
                        }
                    }
                }
            } catch { (options.logger || console).warn('[ThreadSummaryPreloader] Batch unavailable, using individual lookup'); }
        }
        const keys = [...perSeed.values()].map(thread=>buildThreadSummaryCacheKey(buildThreadHash(buildThreadItems(thread.emails))));
        const cachedKeys = keys.length ? await readThreadSummaryCaches(keys,options) : null;
        for (const candidate of group) {
            const thread = perSeed.get(candidate.id);
            yield { candidate, lookup:thread ? {threadLoader:async()=>thread,cachedKeys} : {} };
        }
    }
}

async function processAllAccounts(options = {}) {
    const config = options.config || loadConfig();
    const logger = options.logger || console;
    if (!config.enabled) {
        logger.log('[ThreadSummaryPreloader] Disabled');
        return { enabled: false, generated: 0, cached: 0, skipped: 0, errors: 0, estimatedTokens: 0 };
    }

    logger.log('[ThreadSummaryPreloader] Starting thread summary preload...');

    const accountModel = options.accountModel || MailAccount;
    const candidateLoader = options.candidateLoader || (account => getCandidateEmails(account.id, options));
    const accounts = await accountModel.findAll({
        where: { isActive: true, removedAt: null },
    });
    const seenThreadHashes = new Set();
    const budgetState = { estimatedTokens: 0 };
    const totals = { enabled: true, generated: 0, cached: 0, skipped: 0, errors: 0, estimatedTokens: 0 };

    for (const account of accounts) {
        if (config.maxPerRun > 0 && totals.generated >= config.maxPerRun) break;

        const candidates = await candidateLoader(account, config);
        for await (const {candidate,lookup} of candidateBatches(candidates,account.id,options)) {
            if (config.maxPerRun > 0 && totals.generated >= config.maxPerRun) break;

            const result = await processSingleEmail(candidate, {
                ...options, ...lookup,
                config,
                seenThreadHashes,
                budgetState,
                logger,
            });

            if (result.reason === 'error') totals.errors += 1;
            else if (result.generated) totals.generated += 1;
            else if (result.cached) totals.cached += 1;
            else totals.skipped += 1;

            if (result.reason === 'token_budget_exceeded') {
                totals.estimatedTokens = budgetState.estimatedTokens;
                logger.log('[ThreadSummaryPreloader] Token budget reached; stopping this run');
                return totals;
            }

            if (result.generated) await delay(config.delayMs);
        }
    }

    totals.estimatedTokens = budgetState.estimatedTokens;
    logger.log(
        `[ThreadSummaryPreloader] Completed: generated=${totals.generated}, cached=${totals.cached}, ` +
        `skipped=${totals.skipped}, errors=${totals.errors}, estimatedTokens=${totals.estimatedTokens}`
    );
    return totals;
}

module.exports = {
    processAllAccounts,
    processSingleEmail,
    enqueueSingleEmail,
    getCandidateEmails,
    hasActiveCache,
    isThreadSummaryPreloadDirection,
    isThreadSummaryPreloadFolder,
    loadConfig,
    estimateThreadTokens,
    _internal: {
        buildFolderWhere,
        realtimeQueue,
        withinBudget,
    },
};
