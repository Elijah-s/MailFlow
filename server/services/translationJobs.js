const { Op } = require('sequelize');
const { TranslationJob, Email, sequelize } = require('../models');
const translationService = require('./translationService');
const workloadScheduler = require('./workloadScheduler');

const JOB_POLL_INTERVAL_MS = Number.parseInt(process.env.TRANSLATION_JOB_POLL_INTERVAL_MS || '1000', 10);
const JOB_CONCURRENCY = Number.parseInt(process.env.TRANSLATION_JOB_CONCURRENCY || '1', 10);
const JOB_BASE_DELAY_MS = Number.parseInt(process.env.TRANSLATION_JOB_BASE_DELAY_MS || '30000', 10);
const JOB_MAX_DELAY_MS = Number.parseInt(process.env.TRANSLATION_JOB_MAX_DELAY_MS || '600000', 10);

const FOREGROUND_JOB_MAX_ATTEMPTS = Number.parseInt(process.env.TRANSLATION_JOB_MAX_ATTEMPTS || '5', 10);
const BACKGROUND_BODY_MAX_ATTEMPTS = 2;
const BACKGROUND_SUBJECT_MAX_ATTEMPTS = 3;

const FOREGROUND_JOB_TIMEOUT_MS = Number.parseInt(
    process.env.TRANSLATION_JOB_FOREGROUND_TIMEOUT_MS || process.env.TRANSLATION_JOB_TIMEOUT_MS || '300000',
    10
);
const BACKGROUND_BODY_TIMEOUT_MS = Number.parseInt(process.env.TRANSLATION_JOB_BACKGROUND_BODY_TIMEOUT_MS || '120000', 10);
const BACKGROUND_SUBJECT_TIMEOUT_MS = Number.parseInt(process.env.TRANSLATION_JOB_BACKGROUND_SUBJECT_TIMEOUT_MS || '60000', 10);
// 卡死检测阈值（毫秒），running 状态超过此时间的任务将被自动恢复
const JOB_STUCK_THRESHOLD_MS = Number.parseInt(process.env.TRANSLATION_JOB_STUCK_THRESHOLD_MS || '600000', 10); // 10 min
const JOB_ADMISSION_DEFER_DELAY_MS = Number.parseInt(process.env.TRANSLATION_JOB_ADMISSION_DEFER_DELAY_MS || '5000', 10);

const JOB_ORDER = [
    ['force', 'DESC'],
    ['nextRunAt', 'ASC'],
    ['updatedAt', 'ASC'],
    ['id', 'ASC'],
];

function buildClaimPendingJobsSql(tableName = 'TranslationJobs') {
    return `
        WITH candidates AS (
            SELECT "id"
            FROM "${tableName}"
            WHERE "status" IN ('queued', 'retrying')
              AND ("nextRunAt" IS NULL OR "nextRunAt" <= :now)
            ORDER BY "force" DESC, "nextRunAt" ASC NULLS FIRST, "updatedAt" ASC, "id" ASC
            LIMIT :limit
            FOR UPDATE SKIP LOCKED
        )
        UPDATE "${tableName}" AS job
        SET "status" = 'running',
            "startedAt" = :startedAt,
            "error" = NULL,
            "updatedAt" = :startedAt
        FROM candidates
        WHERE job."id" = candidates."id"
        RETURNING job.*
    `;
}

function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
}

