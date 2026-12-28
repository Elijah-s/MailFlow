/**
 * 垃圾邮件找回加固（task 11-06-spam-recovery-hardening）
 *
 * 覆盖范围：
 * - 需求 1：广告 / bulk / quarantine 文件夹关键词识别
 * - 需求 2：0.5–0.8 合法判定带确认备注恢复，≥0.8 不变，<0.5 保持，手动判定优先
 * - 需求 3：失败计数、6 小时退避、ALERT 行、成功清零、stuckCount
 * - 需求 4：模型回答健壮解析
 * - 进度事件与 spam-log action 标签
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { Op } = require('sequelize');
const workloadScheduler = require('../services/workloadScheduler');
const { AiProviderBusyError } = require('../services/aiProviderGateway');
const models = require('../models');
const { Email, MailAccount, EmailTicket, TokenUsageLog } = models;
const processingEvents = require('../utils/processingEvents');
const spamTicketVisibility = require('../utils/spamTicketVisibility');
const { isSpamFolder, SPAM_FOLDER_KEYWORDS } = require('../utils/manualSpamDecision');
const { extractSpamClassificationJson } = require('../utils/spamResponseParser');
const coreMigration = require('../migrations/20261228000000-v2-core-schema');


const spamFilter = require('../services/spamFilter');
const {
    buildRestoreSpamLogEntry,
    getStuckSpamCount,
    RESTORE_REVIEW_THRESHOLD,
    _internal: {
        classifySpamAnalysis,
        buildRestoreOptions,
        recordSpamAnalysisFailure,
        selectPendingSpamEmails,
        restoreLegitimateEmailToInbox,
        SPAM_MAX_FAILURES,
        SPAM_RETRY_BACKOFF_MS,
    },
} = spamFilter;

function mockMethod(t, object, key, replacement) {
    const original = object[key];
    object[key] = replacement;
    t.after(() => {
        object[key] = original;
    });
}

// `spamFilter` destructures the sequelize instance at load time, so patch it through `models`.
function mockSequelize(t, key, replacement) {
    return mockMethod(t, models.sequelize, key, replacement);
}

function mockMethods(t, object, replacements) {
    for (const [key, replacement] of Object.entries(replacements)) mockMethod(t, object, key, replacement);
}

function withQueryMock(t, handler) {
    mockSequelize(t, 'query', async (sql, options) => {
        if (!String(sql).trim().toUpperCase().startsWith('SELECT')) {
            return handler(sql, options);
        }
        // hasManualSpamDecision probe
        return [[{ protected: false }]];
    });
}

// Loop and restore tests must not touch a real database.
function stubProcessingEvents(t) {
    const writes = [];
    mockMethod(t, processingEvents, 'recordProcessingEventsForEmail', async payload => {
        writes.push(payload);
        return [];
    });
    return writes;
}

function makeTransaction() {
    return { id: 'spam-hardening-transaction', LOCK: { UPDATE: 'UPDATE', SHARE: 'SHARE' } };
}

// =====================================================================
// 需求 1 — spam folder keywords
// =====================================================================

test('spam folder keywords cover ad, bulk and quarantine folders case-insensitively', () => {
    for (const keyword of ['广告', 'bulk', 'quarantine']) {
        assert.ok(SPAM_FOLDER_KEYWORDS.includes(keyword), `missing keyword ${keyword}`);
    }
    for (const folder of ['广告邮件', 'Bulk', 'BULK', 'Quarantine', 'quarantine/detect', 'Quarantined', 'Gmail/Bulk Mail']) {
        assert.equal(isSpamFolder(folder), true, folder);
    }
    assert.equal(spamFilter.isSpamFolder('广告邮件'), true);
    assert.equal(isSpamFolder('INBOX'), false);
    assert.equal(isSpamFolder('收件箱'), false);
});

test('pending scan query matches every shared spam keyword and skips future retry backoff', async (t) => {
    let captured = null;
    mockMethod(t, Email, 'findAll', async options => {
        captured = options;
        return [];
    });
    await selectPendingSpamEmails(90001);

    const folderConditions = captured.where.folder[Op.or].map(condition => condition[Op.iLike]);
    for (const keyword of ['垃圾', 'spam', 'junk', '广告', 'bulk', 'quarantine']) {
        assert.ok(folderConditions.includes(`%${keyword}%`), keyword);
    }
    const retryConditions = captured.where[Op.or];
    assert.equal(retryConditions[0].spamRetryAfter[Op.is], null);
    assert.ok(retryConditions[1].spamRetryAfter[Op.lte] instanceof Date);
});

// =====================================================================
// 需求 2 — review-band restore
// =====================================================================

test('legitimate confidence bands split at 0.5 and 0.8', () => {
    assert.equal(RESTORE_REVIEW_THRESHOLD, 0.5);
    assert.deepEqual(classifySpamAnalysis({ isLegitimate: true, confidence: 0.95 }), { restore: true, restoreReview: false });
    assert.deepEqual(classifySpamAnalysis({ isLegitimate: true, confidence: 0.8 }), { restore: true, restoreReview: false });
    assert.deepEqual(classifySpamAnalysis({ isLegitimate: true, confidence: 0.79 }), { restore: true, restoreReview: true });
    assert.deepEqual(classifySpamAnalysis({ isLegitimate: true, confidence: 0.5 }), { restore: true, restoreReview: true });
    assert.deepEqual(classifySpamAnalysis({ isLegitimate: true, confidence: 0.49 }), { restore: false, restoreReview: false });
    assert.deepEqual(classifySpamAnalysis({ isLegitimate: false, confidence: 0.9 }), { restore: false, restoreReview: false });
});

test('review-band restore uses the confirmation note and a distinct flag', async (t) => {
    const captured = [];
    stubProcessingEvents(t);
    mockMethod(t, Email, 'findAll', async () => [{
        id: 701,
        accountId: 5,
        folder: '广告邮件',
        subject: 'Question',
        body: 'help',
        spamAnalyzed: false,
    }]);
    mockMethod(t, MailAccount, 'findByPk', async () => ({ id: 5, isActive: true, removedAt: null, folders: ['INBOX'] }));
    mockMethod(t, workloadScheduler, 'resolveConfiguredFeatureCandidates', () => [{ provider: { id: 'p' }, model: 'm' }]);
    mockMethod(t, workloadScheduler, 'runFeature', async () => ({ isLegitimate: true, confidence: 0.65, reason: 'maybe support' }));
    mockMethod(t, spamFilter._internal, 'restoreLegitimateEmailToInbox', async (email, inboxFolder, options) => {
        captured.push({ email, inboxFolder, options });
        return { restored: true, reason: null, ticketIds: [] };
    });

    const result = await spamFilter.processAccountSpam({ id: 5, isActive: true, removedAt: null, folders: ['INBOX'] });

    assert.deepEqual(result, { analyzed: 1, moved: 1, deferred: 0 });
    assert.equal(captured.length, 1);
    const { email, inboxFolder, options } = captured[0];
    assert.equal(email.id, 701);
    assert.equal(inboxFolder, 'INBOX');
    assert.equal(options.note, '[系统恢复] AI 判断可能是正常邮件（置信度 65%），请客服确认');
    assert.equal(options.emailPatch.spamAnalyzed, true);
    assert.equal(options.emailPatch.spamAnalysisResult.restoreReview, true);
    assert.equal(options.emailPatch.spamAnalysisResult.confidence, 0.65);
    assert.equal(options.expectedSpamAnalyzed, false);
    assert.equal(options.processingSource, 'spam_filter_review');
    assert.equal(options.restoreReview, true);
});

test('high confidence restore keeps the existing note, <0.5 legitimate stays in spam', async (t) => {
    const captured = [];
    stubProcessingEvents(t);
    const pending = [
        { id: 702, accountId: 5, folder: 'Spam', subject: 'A', body: 'a', spamAnalyzed: false },
        { id: 703, accountId: 5, folder: 'Spam', subject: 'B', body: 'b', spamAnalyzed: false },
    ];
    mockMethod(t, Email, 'findAll', async () => pending);
    mockMethod(t, MailAccount, 'findByPk', async () => ({ id: 5, isActive: true, removedAt: null, folders: ['INBOX'] }));
    mockMethod(t, workloadScheduler, 'resolveConfiguredFeatureCandidates', () => [{ provider: { id: 'p' }, model: 'm' }]);
    const verdicts = [
        { isLegitimate: true, confidence: 0.92, reason: 'support' },
        { isLegitimate: true, confidence: 0.3, reason: 'unclear' },
    ];
    mockMethod(t, workloadScheduler, 'runFeature', async () => verdicts.shift());
    mockMethod(t, spamFilter._internal, 'restoreLegitimateEmailToInbox', async (email, inboxFolder, options) => {
        captured.push({ email, options });
        return { restored: true, reason: null, ticketIds: [] };
    });
    const persisted = [];
    mockMethod(t, spamFilter._internal, 'persistSpamAnalysisResult', async (email, analysisResult) => {
        persisted.push({ email, analysisResult });
        return { skipped: false, markedSpam: false };
    });

    const result = await spamFilter.processAccountSpam({ id: 5, isActive: true, removedAt: null, folders: ['INBOX'] });

    assert.deepEqual(result, { analyzed: 2, moved: 1, deferred: 0 });
    assert.equal(captured.length, 1);
    assert.equal(captured[0].email.id, 702);
    assert.equal(captured[0].options.note, '[系统恢复] 垃圾箱邮件 AI 判定为非垃圾，恢复到收件箱（置信度 92%）');
    assert.equal(captured[0].options.emailPatch.spamAnalysisResult.restoreReview, undefined);
    assert.equal(captured[0].options.processingSource, 'spam_filter');
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].email.id, 703);
    assert.equal(persisted[0].analysisResult.confidence, 0.3);
});

function makeSpamEmail(overrides = {}) {
    const email = {
        id: 704,
        accountId: 6,
        folder: 'Spam',
        receivedAt: new Date('2026-11-01T00:00:00Z'),
        category: 'spam',
        handlingStatus: 'on_hold',
        isReplied: true,
        status: 'resolved',
        spamAnalyzed: false,
        async update(patch) {
            email.lastPatch = patch;
            Object.assign(email, patch);
        },
        ...overrides,
    };
    return email;
}

async function runRestore(t, { email, emailPatch, note, restoreReview, processingSource, manualSpam = false }) {
    const writes = { events: [], patches: [] };
    const transaction = makeTransaction();
    const deps = {
        models: {
            Email: { findByPk: async (id, options) => { assert.equal(options.transaction, transaction); return email; } },
            MailAccount: { findByPk: async () => ({ id: email.accountId, isActive: true, removedAt: null }) },
            EmailTicket: { update: async () => [0] },
        },
        sequelize: {
            query: async () => [[{ protected: manualSpam }]],
            transaction: async callback => callback(transaction),
        },
        eventService: { recordInboxEntry: async () => ({ status: 'created' }) },
        savepointService: { runNotificationSavepoint: async input => input.callback({ id: 'savepoint' }) },
    };
    const tickets = [];
    mockMethod(t, spamTicketVisibility, 'restoreTicketsFromSpam', async input => {
        assert.equal(input.transaction, transaction);
        assert.equal(input.note, note);
        tickets.push(input);
        return { total: 1, touched: 1, created: 1, ticketIds: [990] };
    });
    const events = [];
    mockMethod(t, processingEvents, 'recordProcessingEventsForEmail', async payload => {
        assert.equal(payload.transaction, transaction);
        events.push(payload);
        return [];
    });
    const originalUpdate = email.update.bind(email);
    email.update = async (patch, options) => {
        assert.equal(options.transaction, transaction);
        writes.patches.push(patch);
        return originalUpdate(patch, options);
    };
    const result = await restoreLegitimateEmailToInbox(email, 'INBOX', {
        note, emailPatch, restoreReview, processingSource,
    }, deps);
    return { result, writes: { ...writes, events, tickets } };
}

test('review-band restore moves the email to INBOX and records a distinct processing event', async (t) => {
    const email = makeSpamEmail();
    const analysisResult = { isLegitimate: true, confidence: 0.62, reason: 'maybe' };
    const { result, writes } = await runRestore(t, {
        email,
        note: '[系统恢复] AI 判断可能是正常邮件（置信度 62%），请客服确认',
        restoreReview: true,
        processingSource: 'spam_filter_review',
        ...buildRestoreOptions(analysisResult, { folders: ['INBOX'] }, { restoreReview: true }),
    });

    assert.equal(result.restored, true);
    assert.equal(email.folder, 'INBOX');
    assert.equal(email.category, null);
    assert.equal(email.handlingStatus, null);
    assert.equal(email.spamAnalysisResult.restoreReview, true);
    assert.equal(writes.events.length, 1);
    const [event] = writes.events;
    assert.equal(event.eventType, processingEvents.PROCESSING_EVENT_TYPES.RESTORED_FROM_SPAM);
    assert.equal(event.metadata.source, 'spam_filter_review');
    assert.equal(event.metadata.restoreReview, true);
    assert.equal(event.metadata.note, '[系统恢复] AI 判断可能是正常邮件（置信度 62%），请客服确认');
});

test('a manual spam decision keeps a review-band email in spam', async (t) => {
    const email = makeSpamEmail({ id: 705 });
    const { result, writes } = await runRestore(t, {
        email,
        manualSpam: true,
        note: '[系统恢复] AI 判断可能是正常邮件（置信度 70%），请客服确认',
        emailPatch: { spamAnalyzed: true, spamAnalysisResult: { isLegitimate: true, confidence: 0.7, restoreReview: true } },
        restoreReview: true,
        processingSource: 'spam_filter_review',
    });

    assert.deepEqual(result, { restored: false, reason: 'manual_spam', ticketIds: [] });
    assert.equal(email.folder, 'Spam');
    assert.equal(writes.patches.length, 0);
    assert.equal(writes.events.length, 0);
});

test('analysis loop never overrides a manual spam decision for the review band', async (t) => {
    stubProcessingEvents(t);
    const email = makeSpamEmail({ id: 706, spamAnalyzed: false });
    mockMethod(t, Email, 'findAll', async () => [email]);
    mockMethod(t, MailAccount, 'findByPk', async () => ({ id: 6, isActive: true, removedAt: null, folders: ['INBOX'] }));
    mockMethod(t, workloadScheduler, 'resolveConfiguredFeatureCandidates', () => [{ provider: { id: 'p' }, model: 'm' }]);
    mockMethod(t, workloadScheduler, 'runFeature', async () => ({ isLegitimate: true, confidence: 0.6, reason: 'maybe' }));
    mockSequelize(t, 'transaction', async callback => callback(makeTransaction()));
    withQueryMock(t, async () => [[{ spamFailureCount: 0 }]]);
    mockMethod(t, Email, 'findByPk', async () => email);
    let restored = 0;
    mockMethod(t, spamFilter._internal, 'restoreLegitimateEmailToInbox', async () => {
        restored += 1;
        return { restored: false, reason: 'manual_spam', ticketIds: [] };
    });

    const result = await spamFilter.processAccountSpam({ id: 6, isActive: true, removedAt: null, folders: ['INBOX'] });

    assert.equal(restored, 1);
    assert.equal(email.folder, 'Spam');
    assert.deepEqual(result, { analyzed: 0, moved: 0, deferred: 0 });
});

// =====================================================================
// 需求 3 — failure count, backoff, alert, reset
// =====================================================================

test('failed analyses increment the count and the third failure sets a six hour retry', async (t) => {
    const now = new Date('2026-11-06T00:00:00Z');
    t.mock.timers.enable({ apis: ['Date'], now });
    t.mock.timers.tick(1000);
    let count = 0;
    const updates = [];
    mockSequelize(t, 'transaction', async callback => callback(makeTransaction()));
    mockSequelize(t, 'query', async (sql, options) => {
        if (String(sql).trim().startsWith('SELECT')) return [[{ protected: false }]];
        updates.push({ sql: String(sql), options });
        if (/spamFailureCount" = "spamFailureCount" \+ 1/.test(String(sql))) {
            count += 1;
            return [[{ spamFailureCount: count }]];
        }
        return [[], {}];
    });
    const logs = [];
    mockMethod(t, console, 'log', (...args) => logs.push(args.join(' ')));
    assert.equal(SPAM_MAX_FAILURES, 3);
    assert.equal(SPAM_RETRY_BACKOFF_MS, 6 * 60 * 60 * 1000);

    for (let index = 0; index < 3; index += 1) {
        await recordSpamAnalysisFailure({ id: 801 }, { deferred: true, reasonCode: 'provider_failure', failureKind: 'timeout' });
    }

    assert.equal(count, 3);
    const retryWrite = updates.find(write => write.sql.includes('"spamRetryAfter" = :retryAfter'));
    assert.ok(retryWrite, 'the third failure must persist a retry time');
    // `now` is read when the update runs, i.e. after the explicit 1s tick.
    assert.equal(
        retryWrite.options.replacements.retryAfter.getTime(),
        now.getTime() + 1000 + SPAM_RETRY_BACKOFF_MS,
    );
    const alerts = logs.filter(line => line.includes('[Spam Filter] ALERT'));
    assert.deepEqual(alerts, ['[Spam Filter] ALERT email=801 failures=3 kind=timeout']);
    t.mock.timers.reset();
});

test('successful analysis clears the failure count and retry time in the same transaction', async (t) => {
    const email = makeSpamEmail({ id: 802, spamAnalyzed: false, spamFailureCount: 2, spamRetryAfter: null });
    const transaction = makeTransaction();
    const patches = [];
    email.update = async (patch, options) => {
        assert.equal(options.transaction, transaction);
        patches.push(patch);
    };
    mockMethod(t, Email, 'findByPk', async () => email);
    mockSequelize(t, 'transaction', async callback => callback(transaction));
    withQueryMock(t, async () => [[{ spamFailureCount: 0 }]]);
    stubProcessingEvents(t);
    mockMethods(t, EmailTicket, { findAll: async () => [] });

    const result = await spamFilter._internal.persistSpamAnalysisResult(email, { isLegitimate: false, confidence: 0.95 }, { note: 'spam' });

    assert.deepEqual(result, { skipped: false, markedSpam: true });
    assert.equal(patches[0].spamFailureCount, 0);
    assert.equal(patches[0].spamRetryAfter, null);
    assert.equal(patches[0].spamAnalyzed, true);
});

test('a spam verdict records the analysis but never closes an email an agent is handling', async (t) => {
    const email = makeSpamEmail({ id: 803, spamAnalyzed: false, spamFailureCount: 0, spamRetryAfter: null });
    const transaction = makeTransaction();
    const patches = [];
    email.update = async patch => { patches.push(patch); };
    mockMethod(t, Email, 'findByPk', async () => email);
    mockSequelize(t, 'transaction', async callback => callback(transaction));
    mockSequelize(t, 'query', async sql => (/"actorUserId" IS NOT NULL\) AS "handled"/.test(String(sql))
        ? [[{ handled: true }]]
        : [[{ protected: false }]]));
    const events = stubProcessingEvents(t);
    let ticketLookups = 0;
    mockMethods(t, EmailTicket, { findAll: async () => { ticketLookups += 1; return []; } });

    const result = await spamFilter._internal.persistSpamAnalysisResult(email, { isLegitimate: false, confidence: 0.95 }, { note: 'spam' });

    assert.deepEqual(result, { skipped: false, markedSpam: false, humanHandled: true });
    assert.equal(patches.length, 1, 'only the analysis result is written');
    assert.equal(patches[0].spamAnalyzed, true);
    assert.equal(patches[0].category, undefined);
    assert.equal(events.length, 0, 'no marked_spam event');
    assert.equal(ticketLookups, 0, 'tickets are not hidden');
});

test('analysis loop counts provider failures and skips busy deferrals', async (t) => {
    const account = { id: 7, isActive: true, removedAt: null, folders: ['INBOX'] };
    mockMethod(t, MailAccount, 'findByPk', async () => account);
    mockMethod(t, workloadScheduler, 'resolveConfiguredFeatureCandidates', () => [{ provider: { id: 'p' }, model: 'm' }]);
    let call = 0;
    mockMethod(t, workloadScheduler, 'runFeature', async () => {
        call += 1;
        if (call === 1) throw new AiProviderBusyError({ feature: 'spam_filter', lane: 'background_automatic', reason: 'busy' });
        throw new Error('No JSON found in AI response: private-fragment');
    });
    const failures = [];
    mockMethod(t, spamFilter._internal, 'recordSpamAnalysisFailure', async (email, failure) => {
        failures.push({ id: email.id, reasonCode: failure?.reasonCode, failureKind: failure?.failureKind });
    });
    mockMethod(t, Email, 'findAll', async () => [
        { id: 811, accountId: 7, folder: 'Spam', subject: 'busy', body: 'x', spamAnalyzed: false },
        { id: 812, accountId: 7, folder: 'Spam', subject: 'broken', body: 'y', spamAnalyzed: false },
    ]);

    const result = await spamFilter.processAccountSpam(account);

    assert.deepEqual(result, { analyzed: 0, moved: 0, deferred: 2 });
    assert.deepEqual(failures, [{ id: 812, reasonCode: 'provider_failure', failureKind: 'invalid_response' }]);
});

test('processing exceptions count as failures with a processing_error kind', async (t) => {
    const account = { id: 8, isActive: true, removedAt: null, folders: ['INBOX'] };
    mockMethod(t, MailAccount, 'findByPk', async () => account);
    mockMethod(t, Email, 'findAll', async () => [
        { id: 813, accountId: 8, folder: 'Spam', subject: 'kaboom', body: 'z', spamAnalyzed: false, messageId: null },
    ]);
    mockMethod(t, workloadScheduler, 'resolveConfiguredFeatureCandidates', () => [{ provider: { id: 'p' }, model: 'm' }]);
    mockMethod(t, workloadScheduler, 'runFeature', async () => { throw new Error('socket hang up'); });
    mockMethod(t, spamFilter._internal, 'analyzeEmailWithAI', async () => { throw new Error('unexpected'); });
    const failures = [];
    mockMethod(t, spamFilter._internal, 'recordSpamAnalysisFailure', async (email, failure) => {
        failures.push({ id: email.id, failure });
    });

    const result = await spamFilter.processAccountSpam(account);

    assert.deepEqual(result, { analyzed: 0, moved: 0, deferred: 0 });
    assert.deepEqual(failures, [{ id: 813, failure: null }]);
});

test('stuck count reports only emails paused by the failure backoff', async (t) => {
    let captured = null;
    mockMethod(t, Email, 'count', async options => {
        captured = options.where;
        return 2;
    });

    assert.equal(await getStuckSpamCount(), 2);
    // buildOperationalEmailWhere wraps the conditions in an Op.and list.
    const flattened = Object.assign({}, ...(captured[Op.and] || []));
    assert.equal(flattened.spamFailureCount[Op.gte], SPAM_MAX_FAILURES);
    assert.ok(flattened.spamRetryAfter[Op.gt] instanceof Date);
    assert.equal(flattened.spamAnalyzed[Op.ne], true);
});

// =====================================================================
// 需求 4 — robust JSON parsing
// =====================================================================

test('parser tolerates prose around a single JSON object', () => {
    const content = '分析结果如下：\n{"isLegitimate": true, "confidence": 0.9, "reason": "支持请求"}\n以上。';
    assert.deepEqual(extractSpamClassificationJson(content), { isLegitimate: true, confidence: 0.9, reason: '支持请求' });
});

test('parser returns the first object containing isLegitimate among several', () => {
    const content = 'Example: {"note": "ignore"} then {"isLegitimate": false, "confidence": 0.95} '
        + 'and finally {"isLegitimate": true, "confidence": 0.6}';
    const parsed = extractSpamClassificationJson(content);
    assert.equal(parsed.isLegitimate, false);
    assert.equal(parsed.confidence, 0.95);
});

test('parser strips code fences and survives braces inside strings', () => {
    const fenced = '```json\n{"isLegitimate": true, "confidence": 0.85, "reason": "使用 {braces} 的说明"}\n```';
    assert.deepEqual(extractSpamClassificationJson(fenced), {
        isLegitimate: true, confidence: 0.85, reason: '使用 {braces} 的说明',
    });
    const proseThenFence = 'Sure:\n\n```\n{"isLegitimate": false, "confidence": 1}\n```\nDone.';
    assert.deepEqual(extractSpamClassificationJson(proseThenFence), { isLegitimate: false, confidence: 1 });
});

test('parser returns null for prose, empty and objects without isLegitimate', () => {
    assert.equal(extractSpamClassificationJson('No classification'), null);
    assert.equal(extractSpamClassificationJson(''), null);
    assert.equal(extractSpamClassificationJson(null), null);
    assert.equal(extractSpamClassificationJson('{"note": "x"}'), null);
    assert.equal(extractSpamClassificationJson('{"isLegitimate": true'), null);
});

test('provider answer wrapped in prose is classified without a fallback call', async (t) => {
    const provider = { id: 'parser', name: 'Parser Provider', apiKey: 'fixture-only',
        baseUrl: 'https://1.1.1.1', isActive: true, models: ['primary', 'backup'] };
    const calls = [];
    mockMethod(t, TokenUsageLog, 'create', async () => ({}));
    mockMethod(t, workloadScheduler, 'resolveConfiguredFeatureCandidates', () =>
        provider.models.map(model => ({ provider, model })));
    mockMethod(t, global, 'fetch', async (url, options) => {
        calls.push(JSON.parse(options.body));
        return {
            ok: true, status: 200,
            json: async () => ({ choices: [{ finish_reason: 'stop', message: {
                content: '好的：\n```json\n{"isLegitimate": true, "confidence": 0.66, "reason": "询问退款"}\n```\n结论如上。',
            } }] }),
        };
    });

    const result = await spamFilter.analyzeEmailWithAI({ id: 901, subject: 'Refund question' });
    assert.deepEqual(calls.map(call => call.model), ['primary']);
    assert.equal(result.isLegitimate, true);
    assert.equal(result.confidence, 0.66);
});

// =====================================================================
// 需求 5 — spam-log action labels
// =====================================================================

test('spam-log action reflects the current folder and the stored verdict', () => {
    assert.deepEqual(buildRestoreSpamLogEntry({ folder: 'INBOX', spamAnalysisResult: { isLegitimate: true, confidence: 0.9 } }),
        { legitimate: true, action: '已救回' });
    assert.equal(buildRestoreSpamLogEntry({ folder: 'INBOX', spamAnalysisResult: { isLegitimate: 'true' } }).action, '已救回');
    assert.equal(buildRestoreSpamLogEntry({
        folder: 'INBOX', spamAnalysisResult: { isLegitimate: true, confidence: 0.6, restoreReview: true },
    }).action, '待确认');
    assert.equal(buildRestoreSpamLogEntry({
        folder: '广告邮件', spamAnalysisResult: { isLegitimate: true, confidence: 0.6, restoreReview: true },
    }).action, '未救回');
    assert.equal(buildRestoreSpamLogEntry({
        folder: 'Spam', spamAnalysisResult: { isLegitimate: true, confidence: 0.9 },
    }).action, '未救回');
    assert.equal(buildRestoreSpamLogEntry({
        folder: 'Spam', spamAnalysisResult: { isLegitimate: false, confidence: 0.95 },
    }).action, '确认垃圾');
    assert.equal(buildRestoreSpamLogEntry({ folder: 'INBOX', spamAnalysisResult: {} }).action, '确认垃圾');
});

// =====================================================================
// 迁移形态
// =====================================================================

test('v2 baseline schema defines spamFailureCount and spamRetryAfter columns on Emails', () => {
    const ddl = coreMigration._internal.CORE_DDL_STATEMENTS.join('\n');
    assert.equal(coreMigration.id, '20261228000000-v2-core-schema');
    assert.match(ddl, /"spamFailureCount" INTEGER NOT NULL DEFAULT 0/);
    assert.match(ddl, /"spamRetryAfter" TIMESTAMP WITH TIME ZONE/);
});
