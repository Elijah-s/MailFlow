const { Op } = require('sequelize');
const { TranslationJob, sequelize } = require('../models');
const translationService = require('./translationService');
const workloadScheduler = require('./workloadScheduler');
const { createExecutionControl, isRetryableProviderError: isRetryableError } = require('./aiProviderGateway');
const {
    hashTranslationText,
    isValidTranslationPayload,
    isMatchingActiveJob,
    resolveUsableTranslation,
} = require('../utils/translationReuse');

const JOB_POLL_INTERVAL_MS = Number.parseInt(process.env.TRANSLATION_JOB_POLL_INTERVAL_MS || '3000', 10);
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
// 后台预翻译连续失败后的冷却窗口与阶梯退避（仅限 force=false，防止坏邮件每 30 分钟死循环重排）
const BACKGROUND_FAILURE_COOLDOWN_WINDOW_MS = 24 * 60 * 60 * 1000;
const BACKGROUND_FAILURE_COOLDOWN_STEPS_MS = [
    30 * 60 * 1000,       // 第 1 次失败后冷却 30 分钟
    2 * 60 * 60 * 1000,   // 第 2 次失败后冷却 2 小时
    24 * 60 * 60 * 1000,  // 第 3 次及以上失败后冷却 24 小时
];

// Never forward a provider's free text, code or class name to the job log.
function translationFailureCode(error) {
    const message = String(error?.message || '');
    const status = Number(error?.status || error?.statusCode || error?.response?.status);
    if (error?.code === 'AI_EXECUTION_DEADLINE' || error?.code === 'ETIMEDOUT' || error?.name === 'TimeoutError'
        || /timeout|timed out|超时/i.test(message)) return 'TIMEOUT';
    if (/insufficient balance|余额不足/i.test(message)) return 'INSUFFICIENT_BALANCE';
    if (/invalid_api_key|incorrect api key|API Key 未配置/i.test(message)) return 'INVALID_API_KEY';
    if (/model_not_found/i.test(message)) return 'MODEL_NOT_FOUND';
    if (/translation service not initialized/i.test(message)) return 'PROVIDER_NOT_INITIALIZED';
    if (/未配置翻译服务商/.test(message)) return 'PROVIDER_NOT_CONFIGURED';
    if (/邮件没有可翻译的内容|邮件主题为空/.test(message)) return 'EMPTY_SOURCE';
    if (/empty response|invalid response format|翻译返回空/i.test(message)) return 'EMPTY_RESPONSE';
    if (status === 429 || /\b429\b|rate limit/i.test(message)) return 'RATE_LIMITED';
    if ((status >= 500 && status < 600) || /\b5\d\d\b/.test(message)) return 'UPSTREAM_5XX';
    if (error?.code === 'AI_TRANSLATION_FORMAT' || error instanceof SyntaxError) return 'INVALID_RESPONSE';
    if (/fetch failed|ECONNRESET|ENOTFOUND/i.test(message)) return 'NETWORK_ERROR';
    return 'UNKNOWN_ERROR';
}

function computeBackgroundFailureCooldownMs(recentFailureCount) {
    const count = Number.parseInt(String(recentFailureCount || 0), 10);
    if (!Number.isFinite(count) || count <= 0) return 0;
    const index = Math.min(count - 1, BACKGROUND_FAILURE_COOLDOWN_STEPS_MS.length - 1);
    return BACKGROUND_FAILURE_COOLDOWN_STEPS_MS[index];
}

const JOB_ORDER = [
    ['force', 'DESC'],
    ['nextRunAt', 'ASC'],
    ['updatedAt', 'ASC'],
    ['id', 'ASC'],
];