function normalizePositiveInt(value, fallback) {
    const parsed = Number.parseInt(String(value), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function isForegroundJob(job) {
    return Boolean(job?.force);
}

function isSubjectJob(job) {
    return job?.type === 'subject' || Boolean(job?.simple);
}

function shouldReuseInFlightJob(options = {}) {
    return !Boolean(options.force);
}

function getInitialNextRunAt(options = {}, now = new Date()) {
    return Boolean(options.force) ? new Date(0) : now;
}

function getJobMaxAttempts(job = {}) {
    if (isForegroundJob(job)) {
        return clamp(normalizePositiveInt(FOREGROUND_JOB_MAX_ATTEMPTS, 5), 1, 10);
    }
    if (isSubjectJob(job)) return BACKGROUND_SUBJECT_MAX_ATTEMPTS;
    return BACKGROUND_BODY_MAX_ATTEMPTS;
}

function getJobTimeoutMs(job = {}) {
    if (isForegroundJob(job)) {
        return clamp(normalizePositiveInt(FOREGROUND_JOB_TIMEOUT_MS, 300000), 30_000, 1_800_000);
    }
    if (isSubjectJob(job)) {
        return clamp(normalizePositiveInt(BACKGROUND_SUBJECT_TIMEOUT_MS, 60000), 30_000, 1_800_000);
    }
    return clamp(normalizePositiveInt(BACKGROUND_BODY_TIMEOUT_MS, 120000), 30_000, 1_800_000);
}

function computeBackoffMs(attempt) {
    const n = Math.max(1, Number.parseInt(String(attempt || 1), 10) || 1);
    const jitter = Math.floor(Math.random() * 5000);
    const backoff = JOB_BASE_DELAY_MS * Math.pow(2, n - 1);
    return Math.min(JOB_MAX_DELAY_MS, backoff + jitter);
}

function isRetryableError(err) {
    if (!err) return true;
    const msg = String(err.message || err || '');

    // 以下为不可恢复错误，不应重试
    const nonRetryable = [
        'Insufficient Balance', '余额不足',   // AI 服务商余额耗尽
        'invalid_api_key', 'Incorrect API key', // API Key 无效
        'model_not_found',                      // 模型不存在
    ];
    if (nonRetryable.some(k => msg.includes(k))) return false;

    return (
        msg.includes('terminated') ||
        msg.includes('中断') ||
        msg.includes('AI 请求超时') ||
        msg.includes('AbortError') ||
        msg.includes('ETIMEDOUT') ||
        msg.includes('ECONN') ||
        msg.includes('socket') ||
        msg.includes('503') ||
        msg.includes('502') ||
        msg.includes('504') ||
        msg.includes('429') ||
        msg.includes('rate') ||
        msg.includes('timeout')
    );
}

function containsTranslationErrorMarkers(value) {
    if (!value) return false;
    if (typeof value === 'string') return value.includes('[Translation Error:');
    if (!Array.isArray(value)) return false;
    return value.some(item => typeof item?.translated === 'string' && item.translated.includes('[Translation Error:'));
}

function parseMaybeJson(value) {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    if (!trimmed) return '';
    try {
        return JSON.parse(trimmed);
    } catch {
        return trimmed;
    }
}

class TranslationJobsService {
    constructor() {
        this._timer = null;
        this._active = 0;
        this._running = false;
        this._dbReady = false;
        this._dbReadyCheckedAt = 0;
    }

    async _ensureDbReady() {
        if (this._dbReady) return true;
        const now = Date.now();
        if (now - this._dbReadyCheckedAt < 10_000) return false;
        this._dbReadyCheckedAt = now;

        try {
            const qi = sequelize.getQueryInterface();
            const tables = await qi.showAllTables();
            const normalized = Array.isArray(tables) ? tables.map(t => String(t)) : [];
            if (normalized.includes('TranslationJobs') || normalized.includes('translationjobs')) {
                this._dbReady = true;
                return true;
            }
        } catch {
            // Ignore; DB may not be ready yet.
        }
        return false;
    }

    async recoverStuckJobs() {
        try {
            if (!(await this._ensureDbReady())) return;
            const now = new Date();
            const [count] = await TranslationJob.update(
                { status: 'queued', nextRunAt: now, startedAt: null },
                { where: { status: 'running' } }
            );
            if (count > 0) {
                console.warn(`[TranslationJob] Recovered ${count} stuck running jobs -> queued`);
            }

            await this.requeueInvalidSucceededJobs();
        } catch (err) {
            const msg = String(err?.message || err || '');
            if (msg.includes('does not exist')) return;
            console.error('[TranslationJob] Recover error:', msg);
        }
    }

    async requeueInvalidSucceededJobs() {
        try {
            if (!(await this._ensureDbReady())) return;
            const jobs = await TranslationJob.findAll({
                where: {
                    status: 'succeeded',
                    translation: { [Op.like]: '%[Translation Error:%' },
                },
                order: [['updatedAt', 'DESC'], ['id', 'DESC']],
                limit: 50,
            });
            if (!jobs.length) return;

            for (const job of jobs) {
                await this.requeueJob(job.id, '检测到历史翻译结果包含错误段落，将自动重试');
            }
        } catch (err) {
            const msg = String(err?.message || err || '');
            if (msg.includes('does not exist')) return;
            console.error('[TranslationJob] Requeue invalid succeeded jobs error:', msg);
        }
    }

    async requeueJob(jobId, reason) {
        const id = Number.parseInt(String(jobId || ''), 10);
        if (!Number.isFinite(id) || id <= 0) return false;

        const job = await TranslationJob.findByPk(id);
        if (!job) return false;

        const nextAttempts = (job.attempts || 0) + 1;
        const maxAttempts = job.maxAttempts || getJobMaxAttempts(job);
        const message = String(reason || '将自动重试');

        if (nextAttempts >= maxAttempts) {
            const [updated] = await TranslationJob.update(
                {
                    status: 'failed',
                    attempts: nextAttempts,
                    error: message,
                    finishedAt: new Date(),
                    nextRunAt: null,
                },
                { where: { id, status: { [Op.ne]: 'failed' } } }
            );
            return updated > 0;
        }

        const [updated] = await TranslationJob.update(
            {
                status: 'retrying',
                attempts: nextAttempts,
                error: message,
                nextRunAt: new Date(),
                finishedAt: null,
                translation: null,
            },
            { where: { id, status: { [Op.in]: ['succeeded', 'failed', 'queued', 'retrying'] } } }
        );
        return updated > 0;
    }

    start() {
        if (this._timer) return;
        this._timer = setInterval(() => {
            this.tick().catch(err => console.error('[TranslationJob] Tick error:', err?.message || err));
        }, Math.max(250, JOB_POLL_INTERVAL_MS));
    }

    stop() {
        if (!this._timer) return;
        clearInterval(this._timer);
        this._timer = null;
    }

    async enqueueEmailTranslation(emailId, options = {}) {
        const id = Number.parseInt(String(emailId || ''), 10);
        if (!Number.isFinite(id) || id <= 0) throw new Error('Invalid emailId');

        const now = new Date();
        const force = Boolean(options.force);
        const simple = Boolean(options.simple);
        const type = options.type === 'subject' ? 'subject' : 'body';

        // 非强制任务复用 in-flight 任务；强制任务来自用户手动重翻译，需要独立排队并优先执行。
        if (shouldReuseInFlightJob({ force })) {
            const existing = await TranslationJob.findOne({
                where: {
                    emailId: id,
                    type,
                    status: { [Op.in]: ['queued', 'running', 'retrying'] },
                },
                order: [['updatedAt', 'DESC'], ['id', 'DESC']],
            });
            if (existing) return existing;
        }

        // 非强制模式下，检查是否已有成功的翻译结果（避免重复翻译）
        if (!force) {
            const succeeded = await TranslationJob.findOne({
                where: {
                    emailId: id,
                    type,
                    status: 'succeeded',
                    translation: { [Op.ne]: null },
                },
                order: [['updatedAt', 'DESC'], ['id', 'DESC']],
            });
            // 已成功且翻译结果不含错误标记 → 跳过
            if (succeeded && !containsTranslationErrorMarkers(parseMaybeJson(succeeded.translation))) {
                return succeeded;
            }
        }

        // 非强制模式下，检查是否已有不可恢复的 failed 任务（避免死循环入队）
        if (!force) {
            const NON_RETRYABLE_ERRORS = ['邮件没有可翻译的内容', 'Insufficient Balance', '余额不足', 'invalid_api_key', 'model_not_found'];
            const recentFailed = await TranslationJob.findOne({
                where: {
                    emailId: id,
                    type,
                    status: 'failed',
                    error: { [Op.ne]: null },
                },
                order: [['updatedAt', 'DESC'], ['id', 'DESC']],
            });
            if (recentFailed && NON_RETRYABLE_ERRORS.some(k => (recentFailed.error || '').includes(k))) {
                return recentFailed;
            }
        }

        return TranslationJob.create({
            emailId: id,
            type,
            status: 'queued',
            force,
            simple,
            attempts: 0,
            maxAttempts: getJobMaxAttempts({ force, simple, type }),
            nextRunAt: getInitialNextRunAt({ force }, now),
        });
    }

    async getJob(jobId) {
        const id = Number.parseInt(String(jobId || ''), 10);
        if (!Number.isFinite(id) || id <= 0) return null;
        return TranslationJob.findByPk(id);
    }

    async getLatestJobForEmail(emailId, type = 'body', options = {}) {
        const id = Number.parseInt(String(emailId || ''), 10);
        if (!Number.isFinite(id) || id <= 0) return null;
        const inFlightOnly = Boolean(options.inFlightOnly);
        return TranslationJob.findOne({
            where: {
                emailId: id,
                type: type === 'subject' ? 'subject' : 'body',
                ...(inFlightOnly ? { status: { [Op.in]: ['queued', 'running', 'retrying'] } } : {}),
            },
            order: [['updatedAt', 'DESC'], ['id', 'DESC']],
        });
    }

    async tick() {
        if (this._running) return;
        this._running = true;

        try {
            if (!(await this._ensureDbReady())) return;

            // 检测卡死任务：running 且 startedAt 超过阈值
            await this._recoverStaleRunningJobs();

            const maxConc = clamp(JOB_CONCURRENCY, 1, 4);
            if (this._active >= maxConc) return;

            const now = new Date();
            const limit = maxConc - this._active;

            const claim = await this._claimPendingJobs(limit, now);

            for (const job of claim.jobs) {
                this._active += 1;
                this._runJob(job, { alreadyClaimed: claim.alreadyClaimed })
                    .catch(err => console.error('[TranslationJob] Job run error:', err?.message || err))
                    .finally(() => {
                        this._active = Math.max(0, this._active - 1);
                    });
            }
        } finally {
            this._running = false;
        }
    }

    async _claimPendingJobs(limit, now = new Date()) {
        if (sequelize.getDialect && sequelize.getDialect() === 'postgres') {
            const [rows] = await sequelize.query(buildClaimPendingJobsSql(TranslationJob.tableName), {
                replacements: { limit, now, startedAt: now },
            });
            return {
                jobs: Array.isArray(rows) ? rows : [],
                alreadyClaimed: true,
            };
        }

        const jobs = await TranslationJob.findAll({
            where: {
                status: { [Op.in]: ['queued', 'retrying'] },
                [Op.or]: [
                    { nextRunAt: null },
                    { nextRunAt: { [Op.lte]: now } },
                ],
            },
            order: JOB_ORDER,
            limit,
        });

        return {
            jobs,
            alreadyClaimed: false,
        };
    }

    /**
     * 周期性卡死恢复：将 running 超过阈值的任务重置为 queued
     */
    async _recoverStaleRunningJobs() {
        try {
            const threshold = new Date(Date.now() - JOB_STUCK_THRESHOLD_MS);
            const [count] = await TranslationJob.update(
                { status: 'queued', nextRunAt: new Date(), startedAt: null },
                {
                    where: {
                        status: 'running',
                        startedAt: { [Op.lt]: threshold },
                    },
                }
            );
            if (count > 0) {
                // 同步重置内存计数器，防止 _active 泄漏
                this._active = Math.max(0, this._active - count);
                console.warn(`[TranslationJob] ⚠️ Recovered ${count} stale running jobs (threshold: ${JOB_STUCK_THRESHOLD_MS / 1000}s)`);
            }
        } catch (err) {
            const msg = String(err?.message || err || '');
            if (msg.includes('does not exist')) return;
            console.error('[TranslationJob] Recover stale jobs error:', msg);
        }
    }

    async _runJob(job, options = {}) {
        const jobId = job.id;
        const emailId = job.emailId;
        const startedAt = job.startedAt || new Date();
        const type = job.type === 'subject' ? 'subject' : 'body';
        const timeoutMs = getJobTimeoutMs(job);

        if (!options.alreadyClaimed) {
            // Fallback optimistic claim for non-Postgres test/dev environments.
            const [updated] = await TranslationJob.update(
                { status: 'running', startedAt, error: null, updatedAt: new Date() },
                { where: { id: jobId, status: { [Op.in]: ['queued', 'retrying'] } } }
            );
            if (updated === 0) return;
        }

        try {
            // 超时保护：如果翻译调用在 timeoutMs 内未完成，强制中断
            const translatePromise = this._executeTranslation(job, type, emailId);
            let timeoutId = null;
            const timeoutPromise = new Promise((_, reject) => {
                timeoutId = setTimeout(() => reject(new Error(`翻译任务超时（${timeoutMs / 1000}s），将自动重试`)), timeoutMs);
            });
            try {
                await Promise.race([translatePromise, timeoutPromise]);
            } finally {
                if (timeoutId) clearTimeout(timeoutId);
            }
        } catch (err) {
            if (workloadScheduler.isBusyError(err)) {
                await TranslationJob.update(
                    {
                        status: 'queued',
                        error: `${err.code}:${err.reason || 'busy'}`,
                        nextRunAt: new Date(Date.now() + JOB_ADMISSION_DEFER_DELAY_MS),
                        startedAt: freshStartedAtOr(job.startedAt, startedAt),
                        finishedAt: null,
                    },
                    { where: { id: jobId } }
                );
                console.warn(`[TranslationJob] emailId=${emailId} jobId=${jobId} deferred by admission control: ${err.reason || 'busy'}`);
                return;
            }

            const message = err?.message || String(err);
            const retryable = isRetryableError(err);

            const fresh = await TranslationJob.findByPk(jobId);
            const attempts = (fresh?.attempts || 0) + 1;
            const maxAttempts = fresh?.maxAttempts || getJobMaxAttempts(job);

            if (retryable && attempts < maxAttempts) {
                const delay = computeBackoffMs(attempts);
                await TranslationJob.update(
                    {
                        status: 'retrying',
                        attempts,
                        error: message,
                        nextRunAt: new Date(Date.now() + delay),
                        startedAt: fresh?.startedAt || startedAt,
                        finishedAt: null,
                    },
                    { where: { id: jobId } }
                );
                console.warn(`[TranslationJob] emailId=${emailId} jobId=${jobId} retry in ${delay}ms: ${message}`);
            } else {
                await TranslationJob.update(
                    {
                        status: 'failed',
                        attempts,
                        error: message,
                        finishedAt: new Date(),
                        nextRunAt: null,
                    },
                    { where: { id: jobId } }
                );
                console.warn(`[TranslationJob] emailId=${emailId} jobId=${jobId} failed: ${message}`);
            }
        }
    }

    /**
     * 执行翻译逻辑（从 _runJob 中抽取，使 _runJob 只负责超时保护和错误处理）
     */
    async _executeTranslation(job, type, emailId) {
        const jobId = job.id;
        const workloadFeature = job.force
            ? 'translation_job_foreground'
            : 'translation_job_background';

        const translateArgs = {
            emailId,
            force: Boolean(job.force),
            simple: Boolean(job.simple),
            type,
            workloadFeature,
        };

        if (type === 'subject') {
            const email = await Email.findByPk(emailId, { attributes: ['id', 'subject'] });
            const subjectText = String(email?.subject || '').trim();
            if (!subjectText) throw new Error('邮件主题为空，无法翻译');
            translateArgs.text = subjectText;
            translateArgs.simple = true;
        }

        const result = await translationService.translateEmail(translateArgs);

        const serialized = typeof result.translation === 'string'
            ? result.translation
            : JSON.stringify(result.translation);

        const parsedTranslation = parseMaybeJson(serialized);
        if (containsTranslationErrorMarkers(parsedTranslation)) {
            throw new Error('上游翻译返回包含错误段落（terminated），将自动重试');
        }

        await TranslationJob.update(
            {
                status: 'succeeded',
                finishedAt: new Date(),
                isStructured: Boolean(result.isStructured),
                translation: serialized,
                sourceText: result.sourceText ? String(result.sourceText) : null,
                providerId: result.providerId ? String(result.providerId) : null,
                model: result.model ? String(result.model) : null,
                targetLanguage: result.targetLanguage ? String(result.targetLanguage) : null,
                sourceHash: result.sourceHash ? String(result.sourceHash) : null,
                error: null,
                nextRunAt: null,
                usedFallback: Boolean(result.usedFallback),
            },
            { where: { id: jobId } }
        );
    }
}

function freshStartedAtOr(existingStartedAt, fallbackStartedAt) {
    return existingStartedAt || fallbackStartedAt || new Date();
}

const instance = new TranslationJobsService();
module.exports = instance;
// 仅供测试使用
module.exports._internal = {
    isRetryableError,
    computeBackoffMs,
    containsTranslationErrorMarkers,
    clamp,
    getJobMaxAttempts,
    getJobTimeoutMs,
    getInitialNextRunAt,
    shouldReuseInFlightJob,
    JOB_ORDER,
    buildClaimPendingJobsSql,
};
