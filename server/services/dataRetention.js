'use strict';

const { Op } = require('sequelize');
const defaultModels = require('../models');
const { tryAcquireAdvisoryLock } = require('./dbLocks');
const { resolvePreloaderLookbackDays } = require('./translationPreloader');

const DEFAULT_BATCH_SIZE = 2000;
const DEFAULT_MAX_BATCHES = 10;
const DEFAULT_TRANSLATION_JOB_RETENTION_DAYS = 35;
const DEFAULT_TOKEN_USAGE_RETENTION_DAYS = 180;
const RETENTION_LOCK_NAME = 'data_retention_cleanup';
const TARGET_KEYS = Object.freeze([
    'threadSummaryCaches',
]);

function parsePositiveInt(value, fallback) {
    const parsed = Number.parseInt(String(value ?? ''), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInt(value, fallback) {
    const parsed = Number.parseInt(String(value ?? ''), 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function resolveTranslationJobRetentionDays(overrideDays, env = process.env) {
    const lookbackDays = resolvePreloaderLookbackDays(env);
    const minSafeDays = lookbackDays + 1;
    const configured = overrideDays !== undefined && overrideDays !== null
        ? parsePositiveInt(overrideDays, DEFAULT_TRANSLATION_JOB_RETENTION_DAYS)
        : parsePositiveInt(env?.TRANSLATION_JOB_RETENTION_DAYS, DEFAULT_TRANSLATION_JOB_RETENTION_DAYS);
    return Math.max(minSafeDays, configured);
}

function sleep(ms) {
    if (!ms || ms <= 0) return Promise.resolve();
    return new Promise(resolve => setTimeout(resolve, ms));
}

function canUseDedicatedPostgresLock(sequelize) {
    return Boolean(
        sequelize
        && typeof sequelize.getDialect === 'function'
        && sequelize.getDialect() === 'postgres'
        && typeof sequelize.connectionManager?.getConnection === 'function',
    );
}

async function hasMoreViaModel(model, where) {
    if (!model || typeof model.findAll !== 'function') return false;
    const rows = await model.findAll({
        where,
        attributes: ['id'],
        limit: 1,
        raw: true,
    });
    return Array.isArray(rows) && rows.length > 0;
}

async function deleteInBoundedBatches({
    target,
    batchSize,
    maxBatches,
    sleepMs,
    dryRun,
    assertLockHeld,
    onBatchDeleted,
}) {
    const { model, where, order, destroyExtraWhere } = target;
    if (!TARGET_KEYS.includes(target.key)) throw new Error('HISTORY_PROTECTED');
    const recordDeleted = (count) => {
        const numeric = Number(count) || 0;
        if (numeric > 0 && typeof onBatchDeleted === 'function') {
            onBatchDeleted(numeric);
        }
        return numeric;
    };

    if (dryRun) {
        assertLockHeld();
        if (model && typeof model.count === 'function') {
            const count = recordDeleted(await model.count({ where }));
            return { deleted: count, hasMore: count > 0 };
        }
        if (model && typeof model.findAll === 'function') {
            const rows = await model.findAll({ where, attributes: ['id'], limit: batchSize, raw: true });
            const count = recordDeleted(Array.isArray(rows) ? rows.length : 0);
            return { deleted: count, hasMore: count > 0 };
        }
        return { deleted: 0, hasMore: false };
    }

    if (!model || typeof model.findAll !== 'function' || typeof model.destroy !== 'function') {
        return { deleted: 0, hasMore: false };
    }

    let totalDeleted = 0;
    let reachedBatchCap = false;
    for (let batchIndex = 0; batchIndex < maxBatches; batchIndex += 1) {
        assertLockHeld();
        const rows = await model.findAll({
            where,
            attributes: ['id'],
            order,
            limit: batchSize,
            raw: true,
        });
        if (!Array.isArray(rows) || rows.length === 0) {
            reachedBatchCap = false;
            break;
        }

        const ids = rows.map(row => row.id).filter(id => id !== null && id !== undefined);
        if (ids.length === 0) {
            reachedBatchCap = false;
            break;
        }

        assertLockHeld();
        const destroyWhere = destroyExtraWhere
            ? { id: { [Op.in]: ids }, ...destroyExtraWhere }
            : { id: { [Op.in]: ids } };
        const deleted = recordDeleted(await model.destroy({
            where: destroyWhere,
        }));
        totalDeleted += deleted;

        if (rows.length < batchSize) {
            reachedBatchCap = false;
            break;
        }
        reachedBatchCap = true;
        if (batchIndex + 1 < maxBatches && sleepMs > 0) {
            await sleep(sleepMs);
        }
    }

    let hasMore = false;
    if (reachedBatchCap) {
        assertLockHeld();
        hasMore = await hasMoreViaModel(model, where);
    }
    assertLockHeld();
    return { deleted: totalDeleted, hasMore };
}

function validateTargets(requestedTargets) {
    if (!requestedTargets) return [...TARGET_KEYS];
    if (!Array.isArray(requestedTargets) || requestedTargets.length === 0) {
        throw new Error(`Invalid retention targets: expected non-empty array of [${TARGET_KEYS.join(', ')}]`);
    }
    const unique = [];
    for (const key of requestedTargets) {
        if (!TARGET_KEYS.includes(key)) {
            throw new Error(`Unknown retention target '${key}'. Allowed targets: ${TARGET_KEYS.join(', ')}`);
        }
        if (!unique.includes(key)) {
            unique.push(key);
        }
    }
    return unique;
}

async function runDataRetentionCleanup({
    models = defaultModels,
    sequelize = models?.sequelize,
    now = new Date(),
    batchSize = DEFAULT_BATCH_SIZE,
    maxBatches = DEFAULT_MAX_BATCHES,
    sleepMs = 0,
    dryRun = false,
    targets = null,
    translationJobRetentionDays,
    tokenUsageRetentionDays = parsePositiveInt(process.env.TOKEN_USAGE_RETENTION_DAYS, DEFAULT_TOKEN_USAGE_RETENTION_DAYS),
} = {}) {
    const selectedTargetKeys = validateTargets(targets);
    const nowDate = now instanceof Date ? now : new Date(now);
    const safeBatchSize = parsePositiveInt(batchSize, DEFAULT_BATCH_SIZE);
    const safeMaxBatches = parsePositiveInt(maxBatches, DEFAULT_MAX_BATCHES);
    const safeSleepMs = parseNonNegativeInt(sleepMs, 0);
    const safeTranslationJobDays = resolveTranslationJobRetentionDays(translationJobRetentionDays);
    const safeTokenUsageDays = parsePositiveInt(tokenUsageRetentionDays, DEFAULT_TOKEN_USAGE_RETENTION_DAYS);

    const allTargets = [
        {
            key: 'threadSummaryCaches',
            model: models.ThreadSummaryCache,
            where: {
                expiresAt: { [Op.ne]: null, [Op.lt]: nowDate },
            },
            order: [['expiresAt', 'ASC'], ['id', 'ASC']],
        },
    ];

    const activeTargets = allTargets.filter(t => selectedTargetKeys.includes(t.key));

    const summary = {
        translationJobs: 0,
        threadSummaryCaches: 0,
        tokenUsageLogs: 0,
        totalDeleted: 0,
        hasMore: false,
        hasMoreByTarget: {},
        skippedDueToLock: false,
        dryRun: Boolean(dryRun),
        retentionDays: {
            translationJobs: safeTranslationJobDays,
            tokenUsageLogs: safeTokenUsageDays,
        },
        errors: [],
    };

    let lock = null;
    let lockLost = false;
    let lockLossReason = null;

    const assertLockHeld = () => {
        if (lockLost || lock?.isLost?.()) {
            const err = new Error(lockLossReason || 'PostgreSQL advisory lock lost during data retention cleanup');
            err.code = 'RETENTION_LOCK_LOST';
            throw err;
        }
    };

    if (!dryRun && canUseDedicatedPostgresLock(sequelize)) {
        lock = await tryAcquireAdvisoryLock(sequelize, RETENTION_LOCK_NAME, {
            onLost: (error) => {
                lockLost = true;
                lockLossReason = error?.message || 'PostgreSQL advisory lock connection lost';
            },
        });
        if (!lock.acquired) {
            summary.skippedDueToLock = true;
            return summary;
        }
    }

    let lockLossRecorded = false;
    try {
        for (const target of activeTargets) {
            try {
                assertLockHeld();
                const result = await deleteInBoundedBatches({
                    target,
                    sequelize,
                    batchSize: safeBatchSize,
                    maxBatches: safeMaxBatches,
                    sleepMs: safeSleepMs,
                    dryRun: Boolean(dryRun),
                    assertLockHeld,
                    onBatchDeleted: (count) => {
                        summary[target.key] += count;
                        summary.totalDeleted += count;
                    },
                });
                summary.hasMoreByTarget[target.key] = Boolean(result.hasMore);
                if (result.hasMore) {
                    summary.hasMore = true;
                }
            } catch (error) {
                const message = error?.message || String(error);
                console.error(`[DataRetention] Cleanup failed for ${target.key}:`, message);
                summary.errors.push({ target: target.key, message });
                if (error?.code === 'RETENTION_LOCK_LOST' || lockLost || lock?.isLost?.()) {
                    lockLossRecorded = true;
                    break;
                }
            }
        }
    } finally {
        if (lock) {
            if ((lockLost || lock.isLost?.()) && !lockLossRecorded) {
                const message = lockLossReason || 'PostgreSQL advisory lock lost during data retention cleanup';
                console.error('[DataRetention] Advisory lock lost before release:', message);
                summary.errors.push({ target: 'advisoryLock', message });
                lockLossRecorded = true;
            }
            try {
                await lock.release();
            } catch (releaseErr) {
                const message = releaseErr?.message || String(releaseErr);
                console.error('[DataRetention] Failed to release advisory lock:', message);
                summary.errors.push({ target: 'advisoryLock', message });
            }
        }
    }

    return summary;
}

module.exports = {
    runDataRetentionCleanup,
    TARGET_KEYS,
    DEFAULT_TRANSLATION_JOB_RETENTION_DAYS,
    resolveTranslationJobRetentionDays,
};
