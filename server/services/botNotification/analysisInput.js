const crypto = require('crypto');
const { assignOpaqueIds } = require('./batchEmailOrder');

const { getEmailThreadsForSeeds } = require('../emailThreadService');
const {
    buildThreadItems,
    buildThreadHash,
    buildThreadSummaryCacheKey,
    readThreadSummaryCaches,
    _internal: threadSummaryInternal,
} = require('../threadSummary');

const ANALYSIS_INPUT_VERSION = 'v1';
const MAX_SUBJECT_CHARS = 240;
const MAX_EMAIL_BODY_CHARS = 3000;
const MAX_HISTORY_EMAILS_PER_THREAD = 50;
const MAX_HISTORY_EMAILS_PER_JOB = 2000;
const MAX_HISTORY_CHARS_PER_THREAD = 6000;
const MAX_HISTORY_CHARS_PER_JOB = 120000;
const MAX_HISTORY_EXCERPT_EMAILS = 2;
const MAX_HISTORY_EXCERPT_CHARS = 1200;
const MAX_THREAD_CONTEXT_CHARS = 7000;
const MAX_JOB_INPUT_CHARS = 4000000;
const DEFAULT_THREAD_QUERY_BUDGET_MS = 5000;

function sha256(value) {
    return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest('hex');
}

function plainObject(value) {
    return value?.toJSON ? value.toJSON() : value;
}

