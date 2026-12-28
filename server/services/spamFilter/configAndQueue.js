const fs = require('fs');
const { Email, sequelize } = require('../../models');
const { Op } = require('sequelize');
const {
    automaticSpamEligibility,
    buildSpamFolderWhere,
    SPAM_FOLDER_KEYWORDS,
} = require('../../utils/manualSpamDecision');
const {
    MailAccountLifecycleError,
    buildOperationalEmailWhere,
    findOperationalAccountByPk,
} = require('../mailAccountLifecycleService');
// 复用单一事实源的 ai-config 路径，避免文件迁移后再次漂移（详见 runtimeConfigRepository）
const { CONFIG_FILES } = require('../runtimeConfigRepository');

// AI 配置文件路径（统一走 runtimeConfigRepository.CONFIG_FILES.ai）
const CONFIG_FILE = CONFIG_FILES.ai;

// Bound automatic work so a stale backlog cannot consume an entire provider budget in one pass.
// Set to 0 only when an explicitly unbounded run is required.
const parsedMaxEmailsPerRun = Number.parseInt(String(process.env.SPAM_FILTER_MAX_EMAILS_PER_RUN || ''), 10);
const MAX_EMAILS_PER_RUN = Number.isFinite(parsedMaxEmailsPerRun) && parsedMaxEmailsPerRun >= 0
    ? parsedMaxEmailsPerRun
    : 50;

// 高置信度阈值（达到此值自动恢复到收件箱）
const HIGH_CONFIDENCE_THRESHOLD = 0.8;
// 0.5 及以上、低于 0.8 的合法判定同样恢复，但标注待客服确认（owner decision A）。
const RESTORE_REVIEW_THRESHOLD = 0.5;
// 连续失败达到该次数后暂停该邮件的自动分析，并告警一次。
const SPAM_MAX_FAILURES = 3;
const SPAM_RETRY_BACKOFF_MS = 6 * 60 * 60 * 1000;
// Provider pressure or configuration state is not an analysis failure; these only defer.
const NON_FAILURE_DEFERRAL_REASONS = new Set(['busy', 'disabled', 'not_configured']);

const RESTORE_NOTE_HIGH = confidence => `[系统恢复] 垃圾箱邮件 AI 判定为非垃圾，恢复到收件箱（置信度 ${Math.round(confidence * 100)}%）`;
const RESTORE_NOTE_REVIEW = confidence => `[系统恢复] AI 判断可能是正常邮件（置信度 ${Math.round(confidence * 100)}%），请客服确认`;
// Reasoning models spend output tokens on hidden thinking before the short JSON answer;
// 200 was enough for older models but truncated gemini-3.8-flash and gpt-5.5 from 2026-11.
const SPAM_MAX_TOKENS = 2048;
const DEFERRED_SPAM_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_DEFERRED_SPAM_PER_ACCOUNT = 2000;
const UNSUBSCRIBE_AUTOCORRECT_COOLDOWN_MS = 30 * 60 * 1000;
const UNSUBSCRIBE_AUTOCORRECT_EMAIL_ATTRIBUTES = [
    'id',
    'accountId',
    'folder',
    'subject',
    'from',
    'preview',
    'category',
    'status',
    'handlingStatus',
    'spamAnalyzed',
    'spamAnalysisResult',
];

const activeSpamRuns = new Map();
const deferredSpamEmailIds = new Map();
const lastUnsubscribeAutoCorrectAt = new Map();
let aiConfigCache = { filePath: null, mtimeMs: -1, size: -1, value: null };

function pruneDeferredMap(deferredMap, nowMs = Date.now()) {
    if (!deferredMap || deferredMap.size === 0) return;
    for (const [id, expiresAt] of deferredMap.entries()) {
        if (expiresAt <= nowMs) {
            deferredMap.delete(id);
        }
    }
}

function deferSpamEmail(accountId, emailId) {
    const key = String(accountId);
    const nowMs = Date.now();
    let deferredMap = deferredSpamEmailIds.get(key);
    if (!deferredMap) {
        deferredMap = new Map();
        deferredSpamEmailIds.set(key, deferredMap);
    }
    pruneDeferredMap(deferredMap, nowMs);
    if (deferredMap.has(emailId)) {
        deferredMap.delete(emailId);
    } else if (deferredMap.size >= MAX_DEFERRED_SPAM_PER_ACCOUNT) {
        const oldestKey = deferredMap.keys().next().value;
        if (oldestKey !== undefined) deferredMap.delete(oldestKey);
    }
    deferredMap.set(emailId, nowMs + DEFERRED_SPAM_TTL_MS);
}