function buildClaimPendingJobsSql(tableName = 'TranslationJobs') {
    return `
        WITH candidates AS (
            SELECT job."id"
            FROM "${tableName}" AS job
            INNER JOIN "Emails" AS email ON email."id" = job."emailId"
            INNER JOIN "MailAccounts" AS account
                ON account."id" = email."accountId"
               AND account."removedAt" IS NULL
            WHERE job."status" IN ('queued', 'retrying')
              AND (job."nextRunAt" IS NULL OR job."nextRunAt" <= :now)
            ORDER BY job."force" DESC, job."nextRunAt" ASC NULLS FIRST, job."updatedAt" ASC, job."id" ASC
            LIMIT :limit
            FOR UPDATE OF job SKIP LOCKED
        )
        UPDATE "${tableName}" AS job
        SET "status" = 'running',
            "startedAt" = :startedAt,
            "executionGeneration" = job."executionGeneration" + 1,
            "leaseExpiresAt" = clock_timestamp() + (CASE WHEN job."force" THEN :fgMs
                WHEN job."type" = 'subject' THEN :subjectMs ELSE :bodyMs END + 15000) * interval '1 millisecond',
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
    return !options.force;
}

function getInitialNextRunAt(options = {}, now = new Date()) {
    return options.force ? new Date(0) : now;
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
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
        try {
            return JSON.parse(trimmed);
        } catch {
            return trimmed;
        }
    }
    return trimmed;
}

class TranslationJobsService {
    constructor() {
        this._timer = null;
        this._executions = new Set();
        this._stopping = false;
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
            await this._recoverStaleRunningJobs();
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
                await this.requeueJob(job.id, '检测到历史翻译结果包含错误段落，将自动重试', job.executionGeneration);
            }
        } catch (err) {
            const msg = String(err?.message || err || '');
            if (msg.includes('does not exist')) return;
            console.error('[TranslationJob] Requeue invalid succeeded jobs error:', msg);
        }
    }

    async requeueJob(jobId, reason, expectedGeneration) {
        const id = Number.parseInt(String(jobId || ''), 10);
        if (!Number.isFinite(id) || id <= 0) return false;

        const job = await TranslationJob.findByPk(id);
        if (!job || job.status !== 'succeeded' || (expectedGeneration != null && expectedGeneration !== job.executionGeneration)) return false;
        const original = { id, status: 'succeeded', executionGeneration: job.executionGeneration };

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
                { where: original }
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
            { where: original }
        );
        return updated > 0;
    }

    start() {
        this._stopping = false;
        if (this._timer) return;
        this._timer = setInterval(() => {
            this.tick().catch(err => console.error('[TranslationJob] Tick error:', err?.message || err));
        }, Math.max(250, JOB_POLL_INTERVAL_MS));
    }

    async stop() {
        this._stopping = true;
        clearInterval(this._timer);
        this._timer = null;
        for (const entry of this._executions.values()) entry.controller.abort();
        if (this._pendingTick) await this._pendingTick.catch(() => {});
        await Promise.allSettled([...this._executions.values()].map(entry => entry.promise));
    }

    async enqueueEmailTranslation(emailId, options = {}) {
        const id = Number.parseInt(String(emailId || ''), 10);
        if (!Number.isFinite(id) || id <= 0) throw new Error('Invalid emailId');
        const email = await translationService._internal.loadOperationalEmailForTranslation(id, {
            attributes: ['id', 'subject', 'body', 'htmlBody', 'accountId'],
        });

        const now = new Date();
        const force = Boolean(options.force);
        const type = options.type === 'subject' ? 'subject' : 'body';
        // Enforce strict type/mode symmetry: body is always structured, subject is always simple.
        const simple = type === 'subject';
        const isStructured = type === 'body';

        const targetLanguage = translationService.getTargetLanguage();
        const currentText = type === 'subject'
            ? String(email?.subject || '').trim()
            : translationService.getTranslationInput(email);
        const currentSourceHash = currentText ? hashTranslationText(currentText) : null;

        // 非强制任务复用匹配当前目标语言、正文哈希与模式的 in-flight 任务；强制任务需要独立排队。
        if (shouldReuseInFlightJob({ force })) {
            const matchingInFlight = await this.getLatestMatchingInFlightJob(id, type, {
                targetLanguage,
                sourceHash: currentSourceHash,
            });
            if (matchingInFlight) return matchingInFlight;
        }

        // 非强制模式下，检查是否已有适用于当前正文和目标语言的成功翻译结果
        if (!force && currentSourceHash) {
            const succeededCandidates = typeof TranslationJob.findAll === 'function'
                ? await TranslationJob.findAll({
                    where: {
                        emailId: id,
                        type,
                        status: 'succeeded',
                        translation: { [Op.ne]: null },
                    },
                    order: [['updatedAt', 'DESC'], ['id', 'DESC']],
                    limit: 10,
                })
                : [];

            for (const candidate of succeededCandidates) {
                const resolved = resolveUsableTranslation({
                    email,
                    type,
                    targetLanguage,
                    candidate,
                    currentText,
                    currentSourceHash,
                });
                if (resolved.usable) {
                    return candidate;
                }
            }
        }

        // 非强制模式下，检查不可恢复错误与近期连续失败冷却期（避免预翻译每 30 分钟死循环入队）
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
            if (recentFailed) {
                const failedBecauseEmptyBody = (recentFailed.error || '').includes('邮件没有可翻译的内容');
                // 正文已回填（当前正文非空）时，允许跳过旧的“无正文”失败记录
                if (failedBecauseEmptyBody && currentText.length > 0) {
                    // allow creating a new job
                } else if (NON_RETRYABLE_ERRORS.some(k => (recentFailed.error || '').includes(k))) {
                    return recentFailed;
                } else {
                    const lastFailedAt = new Date(recentFailed.finishedAt || recentFailed.updatedAt || recentFailed.createdAt || 0).getTime();
                    if (Number.isFinite(lastFailedAt) && lastFailedAt > 0) {
                        const windowStart = new Date(now.getTime() - BACKGROUND_FAILURE_COOLDOWN_WINDOW_MS);
                        const recentFailureCount = typeof TranslationJob.count === 'function'
                            ? await TranslationJob.count({
                                where: {
                                    emailId: id,
                                    type,
                                    force: false,
                                    status: 'failed',
                                    updatedAt: { [Op.gte]: windowStart },
                                },
                            })
                            : 1;
                        const cooldownMs = computeBackgroundFailureCooldownMs(Math.max(1, recentFailureCount));
                        if (now.getTime() - lastFailedAt < cooldownMs) {
                            return recentFailed;
                        }
                    }
                }
            }
        }

        const created = await TranslationJob.create({
            emailId: id,
            type,
            status: 'queued',
            force,
            simple,
            isStructured,
            targetLanguage,
            sourceHash: currentSourceHash,
            sourceText: currentText || null,
            attempts: 0,
            maxAttempts: getJobMaxAttempts({ force, simple, type }),
            nextRunAt: getInitialNextRunAt({ force }, now),
        });
        if (this._timer) {
            setImmediate(() => {
                this.tick().catch(err => console.error('[TranslationJob] Wake tick error:', err?.message || err));
            });
        }
        return created;
    }

    async getJob(jobId) {
        const id = Number.parseInt(String(jobId || ''), 10);
        if (!Number.isFinite(id) || id <= 0) return null;
        const meta = await TranslationJob.findByPk(id, { attributes: ['id','emailId','status','type','attempts','maxAttempts',
            'startedAt','finishedAt','nextRunAt','error','isStructured','sourceHash','targetLanguage','executionGeneration'] });
        if (meta?.status !== 'succeeded') return meta;
        const complete = await TranslationJob.findOne({ where: { id, status: 'succeeded', executionGeneration: meta.executionGeneration } });
        if (complete) return complete;
        // Recovery can requeue a historical invalid result between the two reads.
        return TranslationJob.findByPk(id, { attributes: ['id','emailId','status','type','attempts','maxAttempts',
            'startedAt','finishedAt','nextRunAt','error','isStructured','sourceHash','targetLanguage','executionGeneration'] });
    }

    async getLatestMatchingInFlightJob(emailId, type = 'body', { targetLanguage, sourceHash } = {}) {
        const id = Number.parseInt(String(emailId || ''), 10);
        if (!Number.isFinite(id) || id <= 0) return null;
        const normalizedType = type === 'subject' ? 'subject' : 'body';
        const safeLang = String(targetLanguage || translationService.getTargetLanguage());

        const candidates = typeof TranslationJob.findAll === 'function'
            ? await TranslationJob.findAll({
                where: {
                    emailId: id,
                    type: normalizedType,
                    status: { [Op.in]: ['queued', 'running', 'retrying'] },
                },
                order: [['updatedAt', 'DESC'], ['id', 'DESC']],
                limit: 10,
            })
            : [];

        for (const candidate of candidates) {
            if (isMatchingActiveJob(candidate, {
                type: normalizedType,
                targetLanguage: safeLang,
                sourceHash,
            })) {
                return candidate;
            }
        }
        return null;
    }

    async getLatestJobForEmail(emailId, type = 'body', options = {}) {
        const id = Number.parseInt(String(emailId || ''), 10);
        if (!Number.isFinite(id) || id <= 0) return null;
        const normalizedType = type === 'subject' ? 'subject' : 'body';
        const inFlightOnly = Boolean(options.inFlightOnly);
        if (inFlightOnly && options.sourceHash !== undefined) {
            return this.getLatestMatchingInFlightJob(id, normalizedType, {
                targetLanguage: options.targetLanguage,
                sourceHash: options.sourceHash,
            });
        }
        return TranslationJob.findOne({
            where: {
                emailId: id,
                type: normalizedType,
                ...(inFlightOnly ? { status: { [Op.in]: ['queued', 'running', 'retrying'] } } : {}),
            },
            order: [['updatedAt', 'DESC'], ['id', 'DESC']],
        });
    }

    async tick() {
        if (this._stopping || this._pendingTick) return this._pendingTick;
        this._pendingTick = this._tick().finally(() => { this._pendingTick = null; });
        return this._pendingTick;
    }

    async _tick() {
        if (this._running) return;
        this._running = true;

        try {
            if (!(await this._ensureDbReady())) return;

            // 检测卡死任务：running 且 startedAt 超过阈值
            await this._recoverStaleRunningJobs();

            const maxConc = clamp(JOB_CONCURRENCY, 1, 4);
            if (this._executions.size >= maxConc || this._stopping) return;

            const now = new Date();
            const limit = maxConc - this._executions.size;

            const claim = await this._claimPendingJobs(limit, now);

            for (const job of claim.jobs) {
                const controller = new AbortController();
                if (this._stopping) controller.abort();
                const entry = { controller };
                this._executions.add(entry);
                entry.promise = this._runJob(job, { alreadyClaimed: claim.alreadyClaimed, signal: controller.signal })
                    .catch(err => console.error('[TranslationJob] Job run error:', err.code || err.name))
                    .finally(() => this._executions.delete(entry));
            }
        } finally {
            this._running = false;
        }
    }

    async _claimPendingJobs(limit, now = new Date()) {
        if (sequelize.getDialect && sequelize.getDialect() === 'postgres') {
            const [rows] = await sequelize.query(buildClaimPendingJobsSql(TranslationJob.tableName), {
                replacements: { limit, now, startedAt: now, fgMs: getJobTimeoutMs({ force: true }),
                    subjectMs: getJobTimeoutMs({ type: 'subject' }), bodyMs: getJobTimeoutMs({ type: 'body' }) },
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

    async _recoverStaleRunningJobs() {
        // Null leases can only belong to the drained, pre-migration runtime.
        const now = new Date();
        const dbNow = sequelize.getDialect() === 'postgres' ? sequelize.literal('clock_timestamp()') : now;
        await TranslationJob.update({ status: 'queued', nextRunAt: now, startedAt: null, leaseExpiresAt: null }, {
            where: { status: 'running', [Op.or]: [
                { leaseExpiresAt: { [Op.lte]: dbNow } },
                { leaseExpiresAt: null, [Op.or]: [{ startedAt: null }, { startedAt: { [Op.lt]: new Date(now - JOB_STUCK_THRESHOLD_MS) } }] },
            ] },
        });
    }

    async _runJob(job, options = {}) {
        const timeoutMs = getJobTimeoutMs(job);
        let generation = job.executionGeneration ?? 0;
        if (!options.alreadyClaimed) {
            const [claimed] = await TranslationJob.update({ status: 'running', startedAt: new Date(), error: null,
                executionGeneration: generation + 1, leaseExpiresAt: new Date(Date.now() + timeoutMs + 15000) },
            { where: { id: job.id, executionGeneration: generation, status: { [Op.in]: ['queued', 'retrying'] } } });
            if (!claimed) return;
            generation++;
        }
        const where = { id: job.id, status: 'running', executionGeneration: generation,
            leaseExpiresAt: { [Op.gt]: sequelize.getDialect() === 'postgres' ? sequelize.literal('clock_timestamp()') : new Date() } };
        const started = Date.now();
        const write = async (values, transaction) => {
            const result = await TranslationJob.update({ ...values, leaseExpiresAt: null }, { where, transaction });
            const log = () => require('./runtimeMetrics').emit('translation_latency', { type: job.type, generation,
                status: result[0] ? values.status : 'rejected_late', durationMs: Date.now()-started,
                waitMs: job.nextRunAt ? Math.max(0, started-new Date(job.nextRunAt).getTime()) : null });
            if (transaction) transaction.afterCommit(log);
            else log();
            return result;
        };
        const control = createExecutionControl({ signal: options.signal, deadline: Date.now() + timeoutMs });
        const type = job.type === 'subject' ? 'subject' : 'body';
        try {
            control.check();
            const { result, values } = await this._executeTranslation(job, type, job.emailId, control);
            control.check();
            for (let pass = 0; ; pass++) {
                try {
                    await this._commitResult({ result, values, job, type, write, control });
                    break;
                } catch (error) {
                    if (pass || !['40001','40P01','55P03'].includes(error.original?.code)) throw error;
                    control.check();
                }
            }
        } catch (error) {
            const err = control.signal.aborted ? control.signal.reason : error;
            const busy = workloadScheduler.isBusyError(err);
            if (busy || options.signal?.aborted) {
                await write({ status: 'queued', nextRunAt: new Date(Date.now() + (busy ? JOB_ADMISSION_DEFER_DELAY_MS : 0)),
                    startedAt: null, finishedAt: null, error: busy ? err.code + ':' + (err.reason || 'busy') : null });
                return;
            }
            const attempts = Number(job.attempts || 0) + 1;
            const retry = (err.code === 'AI_EXECUTION_DEADLINE' || isRetryableError(err)) && attempts < (job.maxAttempts || getJobMaxAttempts(job));
            console.warn(`[TranslationJob] jobId=${Number(job.id)} type=${type} status=${retry ? 'retrying' : 'failed'} attempt=${attempts} code=${translationFailureCode(err)}`);
            await write({ status: retry ? 'retrying' : 'failed', attempts,
                error: err.code === 'AI_EXECUTION_DEADLINE' ? '翻译任务超时' :
                    (String(err.message).match(/邮件没有可翻译的内容|Insufficient Balance|余额不足|invalid_api_key|model_not_found/i)?.[0] || '翻译任务失败'),
                nextRunAt: retry ? new Date(Date.now() + computeBackoffMs(attempts)) : null,
                finishedAt: retry ? null : new Date() });
        } finally { control.dispose(); }
    }

    async _commitResult({ result, values, job, type, write, control }) {
        return sequelize.transaction(async transaction => {
            const email = await translationService._internal.loadOperationalEmailForTranslation(job.emailId, {
                transaction, attributes: type === 'subject' ? ['id','subject'] : ['id','body','htmlBody'],
            });
            const current = type === 'subject' ? String(email.subject || '').trim() : translationService.getTranslationInput(email);
            if (!current || result.sourceHash !== hashTranslationText(current) || (job.sourceHash && job.sourceHash !== result.sourceHash)
                || result.targetLanguage !== translationService.getTargetLanguage() || (job.targetLanguage && job.targetLanguage !== result.targetLanguage)) {
                throw new Error('Translation source changed');
            }
            control.check();
            const [owned] = await write(values, transaction);
            if (!owned || result.cached) return;
            const cacheKey = translationService.buildTranslationCacheKey({ sourceHash: result.sourceHash, targetLanguage: result.targetLanguage, type });
            await translationService.saveTranslationCache({ ...result, emailId: job.emailId, cacheKey, transaction });
            control.check();
        });
    }

    async _executeTranslation(job, type, emailId, control) {
        const workloadFeature = job.force
            ? 'translation_job_foreground'
            : 'translation_job_background';

        const expectedStructured = type === 'body';
        const translateArgs = {
            emailId,
            force: Boolean(job.force),
            simple: !expectedStructured,
            type,
            workloadFeature, signal: control.signal, deadline: control.deadline, deferCache: true,
        };

        if (type === 'subject') {
            const email = await translationService._internal.loadOperationalEmailForTranslation(emailId, { attributes: ['id', 'subject'] });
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
        if (!isValidTranslationPayload(parsedTranslation, { isStructured: expectedStructured })) {
            throw new Error('上游翻译返回无效或包含错误段落（terminated），将自动重试');
        }

        return { result, values: {
                status: 'succeeded',
                finishedAt: new Date(),
                isStructured: expectedStructured,
                translation: serialized,
                sourceText: result.sourceText ? String(result.sourceText) : null,
                providerId: result.providerId ? String(result.providerId) : null,
                model: result.model ? String(result.model) : null,
                targetLanguage: result.targetLanguage ? String(result.targetLanguage) : null,
                sourceHash: result.sourceHash ? String(result.sourceHash) : null,
                error: null,
                nextRunAt: null,
                usedFallback: Boolean(result.usedFallback),
        } };
    }
}

const instance = new TranslationJobsService();
module.exports = instance;
// 仅供测试使用
module.exports._internal = {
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
};