function positiveInteger(value) {
    const number = Number(value);
    return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function uniquePositiveIntegers(values) {
    return Array.from(new Set((values || []).map(positiveInteger).filter(Boolean)));
}

function getEventEmailId(event) {
    return positiveInteger(event?.emailId);
}

function getEventOccurredAt(event) {
    const value = event?.occurredAt || event?.createdAt || event?.eventAt;
    const timestamp = value ? new Date(value).getTime() : NaN;
    return Number.isFinite(timestamp) ? timestamp : null;
}

function getEventId(event) {
    const value = event?.id;
    return value == null ? '' : String(value);
}

function stableTimestamp(value) {
    const timestamp = value ? new Date(value).getTime() : NaN;
    return Number.isFinite(timestamp) ? timestamp : Number.POSITIVE_INFINITY;
}

function normalizeWhitespace(value) {
    return String(value || '')
        // eslint-disable-next-line no-control-regex -- intentionally normalizes control characters from untrusted mail
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function redactSensitiveText(value, maxChars) {
    const text = normalizeWhitespace(value)
        .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+/gi, '[邮箱]')
        .replace(/\b(?:https?:\/\/|ftp:\/\/|www\.)[^\s<>"']+/gi, '[链接]')
        .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[电话]')
        .replace(/(?<!\d)(?:\+?\d{1,3}[ -]?)?(?:\(?\d{2,4}\)?[ -]?)\d{3,4}[ -]\d{4}(?!\d)/g, '[电话]')
        .replace(/((?:订单|订单号|单号|账号|账户|编号|工单|order|account|ticket|transaction|reference|ref)\s*(?:号|number|#|:|：|-)?\s*)[#:]?[A-Z0-9][A-Z0-9_-]{5,}/gi, '$1[标识]')
        .replace(/\b(?=[A-Z0-9_-]{12,}\b)(?=(?:[A-Z0-9_-]*[A-Z]){2})[A-Z0-9_-]+\b/gi, '[长标识]')
        .replace(/(?<![\dA-Z_-])\d{8,}(?![\dA-Z_-])/gi, '[长标识]');

    const max = Math.max(1, Number(maxChars) || MAX_EMAIL_BODY_CHARS);
    if (Array.from(text).length <= max) return text;
    return `${Array.from(text).slice(0, max).join('').trim()}...`;
}

function sortItems(items) {
    return [...(items || [])].sort((left, right) => {
        const timeDifference = stableTimestamp(left.receivedAt) - stableTimestamp(right.receivedAt);
        if (timeDifference !== 0) return timeDifference;
        return Number(left.id || 0) - Number(right.id || 0);
    });
}

function getThreadId(thread, opaqueIds) {
    const firstOpaqueId = opaqueIds
        .map(value => Number(String(value).slice(1)))
        .filter(Number.isFinite)
        .sort((left, right) => left - right)[0];
    return `t${String(firstOpaqueId || 0).padStart(4, '0')}`;
}

function getCachePayload(cacheMap, cacheKey) {
    if (!cacheMap) return null;
    if (cacheMap instanceof Map) return cacheMap.get(cacheKey) || null;
    return cacheMap[cacheKey] || null;
}

function normalizeSummaryContext(payload) {
    if (!payload) return null;
    const overviewZh = redactSensitiveText(payload.overviewZh, 420);
    if (!overviewZh) return null;
    return {
        overviewZh,
        previousActions: (Array.isArray(payload.previousActions) ? payload.previousActions : [])
            .slice(0, 4)
            .map(item => redactSensitiveText(item, 240))
            .filter(Boolean),
        pendingItems: (Array.isArray(payload.pendingItems) ? payload.pendingItems : [])
            .slice(0, 4)
            .map(item => redactSensitiveText(item, 240))
            .filter(Boolean),
    };
}

function buildHistoryExcerpts(historyItems) {
    return sortItems(historyItems)
        .slice(-MAX_HISTORY_EXCERPT_EMAILS)
        .map(item => ({
            direction: item.direction === 'outgoing' ? '客服回复' : '用户来信',
            receivedAt: item.receivedAt,
            subject: redactSensitiveText(item.subject, MAX_SUBJECT_CHARS),
            visibleText: redactSensitiveText(item.text, MAX_HISTORY_EXCERPT_CHARS),
        }));
}

function countContextChars(context) {
    return JSON.stringify(context || '').length;
}

function normalizeArguments(input, options) {
    if (Array.isArray(input)) return { ...options, emailIds: input };
    const value = input || {};
    const batch = value.batch || {};
    const job = value.job || {};
    const events = value.events || batch.events || job.events || [];
    return {
        ...value,
        ...options,
        emailIds: value.emailIds || batch.emailIds || job.emailIds || events.map(getEventEmailId) || [],
        windowStartedAt: value.windowStartedAt || batch.windowStartedAt || job.windowStartedAt,
        accountId: value.accountId || batch.accountId || job.accountId,
        events,
    };
}

async function resolveBatchEvents(args) {
    if (args.events.length > 0) return args.events;
    const eventModel = args.models?.BotNotificationEvent;
    const batchId = positiveInteger(args.batch?.id || args.job?.batchId);
    if (!eventModel?.findAll || !batchId) return [];
    return eventModel.findAll({
        attributes: ['emailId', 'occurredAt', 'id'],
        where: { batchId },
        order: [['occurredAt', 'ASC'], ['id', 'ASC']],
    });
}

function buildStableEmailOrder(threads, batchIds, events) {
    const eventOrder = new Map();
    for (const event of events || []) {
        const emailId = getEventEmailId(event);
        if (emailId) {
            eventOrder.set(emailId, {
                occurredAt: getEventOccurredAt(event),
                eventId: getEventId(event),
            });
        }
    }

    const records = [];
    const seen = new Set();
    for (const thread of threads) {
        for (const email of thread.emails || []) {
            const plain = plainObject(email);
            const emailId = positiveInteger(plain?.id);
            if (!emailId || !batchIds.has(emailId) || seen.has(emailId)) continue;
            seen.add(emailId);
            records.push({
                emailId,
                email: plain,
                occurredAt: eventOrder.get(emailId)?.occurredAt ?? stableTimestamp(plain.receivedAt),
                eventId: eventOrder.get(emailId)?.eventId || '',
            });
        }
    }
    return assignOpaqueIds(records);
}

function buildEmailInput(item, opaqueId, threadId) {
    const source = threadSummaryInternal.buildVisibleTextDetails(item);
    const summaryItem = buildThreadItems([item])[0] || {
        subject: item.subject || '',
        text: source.text,
    };
    const subject = redactSensitiveText(summaryItem.subject, MAX_SUBJECT_CHARS);
    const visibleText = redactSensitiveText(summaryItem.text, MAX_EMAIL_BODY_CHARS);
    return {
        opaqueId,
        threadId,
        subject,
        visibleText,
        readable: subject.length >= 2 || visibleText.length >= 3,
        truncation: {
            body: Boolean(source.truncated),
            subject: Array.from(String(summaryItem.subject || '')).length > MAX_SUBJECT_CHARS,
        },
    };
}

function stableInputSnapshot({ emails }) {
    return {
        version: ANALYSIS_INPUT_VERSION,
        emails: emails.map(({ opaqueId, subject, visibleText, historyContext }) => ({
            opaqueId,
            subject,
            visibleText,
            historyContext,
        })),
    };
}

/**
 * Build provider-safe, cache-only context for one persisted bot batch.
 * The returned structure intentionally contains opaque IDs only; database IDs
 * are used transiently to join rows and calculate the content-addressed cache.
 */
async function buildAnalysisInputInternal(input, options = {}) {
    const args = normalizeArguments(input, options);
    args.events = await resolveBatchEvents(args);
    if (args.emailIds.length === 0) {
        args.emailIds = args.events.map(getEventEmailId).filter(Boolean);
    }
    const emailIds = uniquePositiveIntegers(args.emailIds);
    const batchIds = new Set(emailIds);
    const windowStartedAt = args.windowStartedAt ? new Date(args.windowStartedAt) : null;
    const windowStartedAtMs = windowStartedAt && Number.isFinite(windowStartedAt.getTime())
        ? windowStartedAt.getTime()
        : null;
    const loader = args.threadLoader || getEmailThreadsForSeeds;
    const loaded = await loader(emailIds, {
        accountId: args.accountId,
        models: args.models,
        emailModel: args.models?.Email,
        attributes: args.attributes,
        batchEmailIds: emailIds,
        windowStartedAt,
        maxEmailsPerThread: MAX_HISTORY_EMAILS_PER_THREAD,
        maxTotalEmails: Math.max(emailIds.length, MAX_HISTORY_EMAILS_PER_JOB + emailIds.length),
        queryBudgetMs: args.queryBudgetMs || DEFAULT_THREAD_QUERY_BUDGET_MS,
    });
    const threadsFromLoader = Array.isArray(loaded) ? loaded : loaded?.threads || [];
    const missingSeedIds = Array.isArray(loaded) ? [] : loaded?.missingSeedIds || [];
    if (missingSeedIds.length > 0) {
        const error = new Error('分析批次包含不存在或不可用的邮件');
        error.code = 'BOT_ANALYSIS_SEED_EMAIL_MISSING';
        throw error;
    }
    const queryBudgetExceeded = Boolean(loaded?.queryBudgetExceeded);
    const historyLoadTruncated = Boolean(loaded?.truncated);

    const eventList = args.events || [];
    if (eventList.some(event => !getEventEmailId(event))) {
        const error = new Error('分析批次事件缺少邮件关联');
        error.code = 'BOT_ANALYSIS_BATCH_EVENT_INCOMPLETE';
        throw error;
    }
    const orderedBatchEmails = buildStableEmailOrder(threadsFromLoader, batchIds, eventList);
    if (orderedBatchEmails.length !== batchIds.size) {
        const error = new Error('分析批次邮件内容不完整');
        error.code = 'BOT_ANALYSIS_BATCH_EMAIL_INCOMPLETE';
        throw error;
    }
    const opaqueByEmailId = new Map(orderedBatchEmails.map(record => [record.emailId, record.opaqueId]));
    const componentRecords = [];
    let historyEmailCount = 0;
    let historyChars = 0;
    let cacheCandidateCount = 0;

    for (const loadedThread of threadsFromLoader) {
        const threadEmails = (loadedThread.emails || []).map(plainObject).filter(Boolean);
        const batchEmails = threadEmails.filter(email => batchIds.has(positiveInteger(email.id)));
        const historyEmails = threadEmails.filter(email => {
            const emailId = positiveInteger(email.id);
            const receivedAt = new Date(email.receivedAt || '').getTime();
            return !batchIds.has(emailId)
                && Number.isFinite(receivedAt)
                && windowStartedAtMs != null
                && receivedAt < windowStartedAtMs;
        });
        const historyItems = sortItems(buildThreadItems(historyEmails));
        const tooManyHistory = queryBudgetExceeded
            || historyLoadTruncated
            || Boolean(loadedThread.truncated)
            || historyItems.length > MAX_HISTORY_EMAILS_PER_THREAD;
        const fullHistoryItems = historyItems.slice(-MAX_HISTORY_EMAILS_PER_THREAD);
        const summaryItems = tooManyHistory ? [] : fullHistoryItems;
        const summaryChars = summaryItems.reduce((total, item) => total + item.subject.length + item.text.length, 0);
        const overThreadBudget = summaryChars > MAX_HISTORY_CHARS_PER_THREAD;
        const canUseCache = summaryItems.length > 0 && !tooManyHistory && !overThreadBudget;
        let cacheKey = null;
        if (canUseCache) {
            cacheCandidateCount += 1;
            cacheKey = buildThreadSummaryCacheKey(buildThreadHash(summaryItems));
        }

        const record = {
            loadedThread,
            batchEmails,
            historyItems,
            summaryItems,
            cacheKey,
            threadTruncated: tooManyHistory,
            overThreadBudget,
            historyChars: summaryChars,
        };
        componentRecords.push(record);
        historyEmailCount += historyItems.length;
        historyChars += summaryChars;
    }

    const cacheKeys = componentRecords.map(record => record.cacheKey).filter(Boolean);
    const cacheReader = args.cacheReader || readThreadSummaryCaches;
    const cacheMap = cacheKeys.length > 0
        ? await cacheReader(cacheKeys, {
            cacheModel: args.cacheModel || args.models?.ThreadSummaryCache,
            now: args.now || new Date(),
        })
        : new Map();
    const opaqueThreadRecords = [];
    const emailInputs = [];
    let historyCacheHits = 0;
    let historyTruncatedThreads = 0;
    const historyBudgetExceeded = historyLoadTruncated
        || historyEmailCount > MAX_HISTORY_EMAILS_PER_JOB
        || historyChars > MAX_HISTORY_CHARS_PER_JOB;

    for (const record of componentRecords) {
        const opaqueIds = record.batchEmails
            .map(email => opaqueByEmailId.get(positiveInteger(email.id)))
            .filter(Boolean);
        if (opaqueIds.length === 0) continue;
        const threadId = getThreadId(record.loadedThread, opaqueIds);
        for (const email of record.batchEmails) {
            const opaqueId = opaqueByEmailId.get(positiveInteger(email.id));
            if (opaqueId) emailInputs.push(buildEmailInput(email, opaqueId, threadId));
        }

        let historySource = 'none';
        let historyContext = null;
        let historyContextTruncated = record.threadTruncated
            || record.overThreadBudget
            || historyBudgetExceeded;
        const withinJobBudget = !historyBudgetExceeded
            && record.historyItems.length <= MAX_HISTORY_EMAILS_PER_THREAD
            && historyChars <= MAX_HISTORY_CHARS_PER_JOB;
        if (withinJobBudget && record.cacheKey) {
            const cachedSummary = normalizeSummaryContext(getCachePayload(cacheMap, record.cacheKey));
            if (cachedSummary) {
                historySource = 'cache_hit';
                historyContext = cachedSummary;
                historyCacheHits += 1;
            }
        }
        if (!historyContext && record.historyItems.length > 0 && !historyBudgetExceeded) {
            historySource = 'recent_excerpt';
            historyContext = { excerpts: buildHistoryExcerpts(record.historyItems) };
            historyContextTruncated = historyContextTruncated || record.historyItems.length > MAX_HISTORY_EXCERPT_EMAILS;
        }
        if (countContextChars(historyContext) > MAX_THREAD_CONTEXT_CHARS) {
            historyContextTruncated = true;
            historyContext = {
                excerpts: buildHistoryExcerpts(record.historyItems).map(item => ({
                    ...item,
                    visibleText: redactSensitiveText(item.visibleText, 600),
                })),
            };
        }
        if (historyContextTruncated) historyTruncatedThreads += 1;
        const threadRecord = {
            threadId,
            emailIds: opaqueIds,
            historySource,
            historyContext,
            historyContextTruncated,
        };
        opaqueThreadRecords.push(threadRecord);
    }

    emailInputs.sort((left, right) => Number(left.opaqueId.slice(1)) - Number(right.opaqueId.slice(1)));
    opaqueThreadRecords.sort((left, right) => left.threadId.localeCompare(right.threadId));
    const totalInputChars = emailInputs.reduce(
        (total, email) => total + email.subject.length + email.visibleText.length,
        0,
    ) + opaqueThreadRecords.reduce((total, thread) => total + countContextChars(thread.historyContext), 0);
    const metadata = {
        emailCount: emailInputs.length,
        threadCount: opaqueThreadRecords.length,
        historyCacheHits,
        cacheCandidateCount,
        historyEmailCount,
        historyChars,
        historyTruncatedThreads,
        historyBudgetExceeded,
        historyLoadTruncated,
        totalInputChars,
        budgets: {
            maxSubjectChars: MAX_SUBJECT_CHARS,
            maxEmailBodyChars: MAX_EMAIL_BODY_CHARS,
            maxHistoryEmailsPerThread: MAX_HISTORY_EMAILS_PER_THREAD,
            maxHistoryEmailsPerJob: MAX_HISTORY_EMAILS_PER_JOB,
            maxHistoryCharsPerThread: MAX_HISTORY_CHARS_PER_THREAD,
            maxHistoryCharsPerJob: MAX_HISTORY_CHARS_PER_JOB,
            maxThreadContextChars: MAX_THREAD_CONTEXT_CHARS,
            maxJobInputChars: MAX_JOB_INPUT_CHARS,
            maxThreadQueryMs: args.queryBudgetMs || DEFAULT_THREAD_QUERY_BUDGET_MS,
        },
        queryCount: loaded?.queryCount,
        queryDurationMs: loaded?.queryDurationMs,
        queryBudgetExceeded,
    };
    if (totalInputChars > MAX_JOB_INPUT_CHARS) {
        const error = new Error('分析输入总字符预算已耗尽');
        error.code = 'BOT_ANALYSIS_INPUT_BUDGET_EXCEEDED';
        throw error;
    }

    const historyByThreadId = new Map(opaqueThreadRecords.map(thread => [thread.threadId, thread.historyContext]));
    const messages = emailInputs.map(email => ({
        ...email,
        historyContext: historyByThreadId.get(email.threadId) || null,
    }));

    const result = {
        version: ANALYSIS_INPUT_VERSION,
        inputHash: null,
        messages,
        emails: messages,
        threads: opaqueThreadRecords,
        metadata,
        senderMembership: orderedBatchEmails.map(({ emailId, opaqueId }) => ({ emailId, opaqueId })),
    };
    result.inputHash = sha256(JSON.stringify(stableInputSnapshot(result)));
    return result;
}

/**
 * Stable analysis-worker boundary. The worker passes the persisted job and
 * batch snapshots plus the model registry; all database access remains inside
 * this builder and its injected services.
 */
async function buildAnalysisInput({ job, batch, models, now, ...input } = {}) {
    return buildAnalysisInputInternal({ ...input, job, batch, models, now });
}

module.exports = {
    ANALYSIS_INPUT_VERSION,
    buildAnalysisInput,
    buildBotNotificationAnalysisInput: buildAnalysisInput,
    redactSensitiveText,
    buildHistoryExcerpts,
    _internal: {
        MAX_SUBJECT_CHARS,
        MAX_EMAIL_BODY_CHARS,
        MAX_HISTORY_EMAILS_PER_THREAD,
        MAX_HISTORY_EMAILS_PER_JOB,
        MAX_HISTORY_CHARS_PER_THREAD,
        MAX_HISTORY_CHARS_PER_JOB,
        MAX_HISTORY_EXCERPT_EMAILS,
        MAX_HISTORY_EXCERPT_CHARS,
        MAX_THREAD_CONTEXT_CHARS,
        MAX_JOB_INPUT_CHARS,
        DEFAULT_THREAD_QUERY_BUDGET_MS,
        sha256,
        normalizeArguments,
        buildAnalysisInputInternal,
        buildStableEmailOrder,
        stableInputSnapshot,
    },
};