function resetAutoCorrectCooldown(accountId = null) {
    if (accountId === null || accountId === undefined) {
        lastUnsubscribeAutoCorrectAt.clear();
        return;
    }
    lastUnsubscribeAutoCorrectAt.delete(String(accountId));
}

function buildSpamRetryDueWhere(now = new Date()) {
    // A row that reached the failure limit stays out of the queue until spamRetryAfter passes.
    return [
        { spamRetryAfter: { [Op.is]: null } },
        { spamRetryAfter: { [Op.lte]: now } },
    ];
}

async function selectPendingSpamEmails(accountId) {
    const key = String(accountId);
    const query = deferredIds => Email.findAll({
        where: {
            accountId,
            spamAnalyzed: { [Op.ne]: true },
            folder: buildSpamFolderWhere(),
            [Op.and]: [automaticSpamEligibility()],
            [Op.or]: buildSpamRetryDueWhere(),
            // In-memory deferrals are retried only after a full cycle (see below).
            ...(deferredIds?.size ? { id: { [Op.notIn]: [...deferredIds.keys()] } } : {}),
        },
        order: [['receivedAt', 'DESC'], ['id', 'DESC']],
        ...(MAX_EMAILS_PER_RUN > 0 ? { limit: MAX_EMAILS_PER_RUN } : {}),
    });
    const deferredIds = deferredSpamEmailIds.get(key);
    pruneDeferredMap(deferredIds);
    if (deferredIds && deferredIds.size === 0) {
        deferredSpamEmailIds.delete(key);
    }
    let emails = await query(deferredIds?.size ? deferredIds : null);
    if (emails.length === 0 && deferredIds?.size) {
        // Retry failures only after the rest of this account's pending queue had a turn.
        deferredIds.clear();
        deferredSpamEmailIds.delete(key);
        emails = await query(null);
    }
    return emails;
}

/**
 * Number of emails currently paused by the failure backoff (failure count at or above the
 * limit and a retry time still in the future).
 */
async function getStuckSpamCount() {
    try {
        return await Email.count({
            where: buildOperationalEmailWhere({
                spamAnalyzed: { [Op.ne]: true },
                spamFailureCount: { [Op.gte]: SPAM_MAX_FAILURES },
                spamRetryAfter: { [Op.gt]: new Date() },
                folder: buildSpamFolderWhere(),
            }),
        });
    } catch (error) {
        console.error('[Spam Filter] Error counting stuck emails:', error.message);
        return 0;
    }
}

/**
 * 获取待分析的垃圾邮件总数
 */
async function getPendingSpamCount() {
    try {
        const count = await Email.count({
            where: buildOperationalEmailWhere({
                spamAnalyzed: { [Op.ne]: true },
                [Op.and]: [automaticSpamEligibility()],
                folder: buildSpamFolderWhere(),
            }),
        });
        return count;
    } catch (error) {
        console.error('[Spam Filter] Error counting pending emails:', error.message);
        return 0;
    }
}

/**
 * A persisted failure streak survives process restarts; the in-memory deferral set does not.
 * Once the last failure is older than the backoff window the email gets another attempt and
 * the streak is cleared, so the next failure is treated as the first one. Emails still inside
 * their backoff keep their streak for the stuck count.
 */
async function releaseExpiredSpamFailures(email) {
    const streak = Number(email?.spamFailureCount) || 0;
    const retryAfter = email?.spamRetryAfter ? new Date(email.spamRetryAfter).getTime() : 0;
    const expired = !retryAfter || retryAfter <= Date.now();
    if (!streak && !email?.spamRetryAfter) return;
    if (!expired) return;
    email.spamFailureCount = 0;
    email.spamRetryAfter = null;
    try {
        await sequelize.query(
            'UPDATE "Emails" SET "spamFailureCount" = 0, "spamRetryAfter" = NULL WHERE "id" = :id',
            { replacements: { id: email.id } },
        );
    } catch (error) {
        console.error(`[Spam Filter] Error releasing failure streak for email ${email.id}:`, error.message);
    }
}

function logDeferredSpamEmail(email, result) {
    console.log('[Spam Filter] Deferred email', {
        emailId: email.id,
        accountId: email.accountId,
        reasonCode: result.reasonCode,
        ...(result.failureKind ? { failureKind: result.failureKind } : {}),
        ...(result.httpStatus ? { httpStatus: result.httpStatus } : {}),
    });
}

function runSpamAccountOnce(accountId, callback) {
    const key = String(accountId);
    const existingRun = activeSpamRuns.get(key);
    if (existingRun) return existingRun;

    const run = Promise.resolve().then(callback);
    activeSpamRuns.set(key, run);
    run.then(
        () => {
            if (activeSpamRuns.get(key) === run) activeSpamRuns.delete(key);
        },
        () => {
            if (activeSpamRuns.get(key) === run) activeSpamRuns.delete(key);
        },
    );
    return run;
}

function isAccountLifecycleStop(error) {
    return error instanceof MailAccountLifecycleError
        || error?.code === 'ACCOUNT_REMOVED'
        || error?.code === 'ACCOUNT_NOT_FOUND';
}

async function refreshOperationalAccount(account) {
    if (!account?.id) return null;
    return findOperationalAccountByPk(account.id);
}

/**
 * 加载 AI 配置（按文件 mtime/size 缓存，避免每次扫描重复同步读盘和 JSON 解析）
 */
function loadConfig() {
    try {
        const stat = fs.statSync(CONFIG_FILE);
        if (
            aiConfigCache.filePath === CONFIG_FILE
            && aiConfigCache.mtimeMs === stat.mtimeMs
            && aiConfigCache.size === stat.size
            && aiConfigCache.value
        ) {
            return aiConfigCache.value;
        }
        const data = fs.readFileSync(CONFIG_FILE, 'utf8');
        const parsed = JSON.parse(data);
        aiConfigCache = {
            filePath: CONFIG_FILE,
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            value: parsed,
        };
        return parsed;
    } catch (error) {
        if (error?.code === 'ENOENT') {
            aiConfigCache = { filePath: null, mtimeMs: -1, size: -1, value: null };
            return { providers: [], featureAssignment: {} };
        }
        console.error('[Spam Filter] Failed to load AI config:', error.message);
    }
    return { providers: [], featureAssignment: {} };
}

/**
 * 获取收件箱文件夹名称
 */
function getInboxFolder(account) {
    // 从账户的 folders 列表中查找收件箱
    const folders = account.folders || [];
    const inboxFolder = folders.find(f =>
        f.toLowerCase() === 'inbox' ||
        f.includes('收件') ||
        f.toLowerCase() === '收件箱'
    );
    return inboxFolder || 'INBOX';
}

function buildNonSpamFolderWhere() {
    return {
        [Op.and]: SPAM_FOLDER_KEYWORDS.map(keyword => ({ [Op.notILike]: `%${keyword}%` })),
    };
}

module.exports = {
    MAX_EMAILS_PER_RUN,
    HIGH_CONFIDENCE_THRESHOLD,
    RESTORE_REVIEW_THRESHOLD,
    SPAM_MAX_FAILURES,
    SPAM_RETRY_BACKOFF_MS,
    NON_FAILURE_DEFERRAL_REASONS,
    RESTORE_NOTE_HIGH,
    RESTORE_NOTE_REVIEW,
    SPAM_MAX_TOKENS,
    DEFERRED_SPAM_TTL_MS,
    MAX_DEFERRED_SPAM_PER_ACCOUNT,
    UNSUBSCRIBE_AUTOCORRECT_COOLDOWN_MS,
    UNSUBSCRIBE_AUTOCORRECT_EMAIL_ATTRIBUTES,
    deferredSpamEmailIds,
    lastUnsubscribeAutoCorrectAt,
    deferSpamEmail,
    resetAutoCorrectCooldown,
    selectPendingSpamEmails,
    getStuckSpamCount,
    getPendingSpamCount,
    releaseExpiredSpamFailures,
    logDeferredSpamEmail,
    runSpamAccountOnce,
    isAccountLifecycleStop,
    refreshOperationalAccount,
    loadConfig,
    getInboxFolder,
    buildNonSpamFolderWhere,
};
